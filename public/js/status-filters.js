/* Status source table filters: three selects (region, ruleset, faction) that hide rows
   by their data attributes. Client-side only, read-only, no popups. */
(function () {
  'use strict';
  var regionSel = document.getElementById('filter-region');
  var rulesetSel = document.getElementById('filter-ruleset');
  var factionSel = document.getElementById('filter-faction');
  var rows = document.querySelectorAll('#sources-table tbody tr');
  if (!regionSel || !rulesetSel || !factionSel || rows.length === 0) return;

  function apply() {
    var region = regionSel.value;
    var ruleset = rulesetSel.value;
    var faction = factionSel.value;
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var visible =
        (region === '' || row.getAttribute('data-region') === region) &&
        (ruleset === '' || row.getAttribute('data-ruleset') === ruleset) &&
        (faction === '' || row.getAttribute('data-faction') === faction);
      row.hidden = !visible;
    }
  }

  regionSel.addEventListener('change', apply);
  rulesetSel.addEventListener('change', apply);
  factionSel.addEventListener('change', apply);
})();
