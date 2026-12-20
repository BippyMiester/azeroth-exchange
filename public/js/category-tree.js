/* Category tree: subclasses under their class rows.
   OWNER LAW (2026-12-20): clicking a CLASS ROW toggles its subclass list open AND
   closed (both directions); a collapsed/closed state persists across reloads via
   localStorage (key conventions: azx-tree-expanded); keyboard users toggle with Enter
   and Space on the caret button (aria-expanded reflects the state; the row anchor is
   pointer-only); subclass links navigate to the market's category pages unchanged.
   Single-expanded-at-a-time stays the model (opening one closes the others; the last
   choice is kept). Touch targets keep 44px minimums. No popups anywhere. */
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

  function isOpen(branch) {
    var sub = branch.querySelector('.cat-sub');
    return sub ? sub.hidden === false : false;
  }

  function openOnly(classId) {
    var target = branchOf(classId);
    branches.forEach(function (b) { setOpen(b, b === target && target !== null); });
    try {
      if (target === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, String(classId));
    } catch (e) { /* storage unavailable: the state stays session-only */ }
  }

  // ONE delegated handler owns every row: clicks on the caret button or anywhere on the
  // class row (the name anchor included) toggle that branch; clicks that begin on a
  // subclass link (which lives below the head row) are never part of the head.
  tree.addEventListener('click', function (ev) {
    var head = ev.target && ev.target.closest ? ev.target.closest('.cat-branch-head') : null;
    if (!head || !tree.contains(head)) return;
    var branch = head.closest('.cat-branch');
    if (!branch) return;
    var classId = branch.getAttribute('data-class-id');
    if (!classId) return;
    var wasOpen = isOpen(branch);
    openOnly(wasOpen ? null : classId);
    if (ev.target.closest('.cat-link')) ev.preventDefault();
  });

  // Restore: the saved expand wins, then any selected subclass page auto-opens its
  // branch; with neither, every branch renders collapsed (the hidden attribute holds).
  var saved = null;
  try { saved = localStorage.getItem(STORAGE_KEY); } catch (e) { saved = null; }
  var selectedBranch = branches.find(function (b) { return b.querySelector('.cat-sub-link.is-selected'); });
  if (selectedBranch && (!saved || branchOf(saved) !== selectedBranch)) {
    openOnly(selectedBranch.getAttribute('data-class-id'));
  } else if (saved !== null && branchOf(saved) !== null) {
    openOnly(saved);
  }
})();
