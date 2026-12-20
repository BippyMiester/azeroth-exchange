/* Watchlist stars: the starred item ids live in THIS browser only (localStorage key
   azx-watchlist, a JSON array of numeric ids). One toggle rewrites the list once and
   every star button for that id reflects the state (aria-pressed + the filled tint).
   Keyboard accessible; the button glyph area is a full 44px hit target (see site.css).
   On the Favorites page the list adopts into the URL once (the gentle one-time pattern)
   and re-adopts after toggles, so the ?ids= query stays the page's single truth. */
(function () {
  'use strict';
  var STORAGE_KEY = 'azx-watchlist';
  var MAX_IDS = 500;
  var ID_PATTERN = /^[1-9][0-9]*$/;

  function read() {
    try {
      var raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
      if (!Array.isArray(raw)) return [];
      return raw.filter(function (v) { return Number.isInteger(v) && v > 0; });
    } catch (err) {
      return [];
    }
  }

  function write(list) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    } catch (err) { /* storage unavailable: stars stay session visual only */ }
    return list;
  }

  function isStarred(id) {
    return read().indexOf(id) !== -1;
  }

  function applyButton(btn) {
    var id = Number.parseInt(btn.getAttribute('data-star-id'), 10);
    if (!ID_PATTERN.test(String(id))) return;
    var on = isStarred(id);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (on) btn.classList.add('is-on');
    else btn.classList.remove('is-on');
  }

  function applyAll() {
    Array.prototype.slice.call(document.querySelectorAll('[data-star-id]')).forEach(applyButton);
  }

  function onFavorites() {
    return window.location.pathname === '/favorites';
  }

  function favoritesUrlFor(list) {
    return '/favorites' + (list.length > 0 ? '?ids=' + encodeURIComponent(list.slice(0, MAX_IDS).join(',')) : '?ids=');
  }

  function toggle(id) {
    var list = read();
    var index = list.indexOf(id);
    if (index === -1) {
      if (list.length >= MAX_IDS) return false;
      list.unshift(id);
    } else {
      list.splice(index, 1);
    }
    write(list);
    applyAll();
    if (onFavorites()) {
      // Gentle re-adopt: the URL carries the new list so a reload or share keeps it.
      var target = favoritesUrlFor(list);
      var current = window.location.pathname + window.location.search;
      if (target !== current) window.location.replace(target);
    }
    return true;
  }

  // One delegated listener owns every star button on the page (browse tables render
  // hundreds of rows; per-button listeners would be wasteful).
  document.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('[data-star-id]') : null;
    if (!btn || !btn.classList.contains('star-toggle')) return;
    ev.preventDefault();
    var id = Number.parseInt(btn.getAttribute('data-star-id'), 10);
    if (!Number.isInteger(id) || id <= 0) return;
    toggle(id);
  });

  applyAll();

  // The Favorites page adopts the browser's list once when the URL carries no list.
  if (onFavorites()) {
    var params;
    try {
      params = new URLSearchParams(window.location.search);
    } catch (err) {
      params = null;
    }
    if (params && !params.has('ids')) {
      var list = read().slice(0, MAX_IDS);
      var target = favoritesUrlFor(list);
      if (target !== window.location.pathname + window.location.search + window.location.hash) {
        window.location.replace(target);
      }
    }
  }
})();
