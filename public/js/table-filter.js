/* Home table: simple client-side name filter. No popups, no frameworks. */
(function () {
  'use strict';
  var input = document.getElementById('table-search');
  var table = document.getElementById('items-table');
  if (!input || !table) return;
  var rows = Array.prototype.slice.call(table.querySelectorAll('tbody tr[data-name]'));

  function apply() {
    var needle = input.value.trim().toLowerCase();
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var name = row.getAttribute('data-name') || '';
      row.hidden = needle !== '' && name.toLowerCase().indexOf(needle) === -1;
    }
  }

  input.addEventListener('input', apply);
})();
