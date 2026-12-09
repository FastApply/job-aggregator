'use strict';
// Phase 2.2 hourly employer pass: which board values an employer takes (src/tasks/assign-employers.js).
const test = require('node:test');
const assert = require('node:assert/strict');

test('employer values: a placeholder board name and a sign-in host never win over real ones', () => {
  const { employerValues } = require('../src/tasks/assign-employers');
  assert.deepEqual(employerValues([
    { id: 1, jobs: 90, company_name: 'Default', domain: 'login.microsoftonline.com', logo_url: null },
    { id: 2, jobs: 3, company_name: 'Foster Farms', domain: 'fosterfarms.com', logo_url: 'https://l/ff.png' },
  ]), { name: 'Foster Farms', domain: 'fosterfarms.com', logo_url: 'https://l/ff.png' });
  // Only a placeholder: it is still the board's name (the display name is null), and no website.
  assert.deepEqual(employerValues([{ id: 3, jobs: 5, company_name: 'DO NOT USE', domain: 'form.jotform.com', logo_url: null }]),
    { name: 'DO NOT USE', domain: null, logo_url: null });
});
