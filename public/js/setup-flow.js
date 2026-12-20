/* Inline Test connection tool for the setup wizard and the settings credentials section.
   Posts the form's credential fields to the page's test action and renders an inline styled
   panel. No popups exist anywhere in this app: results inject into the page. */
(function () {
  'use strict';
  var button = document.querySelector('[data-cred-test]');
  if (!button) return;
  var panel = document.getElementById('cred-test-result');
  var tested = document.getElementById('cred-tested-flag');
  var action = button.getAttribute('data-action');
  var fieldNames = (button.getAttribute('data-fields') || '').split(',').filter(Boolean);

  function show(kind, text) {
    if (!panel) return;
    panel.className = 'notice ' + kind;
    panel.textContent = text;
    panel.hidden = false;
  }

  button.addEventListener('click', function () {
    if (!panel) return;
    var body = new URLSearchParams();
    fieldNames.forEach(function (name) {
      var el = document.getElementById(name);
      if (el) body.set(name, el.value || '');
    });
    panel.className = 'notice';
    panel.hidden = false;
    panel.textContent = 'Testing: waiting for the token endpoint';
    if (tested) tested.value = '';

    fetch(action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    })
      .then(function (res) {
        if (!res.ok) throw new Error('the local server answered ' + res.status);
        return res.json();
      })
      .then(function (result) {
        if (result && result.ok) {
          var hours = result && Number.isFinite(Number(result.expiresHours)) ? Number(result.expiresHours) : null;
          show('notice-ok', hours
            ? 'Test passed. The API grants tokens that live about ' + hours.toFixed(1) + ' h. Saving stores the pair in the local data directory.'
            : 'Test passed. Saving stores the pair in the local data directory.');
          if (tested) tested.value = '1';
        } else {
          var statusPart = result && result.status ? ' (http ' + result.status + ')' : '';
          show('notice-fail', 'Test failed' + statusPart + ': ' + ((result && result.reason) || 'unknown reason'));
        }
      })
      .catch(function () {
        show('notice-fail', 'Test could not run: the local server did not answer.');
      });
  });
})();
