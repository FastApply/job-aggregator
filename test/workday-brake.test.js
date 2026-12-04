'use strict';
/**
 * The process-wide Workday brake (src/adapters/workday.js). Workday throttles by caller: on
 * 2026-12-04 5,373 Workday boards returned nothing for days because every crawl slot rode out its
 * own 429s on its own schedule. A 429/503 must now pause EVERY Workday request, honour Retry-After,
 * escalate while it persists, and the number of requests in flight is capped.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const wd = require('../src/adapters/workday');

const { _brake, wdFetch, wdRequest } = wd;
const realFetch = global.fetch;

// A virtual clock: sleep(ms) moves time to at least start + ms, at once.
function virtualClock(opts = {}) {
  const clock = { t: 0 };
  _brake.reset({
    now: () => clock.t,
    sleep: async (ms) => { const start = clock.t; await Promise.resolve(); clock.t = Math.max(clock.t, start + ms); },
    ...opts,
  });
  return clock;
}

// fetch answering from a list of [status, headers] in order (the last one repeats); records the
// virtual time of every call.
function answers(clock, seq) {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), at: clock.t, init });
    const [status, headers] = seq[Math.min(calls.length - 1, seq.length - 1)];
    return new Response(status === 200 ? '{}' : '', { status, headers: headers || {} });
  };
  return calls;
}

test.afterEach(() => { global.fetch = realFetch; _brake.reset(); });

test('a 429 pauses every later Workday request for 60s, and an answer resets the escalation', async () => {
  const clock = virtualClock();
  const calls = answers(clock, [[429], [200]]);
  const first = await wdRequest('https://acme.wd1.myworkdayjobs.com/x');
  assert.equal(first.status, 429);
  assert.equal(_brake.pausedUntil, 60000);
  // A different request (another tenant, even) waits out the pause before it fires.
  const second = await wdRequest('https://other.wd5.myworkdayjobs.com/y');
  assert.equal(second.status, 200);
  assert.equal(calls[1].at, 60000);
  assert.equal(_brake.throttles, 0, 'a non-throttled answer resets the escalation');
});

test('Retry-After is honoured, capped at 15 minutes', async () => {
  let clock = virtualClock();
  let calls = answers(clock, [[429, { 'retry-after': '120' }], [200]]);
  await wdFetch('https://acme.wd1.myworkdayjobs.com/x', {});
  assert.deepEqual(calls.map((c) => c.at), [0, 120000]);

  clock = virtualClock();
  calls = answers(clock, [[503, { 'retry-after': '3600' }], [200]]);
  await wdFetch('https://acme.wd1.myworkdayjobs.com/x', {});
  assert.deepEqual(calls.map((c) => c.at), [0, 15 * 60000]);
});

test('without Retry-After the pause doubles per consecutive throttle, up to 15 minutes', async () => {
  const clock = virtualClock();
  answers(clock, [[429]]);
  const waits = [];
  for (let i = 0; i < 6; i++) {
    clock.t = Math.max(clock.t, _brake.pausedUntil); // each throttle answers after the last pause
    const before = clock.t;
    await wdRequest('https://acme.wd1.myworkdayjobs.com/x');
    waits.push(_brake.pausedUntil - before);
  }
  assert.deepEqual(waits, [60000, 120000, 240000, 480000, 900000, 900000]);
});

test('throttled answers to requests fired before the pause do not escalate it again', async () => {
  const clock = virtualClock();
  let release;
  const gate = new Promise((r) => { release = r; });
  let n = 0;
  global.fetch = async () => { n++; await gate; return new Response('', { status: 429 }); };
  const inflight = [1, 2, 3].map((i) => wdRequest(`https://acme.wd1.myworkdayjobs.com/${i}`));
  while (n < 3) await new Promise((r) => setImmediate(r));
  release();
  await Promise.all(inflight);
  assert.equal(_brake.throttles, 1);
  assert.equal(_brake.pausedUntil, clock.t + 60000);
});

test('a request still throttled after its retries throws "Workday throttled"', async () => {
  const clock = virtualClock();
  const calls = answers(clock, [[429]]);
  await assert.rejects(wdFetch('https://acme.wd1.myworkdayjobs.com/x', {}), /^Error: Workday throttled \(HTTP 429 after 3 attempts\)/);
  assert.equal(calls.length, 3, 'at most 2 retries; the brake does the waiting');
  assert.deepEqual(calls.map((c) => c.at), [0, 60000, 180000]);
});

test('a throttled crawl fails as throttled and does not fall back to probing every pod', async () => {
  const clock = virtualClock();
  const calls = answers(clock, [[429]]);
  await assert.rejects(
    wd.fetchJobs('acme', { careerUrl: 'https://acme.wd1.myworkdayjobs.com/en-US/Ext' }),
    /^Error: Workday throttled/,
  );
  assert.ok(!calls.some((c) => /robots\.txt/.test(c.url)), 'no discovery probes into a throttled Workday');
});

test('never more than WORKDAY_MAX_INFLIGHT requests in flight', async () => {
  assert.equal(_brake.maxInflight, wd.WORKDAY_MAX_INFLIGHT);
  if (!process.env.WORKDAY_MAX_INFLIGHT) assert.equal(wd.WORKDAY_MAX_INFLIGHT, 4, 'default 4');
  virtualClock({ maxInflight: 3 });
  let live = 0, peak = 0;
  global.fetch = async () => {
    live++; peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 2));
    live--;
    return new Response('{}', { status: 200 });
  };
  const res = await Promise.all(Array.from({ length: 20 }, (_, i) => wdRequest(`https://acme.wd1.myworkdayjobs.com/${i}`)));
  assert.equal(res.length, 20);
  assert.equal(peak, 3);
  assert.equal(_brake.peakInflight, 3);
  assert.equal(_brake.inflight, 0, 'every slot released');
});

test('a crawl the crawler gave up on stops firing requests', async () => {
  virtualClock();
  let fired = 0;
  global.fetch = async () => { fired++; return new Response('{}', { status: 200 }); };
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(wdRequest('https://acme.wd1.myworkdayjobs.com/x', {}, { signal: ac.signal }), /Workday crawl aborted/);
  await assert.rejects(wd.fetchJobs('acme', { careerUrl: 'https://acme.wd1.myworkdayjobs.com/en-US/Ext', signal: ac.signal }), /Workday crawl aborted/);
  assert.equal(fired, 0);
  assert.equal(_brake.inflight, 0);
});

test('the request timeout starts when the request fires, not while it waits out the brake', async () => {
  const clock = virtualClock();
  _brake.pausedUntil = 10 * 60000; // a long pause already in force
  let signal;
  global.fetch = async (url, init) => { signal = init.signal; return new Response('{}', { status: 200 }); };
  await wdRequest('https://acme.wd1.myworkdayjobs.com/x', {}, { timeoutMs: 5000 });
  assert.equal(clock.t, 10 * 60000);
  assert.equal(signal.aborted, false);
});
