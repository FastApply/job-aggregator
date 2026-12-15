'use strict';
/**
 * A scale.jobs (Jobhose) posting's board, from its externalId: "ext:<label>___<board parts...>___<job id>".
 *
 * scale.jobs serves every job through a hiringcafe.com redirect, so the posting URL names no board;
 * the externalId does. Only labels whose board key is fully determined are translated, each checked
 * on a 3,683-job sample (2026-12-14) by how many translated boards we already held:
 *   workday, greenhouse (grnhse), ashby, adp (workforcenow cid), jazzhr, bamboohr, dayforce, lever,
 *   smartrecruiters, breezy, jobvite, zoho, rippling 93-100%; eightfold 80%, isolved 73%;
 *   paycom, paylocity, careerplug, paycor, teamtailor, pinpoint 42-63% (the rest new boards).
 * Left out: workable (8%: scale.jobs keys it by company name, not account), talentreef (0 of 3),
 * hiringthing (the id has the board name but not its host, often white-label: 6% bare, 23% as
 * x.prismhr-hire.com), dover (a GUID where we store a name), csod and pageup (the site is missing),
 * icims (the portal prefix, careers-/jobs-/none, is not in the id), and labels whose key needs more
 * than the id gives (ukg host, oracle site, avature/pageup/csod locale or site, successfactors).
 */
const PATH_SLUG = {   // label -> [our ats, careerUrl(slug)]
  grnhse: ['greenhouse', (s) => `https://boards.greenhouse.io/${s}`],
  greenhouse: ['greenhouse', (s) => `https://boards.greenhouse.io/${s}`],
  ashby: ['ashby', (s) => `https://jobs.ashbyhq.com/${s}`],
  lever: ['lever', (s) => `https://jobs.lever.co/${s}`],
  smartrecruiters: ['smartrecruiters', (s) => `https://careers.smartrecruiters.com/${s}`],
  rippling: ['rippling', (s) => `https://ats.rippling.com/${s}/jobs`],
  jobvite: ['jobvite', (s) => `https://jobs.jobvite.com/${s}`],
  breezy: ['breezy', (s) => `https://${s}.breezy.hr`],
  bamboohr: ['bamboohr', (s) => `https://${s}.bamboohr.com/careers`],
  jazzhr: ['jazzhr', (s) => `https://${s}.applytojob.com`],
  careerplug: ['careerplug', (s) => `https://${s}.careerplug.com`],
  pinpoint: ['pinpoint', (s) => `https://${s}.pinpointhq.com`],
  personio: ['personio', (s) => `https://${s}.jobs.personio.com`],
  zohorecruit: ['zoho', (s) => `https://${s}.zohorecruit.com`],
  isolvedhire: ['isolved', (s) => `https://${s}.isolvedhire.com/jobs/`],
  paycom: ['paycom', (s) => `https://www.paycomonline.net/v4/ats/web.php/portal/${s}`],
  paycor: ['paycor', (s) => `https://recruitingbypaycor.com/career/CareerHome.action?clientId=${s}`],
  paylocity: ['paylocity', (s) => `https://recruiting.paylocity.com/recruiting/jobs/All/${s}`],
  adp: ['adp_workforcenow', (s) => `https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=${s}`],
  hirebridge: ['hirebridge', (s) => `https://recruit.hirebridge.com/v3/CareerCenter/v2/?cid=${s}`],
  eightfold: ['eightfold', (s) => `https://${s}.eightfold.ai/careers`],
  // Added 2026-12-15, checked on 2,202 pulled scale.jobs boards: applicantpro 86%, gem 96%, hibob 90%,
  // trakstar 96% already ours; hireology 17% (118 exact matches prove the form; we only began holding
  // Hireology boards that week). softgarden gives its host, read below.
  applicantpro: ['applicantpro', (s) => `https://${s}.applicantpro.com/jobs/`],
  gem: ['gem', (s) => `https://jobs.gem.com/${s}`],
  hibob: ['hibob', (s) => `https://${s}.careers.hibob.com/`],
  trakstar: ['trakstar', (s) => `https://${s}.hire.trakstar.com/`],
  hireology: ['hireology', (s) => `https://careers.hireology.com/${s}`],
};
const SLUG_OK = /^[a-z0-9][a-z0-9._-]{0,99}$/;

function scaleJobsBoard(externalId) {
  const m = String(externalId || '').match(/^ext:(.+)$/);
  if (!m) return null;
  const parts = m[1].split('___');
  if (parts.length < 3) return null;
  const label = parts[0].toLowerCase();
  const board = parts.slice(1, -1);
  if (label === 'workday') {
    const w = board[0].match(/^(.+?)-wd(\d+)-(.+)$/);
    if (!w) return null;
    return { ats: 'workday', slug: w[1].toLowerCase(), careerUrl: `https://${w[1]}.wd${w[2]}.myworkdayjobs.com/${w[3]}` };
  }
  if (label === 'dayforce') {
    const [tenant, b] = board.map((x) => x.toLowerCase());
    if (!tenant || !SLUG_OK.test(tenant)) return null;
    const slug = !b || b === 'candidateportal' ? tenant : `${tenant}/${b}`;
    return { ats: 'dayforce', slug, careerUrl: `https://jobs.dayforcehcm.com/en-US/${tenant}/${(b || 'candidateportal').toUpperCase()}` };
  }
  if (label === 'softgarden') {
    // "kyoceraavx-us.softgarden.io": our slug is the subdomain.
    const host = board[0].toLowerCase();
    const m2 = host.match(/^([a-z0-9-]+)\.softgarden\.io$/);
    return m2 ? { ats: 'softgarden', slug: m2[1], careerUrl: `https://${m2[1]}.softgarden.io/` } : null;
  }
  if (label === 'teamtailor') {
    const host = board[0].toLowerCase();
    const slug = host.endsWith('.teamtailor.com') ? host.split('.')[0] : host;
    return { ats: 'teamtailor', slug, careerUrl: slug.includes('.') ? `https://${slug}` : `https://${slug}.teamtailor.com` };
  }
  const rule = PATH_SLUG[label];
  if (!rule || board.length !== 1) return null;
  const slug = board[0].toLowerCase();
  if (!SLUG_OK.test(slug)) return null;
  if (label === 'eightfold' && slug.includes('.')) return null;   // a custom host, not a tenant
  return { ats: rule[0], slug, careerUrl: rule[1](slug) };
}

module.exports = { scaleJobsBoard, PATH_SLUG };
