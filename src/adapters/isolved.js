// isolved adapter ("isolved Applicant Tracking" / isolved Talent Acquisition) — the ApplicantPro
// software on its second domain family: https://{slug}.isolvedhire.com/jobs/ , posting
// https://{slug}.isolvedhire.com/jobs/{id}.html . slug = the subdomain. Same endpoints and shapes as
// applicantpro.js (read there), checked 2026-12-08 on isolved, gounion, audimoheganlake and abc
// (.isolvedhire.com); job ids are a separate series from applicantpro.com's, hence the own prefix.
const { create } = require('./applicantpro');

module.exports = create({ ats: 'isolved', name: 'isolved', domain: 'isolvedhire.com', jobSuffix: '.html', gapEnv: 'ISOLVED_GAP_MS' });
