/* Settings download matrix: keeps the hidden marketsJson state in sync with the
   checkboxes, so one Save posts the full matrix with the rest of the form. Without
   scripts the hidden field carries the rendered state, so a save round-trips the
   displayed values unchanged. No popups. */
(function () {
  'use strict';
  var stateField = document.querySelector('[data-matrix-state]');
  var checks = Array.prototype.slice.call(document.querySelectorAll('.market-check'));
  var planNote = document.getElementById('matrix-plan-note');
  if (!stateField || checks.length === 0) return;

  function sync() {
    var keys = [];
    checks.forEach(function (box) {
      if (box.checked) keys.push(box.getAttribute('data-market-key'));
      var chip = box.closest('.market-chip');
      if (chip) {
        if (box.checked) chip.classList.add('is-on');
        else chip.classList.remove('is-on');
      }
    });
    try {
      stateField.value = JSON.stringify(keys);
    } catch (err) { /* keep the rendered state field untouched */ }
    if (planNote) planNote.textContent = 'Plan: ' + keys.length + ' market(s) on plan.';
  }

  checks.forEach(function (box) {
    box.addEventListener('change', sync);
  });
  sync();
})();
