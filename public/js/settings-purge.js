/* Settings data management: retention preset sync plus the shared confirm dialog for
   the per-market purge and purge-now actions. The dialog is a styled HTML and CSS
   overlay (role=dialog, aria-modal): it opens ONLY on click, deletion happens ONLY on
   its Confirm button, Cancel (safe default focus), Esc, and the backdrop close it.
   Counts come from the cheap preview endpoint; the action POSTs the real endpoint and
   reports the counts inline. No popups anywhere. */
(function () {
  'use strict';
  var overlay = document.getElementById('confirm-overlay');
  if (!overlay) return;

  var overlayText = document.getElementById('overlay-text');
  var cancelBtn = document.getElementById('overlay-cancel');
  var confirmBtn = document.getElementById('overlay-confirm');
  var result = document.getElementById('purge-result');
  var lastFocus = null;
  var pending = null;   // { action: 'market'|'retention', market: key|null, label: text, opener: element }

  function showResult(ok, text) {
    if (!result) return;
    result.hidden = false;
    result.className = ok ? 'notice notice-ok' : 'notice notice-fail';
    if (ok) result.setAttribute('role', 'status'); else result.setAttribute('role', 'alert');
    result.textContent = text;
  }

  function closeOverlay() {
    overlay.hidden = true;
    pending = null;
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = 'Confirm delete';
    }
    if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus();
    lastFocus = null;
  }

  function openOverlay(text, pendingAction) {
    if (overlayText) overlayText.textContent = text;
    pending = pendingAction;
    lastFocus = document.activeElement;
    overlay.hidden = false;
    if (cancelBtn) cancelBtn.focus();
  }

  function plural(n, word) {
    if (Number(n) === 1) return '1 ' + word;
    // Small irregular map: consonant-y endings pluralize as -ies ("entry" -> "entries").
    var pluralWord = /[^aeiou]y$/.test(word) ? word.slice(0, -1) + 'ies' : word + 's';
    return String(n) + ' ' + pluralWord;
  }

  function fetchPreview(kind, market, onReady) {
    var url = kind === 'retention'
      ? '/settings/purge/preview?mode=retention'
      : '/settings/purge/preview?market=' + encodeURIComponent(market);
    fetch(url, { headers: { Accept: 'application/json' } })
      .then(function (res) { return res.json().then(function (body) { return { status: res.status, body: body }; }); })
      .then(function (out) { onReady(out.status, out.body); })
      .catch(function () { showResult(false, 'The preview could not be read: nothing was deleted. Try again.'); });
  }

  function openMarketPurge(opener) {
    var market = opener.getAttribute('data-purge-market');
    var label = opener.getAttribute('data-market-label');
    fetchPreview('market', market, function (status, body) {
      if (status !== 200 || !body || body.ok !== true) {
        showResult(false, 'The preview could not be read for this market: nothing was deleted.');
        return;
      }
      var text = 'This deletes ' + plural(body.snapshots, 'snapshot') + ' (and their depth distributions: '
        + plural(body.distributions, 'distribution') + ') for ' + body.label
        + ' and cannot be undone.';
      openOverlay(text, { action: 'market', market: market, label: body.label, opener: opener });
    });
  }

  function openPurgeNow(opener) {
    fetchPreview('retention', null, function (status, body) {
      if (status !== 200 || !body || body.ok !== true) {
        showResult(false, (body && body.reason) ? body.reason : 'Retention is set so no sweep applies: nothing was deleted.');
        return;
      }
      var text = 'This deletes ' + plural(body.snapshots, 'snapshot row') + ' and their depth distributions ('
        + plural(body.distributions, 'distribution') + ') older than the '
        + body.retentionDays + ' day window, plus ' + plural(body.pullLog, 'matching pull log entry')
        + ', and cannot be undone.';
      openOverlay(text, { action: 'retention', market: null, label: 'retention window', opener: opener });
    });
  }

  function runPending() {
    if (!pending) { closeOverlay(); return; }
    var action = pending;
    if (confirmBtn) confirmBtn.disabled = true;
    var body = action.action === 'market'
      ? 'market=' + encodeURIComponent(action.market)
      : '';
    fetch(action.action === 'market' ? '/settings/purge' : '/settings/purge-now', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: body
    })
      .then(function (res) { return res.json().then(function (out) { return { status: res.status, body: out }; }); })
      .then(function (out) {
        var d = out.body || {};
        if (out.status === 200 && d.ok === true) {
          var parts = [];
          if (typeof d.snapshotsDeleted === 'number') parts.push(plural(d.snapshotsDeleted, 'snapshot'));
          if (typeof d.distributionsDeleted === 'number') parts.push(plural(d.distributionsDeleted, 'depth distribution'));
          if (typeof d.pullLogDeleted === 'number') parts.push(plural(d.pullLogDeleted, 'pull log entry'));
          showResult(true, 'Deleted: ' + (parts.length > 0 ? parts.join(', ') : 'nothing needed deleting') + '. Other markets were not touched.');
          if (action.market) {
            var row = document.querySelector('.purge-row[data-market-key="' + action.market + '"]');
            if (row) {
              var left = 0;
              if (typeof d.snapshotsDeleted === 'number' && typeof d.distributionsDeleted === 'number') {
                var rowsLeft = Math.max(0, parseInt(row.getAttribute('data-snapshot-rows') || '0', 10) - d.snapshotsDeleted);
                row.setAttribute('data-snapshot-rows', String(rowsLeft));
                var facts = row.querySelector('.purge-facts');
                if (facts) facts.textContent = rowsLeft === 0 ? '0 snapshot rows' : (rowsLeft + ' snapshot rows');
              }
            }
          } else {
            // Purge-now: refresh the per-row facts on the next page load only; the
            // counts above are the truth for this action.
          }
        } else if (out.status === 400 && d.skipped === true) {
          showResult(false, (d.reason || 'Nothing to purge.'));
        } else {
          showResult(false, (d.error || d.reason || 'The delete did not run: nothing was changed.'));
        }
        closeOverlay();
      })
      .catch(function () {
        showResult(false, 'The delete request failed: nothing was changed.');
        closeOverlay();
      });
  }

  // Openers (never auto-fire: the overlay opens only from these clicks).
  Array.prototype.slice.call(document.querySelectorAll('[data-purge-market]')).forEach(function (btn) {
    btn.addEventListener('click', function () { openMarketPurge(btn); });
  });
  var purgeNowBtn = document.getElementById('purge-now-open');
  if (purgeNowBtn) purgeNowBtn.addEventListener('click', function () { openPurgeNow(purgeNowBtn); });

  if (confirmBtn) confirmBtn.addEventListener('click', function () {
    if (confirmBtn.disabled) return;
    runPending();
  });

  Array.prototype.slice.call(overlay.querySelectorAll('[data-overlay-close]')).forEach(function (el) {
    el.addEventListener('click', closeOverlay);
  });

  // Esc cancels; Tab cycles inside the dialog while it is open.
  document.addEventListener('keydown', function (ev) {
    if (overlay.hidden) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeOverlay();
      return;
    }
    if (ev.key === 'Tab') {
      var focusables = Array.prototype.slice.call(overlay.querySelectorAll('button, [href], input, select, [tabindex]:not([tabindex="-1"])'))
        .filter(function (el) { return !el.disabled && el.offsetParent !== null; });
      if (focusables.length === 0) return;
      var first = focusables[0];
      var last = focusables[focusables.length - 1];
      if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    }
  });

  // Retention preset sync: the hidden retention-days field carries the effective value
  // (30, never, or the custom number, required only when visible).
  var presetSelect = document.querySelector('[data-retention-preset]');
  var customInput = document.getElementById('retention-custom');
  var retentionField = document.getElementById('retention-days');
  if (presetSelect && retentionField) {
    function syncRetention() {
      var preset = presetSelect.value;
      if (preset === 'custom') {
        if (customInput) { customInput.hidden = false; customInput.required = true; }
        var days = customInput ? String(customInput.value || '').trim() : '';
        retentionField.value = /^\d+$/.test(days) ? days : '';
      } else {
        if (customInput) { customInput.hidden = true; customInput.required = false; }
        retentionField.value = preset;
      }
    }
    presetSelect.addEventListener('change', syncRetention);
    if (customInput) customInput.addEventListener('input', syncRetention);
    syncRetention();
  }
})();
