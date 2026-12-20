/* Status page gentle poll: every 15 seconds this script re-fetches the server-rendered
   /status page and swaps ONLY the #status-content container's innerHTML. The server stays
   the single source of truth, so client markup cannot diverge, and scroll position holds
   by construction because nothing above or inside the container's top edge is moved.
   Pauses while the tab is hidden, resumes on the next tick. The Refresh now button is
   intercepted and reuses this same poll for an immediate refresh (it keeps its real href
   as the no-JS fallback). No popups anywhere. */
(function () {
  'use strict';
  var container = document.getElementById('status-content');
  if (!container || window.__azxStatusPoll) return;
  window.__azxStatusPoll = true;

  var POLL_MS = 15000;
  var busy = false;

  function apply(parsedDoc) {
    var next = parsedDoc.getElementById('status-content');
    if (!next) return;
    container.innerHTML = next.innerHTML;
    rearmScripts();
  }

  // Scripts inside swapped markup stay inert when inserted through innerHTML, so the
  // source-table filter script is re-created here to rebind the three selects to the
  // fresh rows. This poll never re-runs itself.
  function rearmScripts() {
    var sources = container.querySelectorAll('script[src]');
    for (var i = 0; i < sources.length; i += 1) {
      var node = sources[i];
      var src = node.getAttribute('src') || '';
      if (src.indexOf('/js/status-poll.js') !== -1) continue;
      var script = document.createElement('script');
      script.src = src;
      node.parentNode.replaceChild(script, node);
    }
  }

  function refresh() {
    if (busy) return;
    busy = true;
    fetch('/status', { headers: { Accept: 'text/html' } })
      .then(function (res) {
        if (!res.ok) throw new Error('status poll answered ' + res.status);
        return res.text();
      })
      .then(function (text) {
        var parsed = new DOMParser().parseFromString(text, 'text/html');
        apply(parsed);
      })
      .catch(function () {
        // Gentle poll: a failed tick leaves the page untouched; the next tick retries.
      })
      .finally(function () {
        busy = false;
      });
  }

  // Hidden tabs pause the poll; the next visible tick refreshes on schedule.
  setInterval(function () {
    if (document.hidden || busy) return;
    refresh();
  }, POLL_MS);

  // Refresh now: reuse the same poll for an immediate refresh (delegated so the button
  // keeps working after every swap).
  document.addEventListener('click', function (event) {
    var btn = event.target.closest ? event.target.closest('[data-status-refresh]') : null;
    if (!btn) return;
    event.preventDefault();
    refresh();
  });
})();
