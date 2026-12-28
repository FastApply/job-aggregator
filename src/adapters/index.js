const greenhouse = require('./greenhouse');
const ashby = require('./ashby');
const lever = require('./lever');
const workable = require('./workable');
const recruitee = require('./recruitee');
const smartrecruiters = require('./smartrecruiters');
const rippling = require('./rippling');
const personio = require('./personio');
const breezy = require('./breezy');
const jazzhr = require('./jazzhr');
const workday = require('./workday');
const zoho = require('./zoho');
const icims = require('./icims');
const oracle = require('./oracle');
const bamboohr = require('./bamboohr');
const taleo = require('./taleo');
const pinpoint = require('./pinpoint');
const successfactors = require('./successfactors');
const comeet = require('./comeet');
const paylocity = require('./paylocity');
const teamtailor = require('./teamtailor');
const jobvite = require('./jobvite');
// Direct-employer adapters: one company each, bespoke backend, not a multi-tenant ATS.
const amazon = require('./amazon');
const netflix = require('./netflix');
const google = require('./google');
const varbi = require('./varbi');
const reachmee = require('./reachmee');
const jobylon = require('./jobylon');
const visma = require('./visma');
const recman = require('./recman');
const hrmanager = require('./hrmanager');
const talentadore = require('./talentadore');
const dayforce = require('./dayforce');
const manatal = require('./manatal');
const paycom = require('./paycom');
const eightfold = require('./eightfold');
const avature = require('./avature');
const brassring = require('./brassring');
const ukg = require('./ukg');
const adp = require('./adp');
const adp_workforcenow = require('./adp_workforcenow');
const silkroad = require('./silkroad');
const gem = require('./gem');
const kula = require('./kula');
const careerplug = require('./careerplug');
// 2026-12-08 batch. paycor and dover read paths their robots.txt disallows; registered on the owner's decision (2026-12-08).
const trinet = require('./trinet');
const hireology = require('./hireology');
const hirehive = require('./hirehive');
const deel = require('./deel');
const join = require('./join');
const werecruit = require('./werecruit');
const softgarden = require('./softgarden');
const firststage = require('./firststage');
const gohire = require('./gohire');
const hiringthing = require('./hiringthing');
const trakstar = require('./trakstar');
const freshteam = require('./freshteam');
const hirebridge = require('./hirebridge');
const pageup = require('./pageup');
const paradox = require('./paradox');
const phenompeople = require('./phenompeople');
const applicantpro = require('./applicantpro');
const isolved = require('./isolved');
const hibob = require('./hibob');
const paycor = require('./paycor');
const dover = require('./dover');
const polymer = require('./polymer');
const recooty = require('./recooty');
const harri = require('./harri');
const talentreef = require('./talentreef');
const csod = require('./csod');
const ripplehire = require('./ripplehire');
const gupy = require('./gupy');
const factorial = require('./factorial');
const onlyfy = require('./onlyfy');

const applicantstack = require('./applicantstack');
const applitrack = require('./applitrack');
const apploi = require('./apploi');
const geekhunter = require('./geekhunter');
const gr8people = require('./gr8people');
const jobscore = require('./jobscore');
const mindsight = require('./mindsight');
const peopleadmin = require('./peopleadmin');
const talnet = require('./talnet');
const traffit = require('./traffit');
const workstream = require('./workstream');

const adapters = {
  greenhouse,
  ashby,
  lever,
  workable,
  recruitee,
  smartrecruiters,
  rippling,
  personio,
  breezy,
  jazzhr,
  workday,
  zoho,
  icims,
  oracle,
  bamboohr,
  taleo,
  pinpoint,
  successfactors,
  comeet,
  paylocity,
  teamtailor,
  jobvite,
  amazon,
  netflix,
  google,
  varbi,
  reachmee,
  jobylon,
  visma,
  recman,
  hrmanager,
  talentadore,
  dayforce,
  manatal,
  paycom,
  eightfold,
  avature,
  brassring,
  ukg,
  adp,
  adp_workforcenow,
  silkroad,
  gem,
  kula,
  careerplug,
  trinet,
  hireology,
  hirehive,
  deel,
  join,
  werecruit,
  softgarden,
  firststage,
  gohire,
  hiringthing,
  trakstar,
  freshteam,
  hirebridge,
  pageup,
  paradox,
  phenompeople,
  applicantpro,
  isolved,
  hibob,
  paycor,
  dover,
  polymer,
  recooty,
  harri,
  talentreef,
  csod,
  ripplehire,
  gupy,
  factorial,
  onlyfy,
  applicantstack,
  applitrack,
  apploi,
  geekhunter,
  gr8people,
  jobscore,
  mindsight,
  peopleadmin,
  talnet,
  traffit,
  workstream,
};

function getAdapter(atsName) {
  const adapter = adapters[atsName];
  if (!adapter) throw new Error(`Unsupported ATS: ${atsName}`);
  return adapter;
}

module.exports = { getAdapter };
