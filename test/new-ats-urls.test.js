'use strict';
/** Board detection for the platforms added 2026-12-08: real posting URLs, one per platform. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { boardFromUrl, RULES, HOST_SQL_REGEX } = require('../src/utils/new-ats-urls');
const { deriveCompany } = require('../src/tasks/demand-crawl');

const CASES = [
  ['https://app.trinethire.com/companies/324552-ionna-llc/jobs/122389-field-service-engineer-orlando-fl', 'trinet', '324552-ionna-llc'],
  ['https://careers.hireology.com/hilbishford/2885615/description', 'hireology', 'hilbishford'],
  ['https://catalyx.hirehive.com/laboratory-systems-integration-specialist-cork-jlCdka', 'hirehive', 'catalyx'],
  ['https://jobs.deel.com/job-boards/apmc-careers/job-details/ba23325e-761d-43dd-a463-4cddf17ada87', 'deel', 'apmc-careers'],
  ['https://join.com/companies/roger/16999996-senior-product-engineer-software-m-w-d', 'join', 'roger'],
  ['https://careers.werecruit.io/en/idiap/offers/postdoctoral-researcher-in-ai-assisted-hiring-37b0ef', 'werecruit', 'idiap'],
  ['https://gebr-becker.softgarden.io/job/66748806/Servicetechniker-SHK-m-w-d-?l=de', 'softgarden', 'gebr-becker'],
  ['https://agility-gwg.firststage.co/jobs/bD7hZJYQlf/view', 'firststage', 'agility-gwg'],
  ['https://jobs.gohire.io/hydra-host-uwnxgabz/ai-qa-engineer-308801/', 'gohire', 'uwnxgabz'],
  ['https://timberline-bank.hiringthing.com/job/1076872/banking-specialist-i', 'hiringthing', 'timberline-bank'],
  ['https://RideCo.hire.trakstar.com/jobs/fk0zcqc/', 'trakstar', 'rideco'],
  ['https://krazybee.freshteam.com/jobs/5AW7l-ytxQl9/executive-assistant', 'freshteam', 'krazybee'],
  ['https://recruit.hirebridge.com/v3/careercenter/v2/details.aspx?jid=663817&cid=7747', 'hirebridge', '7747'],
  ['https://careers.pageuppeople.com/968/cw/en-us/job/538026/custodial-services-worker', 'pageup', '968/cw/en-us'],
  ['https://enzo81.sites.paradox.ai/aws-cloud-architect/job/P1-1335184-1', 'paradox', 'enzo81'],
  ['https://notifyMD.applicantpro.com/jobs/4287849', 'applicantpro', 'notifymd'],
  ['https://gounion.isolvedhire.com/jobs/1914030.html', 'isolved', 'gounion'],
  ['https://onmo.careers.hibob.com/jobs/1cbf36d1-7065-4177-9c30-265673a3af55', 'hibob', 'onmo'],
  ['https://recruitingbypaycor.com/career/JobIntroduction.action?clientId=8a7883d07ed6004a017f221b5e372ec2&id=8a7887a1a150293901a15490d7913b69', 'paycor', '8a7883d07ed6004a017f221b5e372ec2'],
  ['https://jobs.dover.com/belfry/c9edac68-6a11-49f0-bc9d-e202a897f438', 'dover', 'belfry'],
  ['https://jobs.polymer.co/bladework-games/41946', 'polymer', 'bladework-games'],
  ['https://harri.com/City-Winery-Chicago/job/2862647-sommelier', 'harri', 'City-Winery-Chicago'],
  ['https://apply.jobappnetwork.com/clients/21655/posting/9870171/en', 'talentreef', '21655'],
  ['https://utdgohcm.csod.com/ux/ats/careersite/4/home/requisition/3415?c=utdgohcm', 'csod', 'utdgohcm/4'],
  ['https://axisfinance.ripplehire.com/candidate/?token=CfEL0ZX1PsWbRd5YeUE1&lang=en&source=DIRECTCHANNEL&ref=DIRECTCHANNEL#apply/job/769450', 'ripplehire', 'axisfinance/CfEL0ZX1PsWbRd5YeUE1'],
  ['https://renner.gupy.io/jobs/12851053?jobBoardSource=gupy_public_page', 'gupy', 'renner'],
  ['https://gobik.factorialhr.com/job_posting/persona-tecnica-de-soporte-it-n1-n2-338681', 'factorial', 'gobik'],
  ['https://jungheinrich.onlyfy.jobs/en/job/w6rv3m9lfg9zbdwui6p9bfpq6t5scph', 'onlyfy', 'jungheinrich'],
  ['https://mlaworld.applicantstack.com/x/detail/a2kctkisa9ea', 'applicantstack', 'mlaworld'],
  ['https://www.applitrack.com/cciu/onlineapp/jobpostings/view.asp?AppliTrackJobId=4723', 'applitrack', 'cciu'],
  ['https://apply-jobs.apploi.com/job/1269090/thewillowsatgretna/social-services-director', 'apploi', 'thewillowsatgretna'],
  ['https://www.geekhunter.com/pt/comodo/jobs/copia-de-sdr---presencial-em-sao-paulo---sp-1', 'geekhunter', 'comodo'],
  ['https://carriernoam.workgr8.com/jobs/12363/sr-product-manager-partner-platforms/apply', 'gr8people', 'carriernoam'],
  ['https://careers.jobscore.com/careers/aceroengineeringinc/jobs/process-engineer-aGpYTL7z1fZ5eedJXY2BEx', 'jobscore', 'aceroengineeringinc'],
  ['https://oportunidades.mindsight.com.br/grupoazzurra/18', 'mindsight', 'grupoazzurra'],
  ['https://unc.peopleadmin.com/postings/330571', 'peopleadmin', 'unc'],
  ['https://lek.tal.net/vx/lang-en-GB/mobile-0/appcentre-2/brand-2/candidate/jobboard/vacancy/3/adv/', 'talnet', 'lek/appcentre-2/3'],
  ['https://scalo.traffit.com/public/an/261284805f852b212726954cbb09cce15854357371413d3d', 'traffit', 'scalo'],
  ['https://www.workstream.us/j/738b4ca8/a-w-canada/trail-99261/restaurant-manager-524be79b', 'workstream', '738b4ca8/a-w-canada'],
];

test('new platforms: a posting URL names its board, and the board URL reads back to the same slug', () => {
  for (const [url, ats, slug] of CASES) {
    const b = boardFromUrl(url);
    assert.ok(b, `no board for ${url}`);
    assert.deepEqual([b.ats, b.slug], [ats, slug], url);
    assert.equal(boardFromUrl(b.careerUrl)?.slug, slug, `career URL of ${ats} does not read back`);
  }
  assert.equal(new Set(CASES.map((c) => c[1])).size, RULES.length, 'every rule has a case');
});

test('new platforms: vendor pages, sign-in pages, other platforms and parked recooty are not boards', () => {
  for (const url of ['https://www.hiringthing.com/', 'https://www.harri.com/login', 'https://app.trinethire.com/',
    'https://utdgohcm.csod.com/client/login.aspx', 'https://jobs.lever.co/acme/123',
    'https://axisfinance.ripplehire.com/candidate/', 'https://docs.ripplehire.com/help',
    'https://portal.gupy.io/job-search/term=analista', 'https://help.factorialhr.com/en_US/how-to-display-job-openings', 'https://app.factorialhr.com/',
    'https://www.onlyfy.jobs/', 'https://static.onlyfy.jobs/x.js',
    'https://www.applicantstack.com/', 'https://apply-jobs.apploi.com/job/1369893', 'https://careers.jobscore.com/apply_flow/applications/go?job_id=cA30HHEwLhP5K-9mqJS_tM',
    'https://careers.teradata.com/jobs/221167/gtm-onboarding-operations-specialist/apply', 'https://lek.tal.net/candidate', 'https://lek.tal.net/vx/appcentre-2/candidate/so/pm/1/pl/6/opp/4201', 'https://www.gr8people.com/', 'https://www.traffit.com/', 'https://www.workstream.us/pricing',
    'https://jobs.recooty.com/gururo-private-limited/cloud-solutions-gu285', 'not a url', '']) {
    assert.equal(boardFromUrl(url), null, url);
  }
});

test('new platforms: the SQL host filter lets every claimed host through', () => {
  const re = new RegExp(HOST_SQL_REGEX);
  for (const [url] of CASES) {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    assert.ok(re.test(host), host);
  }
  assert.equal(re.test('jobs.lever.co'), false);
});

test('demand-crawl: a new-platform apply URL becomes that board, not a host-root company', () => {
  const c = deriveCompany('https://jobs.polymer.co/bladework-games/41946', null, 'Bladework Games', 'feed');
  assert.deepEqual([c.ats, c.slug, c.careerUrl], ['polymer', 'bladework-games', 'https://jobs.polymer.co/bladework-games']);
  const t = deriveCompany('https://apply.jobappnetwork.com/clients/21655/posting/9870171/en', null, "Wendy's", 'feed');
  assert.deepEqual([t.ats, t.slug], ['talentreef', '21655']);
});
