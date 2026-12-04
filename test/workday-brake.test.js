'use strict';
/**
 * The Workday brake (src/adapters/workday.js), kept per Workday host (tenant site). Workday
 * throttles per tenant site: on 2026-12-04 ten tenants probed once each from one IP gave 6 x 200
 * and 4 x 429, and the same tenant flipped between 200 and 429 minute to minute. A process-wide
 * pause let the first tenant's 429 freeze every Workday crawl until the crawler's fetch timeout.
 * So a 429/503 pauses only its host (Retry-After, else 15s doubling to 15 min), a host paused for
 * long gives up at once as throttled, and the in-flight cap stays process-wide.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const wd = require('../src/adapters/workday');

const { _brake, wdFetch, wdRequest } = wd;
const realFetch = global.fetch;

const A = 'https://acme.wd1.myworkdayjobs.com';
const B = 'https://other.wd5.myworkdayjobs.com';
const HOST_A = 'acme.wd1.myworkdayjobs.com';
const HOST_B = 'other.wd5.myworkdayjobs.com';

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

// fetch answering from a list of [status, headers] in order (the last one repeats), optionally per
// host; records the virtual time of every call.
function answers(clock, seq, byHost = {}) {
  const calls = [];
  const seen = {};
  global.fetch = async (url, init) => {
    const host = new URL(String(url)).host;
    const list = byHost[host] || seq;
    const i = seen[host] = (seen[host] ?? -1) + 1;
    calls.push({ url: String(url), host, at: clock.t, init });
    const [status, headers] = list[Math.min(i, list.length - 1)];
    return new Response(status === 200 ? '{}' : '', { status, headers: headers || {} });
  };
  return calls;
}

const tick = () => new Promise((r) => setImmediate(r));

test.afterEach(() => { global.fetch = realFetch; _brake.reset(); });

test('defaults: 15s base, 15 min cap, give up past 20s, 4 in flight', () => {
  assert.equal(wd.BRAKE_BASE_MS, 15000);
  assert.equal(wd.BRAKE_MAX_MS, 15 * 60000);
  if (!process.env.WORKDAY_MAX_WAIT_MS) assert.equal(wd.WORKDAY_MAX_WAIT_MS, 20000);
  if (!process.env.WORKDAY_MAX_INFLIGHT) assert.equal(wd.WORKDAY_MAX_INFLIGHT, 4);
  assert.equal(_brake.maxWaitMs, wd.WORKDAY_MAX_WAIT_MS);
});

test('a 429 pauses only its own host for 15s, and an answer from that host resets its escalation', async () => {
  const clock = virtualClock();
  const calls = answers(clock, [[200]], { [HOST_A]: [[429], [200]] });
  assert.equal((await wdRequest(`${A}/x`)).status, 429);
  assert.equal(_brake.hosts.get(HOST_A).pausedUntil, 15000);
  assert.equal(_brake.hosts.get(HOST_A).throttles, 1);
  assert.equal(_brake.hosts.has(HOST_B), false, 'another host is not paused');

  // Host A's next request waits out its short pause; it fires at 15s.
  assert.equal((await wdRequest(`${A}/y`)).status, 200);
  assert.equal(calls[1].at, 15000);
  assert.equal(_brake.hosts.has(HOST_A), false, 'a non-throttled answer clears the host: escalation reset');
});

test('a 429 from host A does not delay a request to host B', async () => {
  const clock = virtualClock();
  const calls = answers(clock, [[200]], { [HOST_A]: [[429]] });
  await wdRequest(`${A}/x`);
  assert.ok(_brake.pauseLeft(HOST_A) > 0);
  assert.equal((await wdRequest(`${B}/y`)).status, 200);
  assert.equal(calls[1].host, HOST_B);
  assert.equal(calls[1].at, 0, 'host B fired at once');
});

test('a request waiting out host A\'s pause holds no in-flight slot, so host B still fires', async () => {
  const clock = { t: 0 };
  const sleeps = [];
  _brake.reset({
    now: () => clock.t,
    sleep: (ms) => new Promise((r) => sleeps.push({ ms, wake: () => { clock.t += ms; r(); } })),
    maxInflight: 1,
  });
  const calls = answers(clock, [[200]], { [HOST_A]: [[429], [200]] });
  await wdRequest(`${A}/1`); // 429: host A paused 15s
  const a2 = wdRequest(`${A}/2`); // waits the 15s out
  while (!sleeps.length) await tick();
  assert.equal(sleeps[0].ms, 15000);
  assert.equal(_brake.inflight, 0, 'no slot held while waiting');
  assert.equal((await wdRequest(`${B}/1`)).status, 200);
  assert.equal(calls[1].host, HOST_B);
  assert.equal(calls[1].at, 0);
  sleeps[0].wake();
  assert.equal((await a2).status, 200);
  assert.equal(calls[2].at, 15000);
});

test('after a long pause on host A its next request throws "Workday throttled" without fetching or taking a slot', async () => {
  const clock = virtualClock();
  const calls = answers(clock, [[429, { 'retry-after': '120' }]], { [HOST_B]: [[200]] });
  await wdRequest(`${A}/x`); // Retry-After 120s: longer than WORKDAY_MAX_WAIT_MS
  assert.equal(calls.length, 1);
  assert.equal(_brake.peakInflight, 1);
  _brake.peakInflight = 0;
  await assert.rejects(wdRequest(`${A}/y`), /^Error: Workday throttled \(acme\.wd1\.myworkdayjobs\.com paused 120s/);
  await assert.rejects(wdFetch(`${A}/z`, {}), /^Error: Workday throttled/);
  assert.equal(calls.length, 1, 'never fired');
  assert.equal(_brake.peakInflight, 0, 'never took an in-flight slot');
  assert.equal(clock.t, 0, 'gave up at once');
  assert.equal((await wdRequest(`${B}/y`)).status, 200, 'host B unaffected');
});

test('a request queued for a slot gives the slot back when its host is paused long meanwhile', async () => {
  virtualClock({ maxInflight: 1 });
  let release;
  const gate = new Promise((r) => { release = r; });
  let fired = 0;
  global.fetch = async () => { fired++; await gate; return new Response('', { status: 429, headers: { 'retry-after': '300' } }); };
  const first = wdRequest(`${A}/1`);
  const second = wdRequest(`${A}/2`); // queued behind the only slot
  while (fired < 1) await tick();
  release();
  assert.equal((await first).status, 429);
  await assert.rejects(second, /Workday throttled/);
  assert.equal(fired, 1);
  assert.equal(_brake.inflight, 0, 'slot handed back');
  assert.equal(_brake.queue.length, 0);
});

test('Retry-After is honoured per host, capped at 15 minutes', async () => {
  let clock = virtualClock();
  let calls = answers(clock, [[200]], { [HOST_A]: [[429, { 'retry-after': '10' }], [200]] });
  await wdFetch(`${A}/x`, {});
  assert.deepEqual(calls.map((c) => c.at), [0, 10000], 'a short Retry-After is waited out');

  clock = virtualClock();
  calls = answers(clock, [[200]], { [HOST_A]: [[503, { 'retry-after': '3600' }]] });
  await assert.rejects(wdFetch(`${A}/x`, {}), /^Error: Workday throttled \(HTTP 503 after 1 attempts, acme\.wd1\.myworkdayjobs\.com paused 900s\)/);
  assert.equal(_brake.hosts.get(HOST_A).pausedUntil, 15 * 60000, 'capped at 15 min');
  assert.equal(_brake.pauseLeft(HOST_B), 0, 'only host A paused');
  await wdFetch(`${B}/x`, {});
  assert.deepEqual(calls.map((c) => c.at), [0, 0]);
});

test('without Retry-After a host\'s pause doubles per consecutive throttle: 15s, 30s, 60s ... up to 15 min', async () => {
  const clock = virtualClock();
  answers(clock, [[429]]);
  const waits = [];
  for (let i = 0; i < 8; i++) {
    clock.t = Math.max(clock.t, _brake.hosts.get(HOST_A)?.pausedUntil || 0); // each answers after the last pause
    const before = clock.t;
    await wdRequest(`${A}/x`);
    waits.push(_brake.hosts.get(HOST_A).pausedUntil - before);
  }
  assert.deepEqual(waits, [15000, 30000, 60000, 120000, 240000, 480000, 900000, 900000]);
  // Host B starts its own escalation from the base.
  await wdRequest(`${B}/x`);
  assert.equal(_brake.hosts.get(HOST_B).pausedUntil - clock.t, 15000);
  assert.equal(_brake.hosts.get(HOST_B).throttles, 1);
  assert.equal(_brake.hosts.get(HOST_A).throttles, 8);
});

test('throttled answers to requests fired before a host\'s pause do not escalate it again', async () => {
  const clock = virtualClock();
  let release;
  const gate = new Promise((r) => { release = r; });
  let n = 0;
  global.fetch = async () => { n++; await gate; return new Response('', { status: 429 }); };
  const inflight = [1, 2, 3].map((i) => wdRequest(`${A}/${i}`));
  while (n < 3) await tick();
  release();
  await Promise.all(inflight);
  assert.equal(_brake.hosts.get(HOST_A).throttles, 1);
  assert.equal(_brake.hosts.get(HOST_A).pausedUntil, clock.t + 15000);
});

test('a stale throttled answer arriving after the host\'s pause ended does not escalate it either', async () => {
  const clock = virtualClock();
  const gates = [];
  global.fetch = () => new Promise((r) => gates.push(() => r(new Response('', { status: 429 }))));
  const r1 = wdRequest(`${A}/1`);
  const r2 = wdRequest(`${A}/2`);
  while (gates.length < 2) await tick();
  gates[0](); await r1; // pause 0..15s
  clock.t = 16000; // the pause is over when the second answer, fired at 0, arrives
  gates[1](); await r2;
  assert.equal(_brake.hosts.get(HOST_A).throttles, 1);
  assert.equal(_brake.hosts.get(HOST_A).pausedUntil, 15000);
});

test('a request still throttled after its retries throws "Workday throttled"; a long pause ends it sooner', async () => {
  let clock = virtualClock({ maxWaitMs: 60000 });
  let calls = answers(clock, [[429]]);
  await assert.rejects(wdFetch(`${A}/x`, {}), /^Error: Workday throttled \(HTTP 429 after 3 attempts/);
  assert.deepEqual(calls.map((c) => c.at), [0, 15000, 45000], 'at most 2 retries; short pauses are waited');

  clock = virtualClock(); // default 20s: the second throttle's 30s pause is too long to wait
  calls = answers(clock, [[429]]);
  await assert.rejects(wdFetch(`${A}/x`, {}), /^Error: Workday throttled \(HTTP 429 after 2 attempts, acme\.wd1\.myworkdayjobs\.com paused 30s\)/);
  assert.deepEqual(calls.map((c) => c.at), [0, 15000]);
});

test('a throttled crawl fails fast as throttled and does not fall back to probing every pod', async () => {
  const clock = virtualClock();
  const calls = answers(clock, [[429]]);
  await assert.rejects(
    wd.fetchJobs('acme', { careerUrl: 'https://acme.wd1.myworkdayjobs.com/en-US/Ext' }),
    /^Error: Workday throttled/,
  );
  assert.ok(!calls.some((c) => /robots\.txt/.test(c.url)), 'no discovery probes into a throttled Workday');
  assert.ok(clock.t <= 20000, `gave up after ${clock.t}ms, not after minutes`);
});

test('never more than WORKDAY_MAX_INFLIGHT requests in flight, across all hosts', async () => {
  assert.equal(_brake.maxInflight, wd.WORKDAY_MAX_INFLIGHT);
  virtualClock({ maxInflight: 3 });
  let live = 0, peak = 0;
  global.fetch = async () => {
    live++; peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 2));
    live--;
    return new Response('{}', { status: 200 });
  };
  const res = await Promise.all(Array.from({ length: 20 }, (_, i) => wdRequest(`https://t${i}.wd1.myworkdayjobs.com/x`)));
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
  await assert.rejects(wdRequest(`${A}/x`, {}, { signal: ac.signal }), /Workday crawl aborted/);
  await assert.rejects(wd.fetchJobs('acme', { careerUrl: 'https://acme.wd1.myworkdayjobs.com/en-US/Ext', signal: ac.signal }), /Workday crawl aborted/);
  assert.equal(fired, 0);
  assert.equal(_brake.inflight, 0);
});

test('a crawl aborted while waiting out its host\'s pause does not fire', async () => {
  const clock = virtualClock();
  const ac = new AbortController();
  _brake.sleep = async (ms) => { clock.t += ms; ac.abort(); };
  _brake.hostState(HOST_A).pausedUntil = 10000;
  let fired = 0;
  global.fetch = async () => { fired++; return new Response('{}', { status: 200 }); };
  await assert.rejects(wdRequest(`${A}/x`, {}, { signal: ac.signal }), /Workday crawl aborted/);
  assert.equal(fired, 0);
  assert.equal(_brake.inflight, 0);
});

test('the request timeout starts when the request fires, not while it waits out its host\'s pause', async () => {
  const clock = virtualClock();
  _brake.hostState(HOST_A).pausedUntil = 10000; // a short pause already in force
  let signal;
  global.fetch = async (url, init) => { signal = init.signal; return new Response('{}', { status: 200 }); };
  await wdRequest(`${A}/x`, {}, { timeoutMs: 5000 });
  assert.equal(clock.t, 10000);
  assert.equal(signal.aborted, false);
});
