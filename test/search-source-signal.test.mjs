import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';
import { withReturnedCoverage } from '../lib/routing.mjs';

const tool = getTools('full').find(t => t.name === 'nue_mcp_search_web');
const args = { providers: ['exa'], maxProviders: 1, limit: 5 };
const first = { url: 'https://publications.example.org/standards/thermal', title: 'Thermal Specification', text: 'Thermal properties are listed here.' };
const neighbor = { url: 'https://publications.example.org/standards/thermalish', title: 'Similar index', text: 'General index.' };
const mirror = { url: 'https://archive.example.net/standards/thermal', title: 'Copy of Thermal Specification', text: 'Copy of a publication.' };
const query = '请找机构自己发布的温度测量规范原文，解释温漂情况下该怎么核对读数。';
function fixture(t, rows) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async input => {
    calls.push(String(input));
    return Response.json({ result: { structuredContent: { results: rows } } });
  });
  return calls;
}
async function get(q, options = {}) {
  const reply = await callTool(tool, { ...args, query: q, ...options });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  return reply.structuredContent;
}

test('zero word overlap does not claim to have assessed the answer or its publisher', async t => {
  const calls = fixture(t, [first, mirror]);
  const result = await get(query);
  assert.deepEqual(result.results.map(x => x.url), [first.url, mirror.url]);
  assert.equal(result.coverage.returned.relevant, 0);
  assert.equal(result.coverage.answerAssessment, 'not_assessed');
  assert.equal(result.coverage.urlScope, undefined, 'no verified URL scope follows from these words');
  const sample = result.coverage.firstResultTermOverlap;
  assert.equal(sample.matched, 0);
  assert.ok(sample.required > 0 && sample.total >= sample.required);
  assert.equal(calls.length, 1);
});

test('an explicit path is URL evidence even with too little word overlap; siblings and off-host copies are not evidence', async t => {
  const calls = fixture(t, [neighbor, mirror, first]);
  const scope = 'site:publications.example.org/standards/thermal ';
  const present = await get(scope + query);
  assert.deepEqual(present.results.map(r => r.url), [first.url]);
  assert.equal(present.coverage.returned.relevant, 0);
  assert.ok(present.coverage.firstResultTermOverlap.matched < present.coverage.firstResultTermOverlap.required);
  assert.deepEqual(present.coverage.urlScope, {
    host: 'publications.example.org', pathPrefix: '/standards/thermal', returnedMatches: 1,
  });
  const absent = await get('site:publications.example.org/standards/absent ' + query);
  assert.deepEqual(absent.results, []);
  assert.deepEqual(absent.coverage.urlScope, {
    host: 'publications.example.org', pathPrefix: '/standards/absent', returnedMatches: 0,
  });
  assert.equal(absent.coverage.answerAssessment, 'not_assessed');
  assert.equal(absent.coverage.firstResultTermOverlap, undefined);
  assert.equal(calls.length, 2);
});

test('only the applied URL filter is reported; negation, disjunction and a looser result view do not inherit stale evidence', async t => {
  fixture(t, [first]);
  for (const q of ['-site:publications.example.org', 'site:publications.example.org OR site:archive.example.net']) {
    const result = await get(q + ' ' + query);
    assert.equal(result.coverage.urlScope, undefined);
  }
  const result = await get('site:archive.example.net ' + query, { includeDomains: ['publications.example.org'] });
  assert.deepEqual(result.coverage.urlScope, { host: 'publications.example.org', returnedMatches: 1 });
  const view = withReturnedCoverage(result.coverage, [], query);
  assert.deepEqual(view.urlScope, { host: 'publications.example.org', returnedMatches: 0 });
  assert.equal(view.firstResultTermOverlap, undefined);
});

test('a strong second row does not hide below-threshold wording on the first', async t => {
  const other = { url: 'https://archive.example.net/guide', title: 'azimuth isotope phase voltage coefficient' };
  fixture(t, [first, other]);
  const result = await get('azimuth isotope phase voltage coefficient', {mode:'single'});
  assert.equal(result.results[0].url, first.url);
  assert.equal(result.coverage.returned.relevant, 1);
  assert.deepEqual(result.coverage.firstResultTermOverlap, {matched:0,required:2,total:5});
});

test('optional evidence cannot displace otherwise fitting rows or coverage', async t => {
  const article={...first,text:'Calibration notes. '.repeat(36)};
  fixture(t,[article]);
  const wide=await get(query);
  const {answerAssessment,urlScope,firstResultTermOverlap,...previousCoverage}=wide.coverage;
  assert.equal(wide.continuation,undefined);
  const budget=JSON.stringify({...wide,coverage:previousCoverage}).length+3;
  assert.ok(budget>=1000);
  const tight=await get(query,{maxOutputChars:budget});
  assert.equal(tight.continuation,undefined);
  assert.deepEqual(tight.results,wide.results);
  assert.equal(tight.coverage.basis,'term_overlap');
  assert.deepEqual(tight.coverage.returned,previousCoverage.returned);
});
