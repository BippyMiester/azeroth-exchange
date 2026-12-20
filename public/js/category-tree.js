/* Category tree: subclasses under their class rows.
   Expand model: SINGLE-EXPANDED-AT-A-TIME (one class open at a time; the chosen choice is
   kept in localStorage so the state persists across pages and reloads). Keyboard accessible
   disclosure buttons; no popups anywhere. */
(function () {
  'use strict';
  var tree = document.getElementById('cat-tree');
  if (!tree) return;
  var STORAGE_KEY = 'azx-tree-expanded';
  var branches = Array.prototype.slice.call(tree.querySelectorAll('.cat-branch'));
  if (branches.length === 0) return;

  function branchOf(classId) {
    return branches.find(function (b) { return b.getAttribute('data-class-id') === String(classId); }) || null;
  }

  function setOpen(branch, open) {
    if (!branch) return;
    var sub = branch.querySelector('.cat-sub');
    var toggle = branch.querySelector('.cat-toggle');
    if (!sub || !toggle) return;
    sub.hidden = !open;
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    branch.classList.toggle('is-open', open);
  }

  function closeAll() {
    branches.forEach(function (b) { setOpen(b, false); });
  }

  function openOnly(classId) {
    var target = branchOf(classId);
    branches.forEach(function (b) { setOpen(b, b === target && target !== null); });
    if (target === null) {
      try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* storage unavailable: ignore */ }
      return;
    }
    try { localStorage.setItem(STORAGE_KEY, String(classId)); } catch (e) { /* storage unavailable: ignore */ }
  }

  branches.forEach(function (branch) {
    var toggle = branch.querySelector('.cat-toggle');
    if (!toggle) return;
    toggle.addEventListener('click', function () {
      var classId = branch.getAttribute('data-class-id');
      var opening = branch.classList.contains('is-open') === false;
      if (opening) openOnly(classId);
      else openOnly(null);
    });
  });

  // Restore: a saved expand wins, then any selected subclass page auto-opens its branch.
  var saved = null;
  try { saved = localStorage.getItem(STORAGE_KEY); } catch (e) { saved = null; }
  var selectedBranch = branches.find(function (b) { return b.querySelector('.cat-sub-link.is-selected'); });
  if (selectedBranch && (!saved || branchOf(saved) !== selectedBranch)) {
    openOnly(selectedBranch.getAttribute('data-class-id'));
  } else if (saved !== null && branchOf(saved) !== null) {
    openOnly(saved);
  }
})();
