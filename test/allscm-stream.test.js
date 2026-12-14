'use strict';
// AllSCM's feed outgrew a Node string (~512 MB) in 2026-12, so pull-aggregators-local.js reads it as
// a stream and cuts complete <job> elements off as they arrive.
const test = require('node:test');
const assert = require('node:assert');
const { takeFeedJobs, parseFeedJob } = require('../scripts/pull-aggregators-local');

const FEED = `<?xml version="1.0"?><jobs><job><id>1</id><title><![CDATA[Supply <b>Chain</b> Analyst]]></title><url>https://x/1</url></job>
<job id="a"><id>2</id><company_name>Acme</company_name></job><job><id>3</id><title>Planner</title></job></jobs>`;

test('the stream yields every job whatever the chunk boundaries', () => {
  for (const size of [1, 3, 7, 50, FEED.length]) {
    const ids = [];
    let buf = '';
    for (let i = 0; i < FEED.length; i += size) {
      buf += FEED.slice(i, i + size);
      const { blocks, rest } = takeFeedJobs(buf);
      buf = rest;
      for (const b of blocks) ids.push(parseFeedJob(b).id);
    }
    for (const b of takeFeedJobs(buf).blocks) ids.push(parseFeedJob(b).id);
    assert.deepEqual(ids, ['1', '2', '3'], `chunks of ${size}`);
  }
});

test('a job is parsed into its fields, CDATA unwrapped', () => {
  const { blocks } = takeFeedJobs(FEED);
  assert.equal(blocks.length, 3, '<jobs> itself is not a job');
  assert.deepEqual(parseFeedJob(blocks[0]), { id: '1', title: 'Supply <b>Chain</b> Analyst', url: 'https://x/1' });
  assert.equal(parseFeedJob(blocks[1]).company_name, 'Acme');
});

test('an unfinished job waits for the next chunk', () => {
  const { blocks, rest } = takeFeedJobs('<jobs><job><id>9</id><tit');
  assert.equal(blocks.length, 0);
  assert.equal(rest, '<job><id>9</id><tit');
});
