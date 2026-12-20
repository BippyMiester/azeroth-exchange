/* Source picker (site header): ONE MARKET AT A TIME (owner order 2026-12-20). The
   select carries exactly one option per enabled market, labeled with the three
   coordinates ("US - Normal - Alliance" style); there is no All-enabled option and no
   combined view anywhere in the app.
   DEFAULT VIEW (owner order 2026-12-20): with no stored choice and no source parameter,
   the view is US - Normal - Alliance: the server already resolves and renders the
   alliance default when it is enabled and has rows, and this script keeps the select on
   that option. A USER'S EXPLICIT VALID CHOICE always wins and persists. Stale
   union-era values (the removed All token or any unknown/disabled market) reset ONCE,
   quietly: the stale value is dropped and the select falls back to the alliance default
   when offered, else the server-resolved default; no navigation, no loop, no error.
   The source= query parameter stays the single per-request truth (the server validates
   it); no popups anywhere. */
(function () {
  'use strict';
  var STORAGE_KEY = 'azx-source';
  var DEFAULT_MARKET = 'us|2|alliance';
  var select = document.getElementById('source-picker');
  if (!select) return;

  function readUrlSource() {
    var params = new URLSearchParams(window.location.search);
    var src = params.get('source');
    return src ? String(src).trim().toLowerCase().replace(/:/g, '|') : '';
  }

  function storedSource() {
    try {
      return String(localStorage.getItem(STORAGE_KEY) || '').trim().toLowerCase() || '';
    } catch (err) {
      return '';
    }
  }

  function storeSource(value) {
    try {
      if (value) localStorage.setItem(STORAGE_KEY, value);
      else localStorage.removeItem(STORAGE_KEY);
    } catch (err) { /* storage unavailable: the picker still navigates per request */ }
  }

  function urlWithSource(src) {
    var params = new URLSearchParams(window.location.search);
    if (src) params.set('source', src);
    else params.delete('source');
    var qs = params.toString();
    return window.location.pathname + (qs ? '?' + qs : '') + window.location.hash;
  }

  function offered(value) {
    // Only choices the page itself offers (its enabled markets) may be adopted or
    // navigated to: a market disabled since it was stored must never 400 the reader.
    var options = Array.prototype.slice.call(select.options);
    return options.some(function (opt) { return opt.value === value && !opt.disabled; });
  }

  function optionWithValue(value) {
    var options = Array.prototype.slice.call(select.options);
    return options.find(function (opt) { return opt.value === value; }) || null;
  }

  function selectOption(opt) {
    if (opt) select.value = opt.value;
  }

  var urlSource = readUrlSource();
  var current = optionWithValue(select.value);

  if (urlSource) {
    if (offered(urlSource)) {
      // The user's explicit choice wins and persists.
      storeSource(urlSource);
      select.value = urlSource;
    } else {
      // The server answers its styled invalid page; show that value in the (disabled)
      // option when one exists so the state reads, else the server default.
      var urlOpt = optionWithValue(urlSource);
      if (urlOpt) select.value = urlSource;
    }
  } else {
    var choice = storedSource();
    if (choice) {
      if (offered(choice)) {
        // A valid explicit choice adopts once when the URL does not already carry it.
        var target = urlWithSource(choice);
        if (target !== window.location.pathname + window.location.search + window.location.hash) {
          window.location.replace(target);
          return;
        }
        select.value = choice;
      } else {
        // Stale union-era or unknown value: reset ONCE and quietly to the default view.
        // Drop the value; the server already rendered the default market, so show the
        // alliance option when offered, else keep the server's rendered selection.
        storeSource('');
        selectOption(optionWithValue(DEFAULT_MARKET) || current);
      }
    } else {
      // No storage at all: the server already rendered the DEFAULT view (us|2|alliance
      // whenever it is enabled with rows, else the first enabled market with data), so
      // nothing to adopt and nothing to navigate: keep the rendered selection.
    }
  }

  select.addEventListener('change', function () {
    var value = select.value;
    if (!offered(value)) return;
    storeSource(value);
    window.location.assign(urlWithSource(value));
  });
})();
