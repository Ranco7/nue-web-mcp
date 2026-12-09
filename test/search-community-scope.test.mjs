import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const tool = getTools('full').find(t => t.name === 'nue_mcp_search_web');
const context = '猫为什么喜欢踩奶？想找网友亲历和社区讨论，优先中文';
const rows = [
  ['https://forum.example/t/1', '猫咪把毛毯当成踩奶的地方'],
  ['https://board.example/t/2', '猫咪踩奶：你家也是吗'],
  ['https://www.reddit.com/r/cats/comments/a12bd/kneading/', 'Why does my cat knead?'],
  ['https://www.reddit.com/r/cats/', 'Cat discussion index'],
].map(([url, title]) => ({ url, title, text: title }));
const urls = (rows) => rows.map(r => r.url).sort();

function controlled(t, getRows) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    assert.equal(new URL(input).hostname, 'mcp.exa.ai');
    const args = JSON.parse(options.body).params.arguments;
    calls.push(args);
    return Response.json({ result: { structuredContent: { results: getRows() } } });
  });
  return calls;
}
async function invoke(query, extra = {}) {
  const response = await callTool(tool, {
    query, mode: 'auto', intent: 'community', providers: ['exa'], maxProviders: 1, limit: 6, ...extra,
  });
  assert.equal(response.isError, undefined, response.content[0].text);
  return response.structuredContent;
}

test('explicitly non-exclusive mentions neither scope nor promote a source, regardless of the available candidates', async t => {
  let fixture = rows.slice(0, 2);
  const calls = controlled(t, () => fixture);
  const ordinary = await invoke(context);
  assert.deepEqual(urls(ordinary.results), urls(fixture));
  for (const suffix of [
    '，不限于 Reddit',
    '，不局限於 Reddit',
    '，不限于「Reddit」',
    '，不限于 old.reddit.com。',
    '，不要只看 reddit.com',
    '; not limited to Reddit',
    '; not just on Reddit',
  ]) {
    const query = context + suffix;
    const found = await invoke(query);
    assert.deepEqual(found.results, ordinary.results);
    assert.equal(found.coverage.urlScope, undefined);
    assert.equal(found.coverage.answerAssessment, 'not_assessed');
    assert.equal(calls.at(-1).query, query);
    assert.equal(calls.at(-1).numResults, 6);
    assert.match(calls.at(-1).objective, /discussion threads and first-hand accounts/u);
    assert.doesNotMatch(calls.at(-1).objective, /participants’ comments on Reddit/u);
  }
  fixture = rows;
  const all = await invoke(context + '，不限于 Reddit');
  assert.deepEqual(all.results, (await invoke(context)).results, 'Reddit is still allowed, but not boosted');
  assert.equal(calls.length, 10);
});

test('quoted opt-out phrases preserve an actual exclusive forum request and explicit site filters', async t => {
  const calls = controlled(t, () => rows);
  for (const suffix of [
    '，仅限 Reddit',
    '，仅限 Reddit，不限于某个品种',
    '，仅限 Reddit，原帖需要含“不限于 Reddit”这句话',
    '，仅限 Reddit，原帖需要含"not limited to Reddit"这句话',
    '，只在「Reddit」找亲历讨论',
    '，仅限 Reddit，但不限于 Reddit 的猫版',
    '，不限于 Reddit。但搜索只看 Reddit',
    '，仅限 Reddit；不限于 Reddit',
    '，不局限于 Reddit.com.cn，只找 Reddit',
    '，Reddit 社区讨论，不限于 Reddit.com.cn',
    '，仅限 Reddit，找包含：「先看现在的帖子，\n不限于 Reddit」',
    '，本来不限于 Reddit，现改成只找 Reddit',
    '; only on Reddit, not limited to Reddit’s r/cats board',
    '，只在 Reddit 找讨论，不限于 Reddit“的猫版”',
    '，摘录原话如下：\n不限于 Reddit',
    '，标题含「谈谈猫，不限于 Reddit',
    '。不能说，不限于 Reddit',
  ]) {
    const query = context + suffix;
    const found = await invoke(query);
    assert.deepEqual(urls(found.results), urls([rows[2]]));
    assert.deepEqual(found.coverage.urlScope, { host: 'reddit.com', returnedMatches: 1 });
    assert.equal(calls.at(-1).query, query + ' site:reddit.com');
  }
  const literal = context + '，不限于 Reddit site:reddit.com';
  const scoped = await invoke(literal);
  assert.deepEqual(urls(scoped.results), urls([rows[2]]), 'literal site authority and its existing thread check survive');
  assert.deepEqual(scoped.coverage.urlScope, { host: 'reddit.com', returnedMatches: 1 });
  assert.equal(calls.at(-1).query, literal, 'literal site selector is not duplicated');
  const path = context + '，不限于 Reddit site:forum.example/t/1';
  const limited = await invoke(path);
  assert.deepEqual(urls(limited.results), urls([rows[0]]));
  assert.deepEqual(limited.coverage.urlScope, { host: 'forum.example', pathPrefix: '/t/1', returnedMatches: 1 });
  assert.equal(calls.at(-1).query, path);
});

test('structured include/exclude domains still win; exact merge and negative prose are not reinterpreted', async t => {
  const calls = controlled(t, () => rows);
  const query = context + '，不限于 Reddit';
  const included = await invoke(query, { includeDomains: ['forum.example'] });
  assert.deepEqual(urls(included.results), urls([rows[0]]));
  assert.deepEqual(included.coverage.urlScope, { host: 'forum.example', returnedMatches: 1 });
  assert.equal(calls.at(-1).query, query + ' site:forum.example');
  assert.match(calls.at(-1).objective, /comments on Reddit.*site:forum\.example/u);
  const excluded = await invoke(query, { excludeDomains: ['reddit.com'] });
  assert.deepEqual(urls(excluded.results), urls(rows.slice(0, 2)));
  assert.equal(calls.at(-1).query, query);
  assert.match(calls.at(-1).objective, /comments on Reddit/u);
  const negative = context + '，不要 Reddit';
  await invoke(negative);
  assert.equal(calls.at(-1).query, negative); // Existing prose negative stays in the provider query.
  const merged = await invoke(query, { mode: 'merge' });
  assert.deepEqual(urls(merged.results), urls(rows));
  assert.equal(calls.at(-1).query, query);
  assert.equal(calls.at(-1).objective, query);
  assert.equal(calls.length, 4);
});

const vendorHosts = {
  'mcp.exa.ai': 'exa', 'search.parallel.ai': 'parallel',
  'api.keenable.ai': 'keenable', 'api.firecrawl.dev': 'firecrawl',
};
const repeatedExperience = (query, count) => Array.from({ length: count }, (_, i) => ({
  url: 'https://www.reddit.com/r/cats/comments/abc' + i + '/topic/',
  title: query + ' – participant ' + i,
  text: query + ' This is a separate participant’s experience.',
}));
function mockSearchTransport(t, fixture) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input), provider = vendorHosts[url.hostname];
    if (!provider) {
      assert.equal(url.hostname, 'git-scm.com');
      assert.equal(options?.method ?? 'GET', 'GET');
      calls.push('official-reference');
      return new Response('<title>Git - git-rebase Documentation</title><main><h1>git-rebase</h1>' +
        '<h2>NAME</h2><p>The manual explains the documentation for this Git command and its scope.</p></main>',
      { headers: { 'content-type': 'text/html' } });
    }
    const request = JSON.parse(options.body);
    const args = request.params?.arguments ?? request;
    calls.push(provider);
    const results = fixture(provider, args.query ?? args.search_queries[0]).map(r => ({
      ...r, excerpt: r.text, description: r.text, snippet: r.text,
    }));
    return Response.json(provider === 'firecrawl' ? { data: { web: results } } :
      provider === 'keenable' ? { results } : { result: { structuredContent: { results } } });
  });
  return calls;
}
async function auto(query, extra = {}) {
  const response = await callTool(tool, { query, ...extra });
  assert.equal(response.isError, undefined, response.content[0].text);
  return response.structuredContent;
}

test('a mixed documentation request neither buys another provider nor silently reads the manual', async t => {
  const mixed = 'git rebase documentation and firsthand discussion; not limited to Reddit';
  const userHasManual = 'I already have the git diff documentation. Please find firsthand discussions about the --stat option; not limited to Reddit';
  const supplied = repeatedExperience(mixed, 4);
  const calls = mockSearchTransport(t, (provider, query) => query.startsWith('git rebase documentation and') ? supplied : []);
  const discussions = await auto(mixed);
  assert.deepEqual(calls.splice(0), ['exa', 'parallel', 'keenable']);
  assert.deepEqual(urls(discussions.results), urls(supplied));
  assert.equal(discussions.coverage.urlScope.host, 'reddit.com');
  const empty = await auto(userHasManual);
  assert.deepEqual(calls.splice(0), ['exa', 'parallel', 'keenable', 'firecrawl']);
  assert.deepEqual(empty.results, []);
  // The guard must not turn off the independently authorized ordinary manual path.
  const manual = await auto('git rebase documentation');
  assert.equal(calls.at(-1), 'official-reference');
  assert.equal(manual.results[0]?.url, 'https://git-scm.com/docs/git-rebase');
});

test('open community search keeps the ordinary multi-domain coverage gate and the outside passage', async t => {
  const query = 'cat knead firsthand; not just Reddit';
  const archive = { url: 'https://pet-forum.example/threads/independent', title: 'Kneading before sleep',
    text: 'My older cat alternates paws on soft blankets before sleep, but never on smooth fabric.' };
  const calls = mockSearchTransport(t, provider => provider === 'exa' ? repeatedExperience(query, 3) : [archive]);
  const found = await auto(query, { providers: ['exa'], maxProviders: 2, limit: 3 });
  assert.deepEqual(calls, ['exa', 'parallel']);
  const independent = found.results.find(r => r.url === archive.url);
  assert.equal(independent?.snippet, archive.text);
  assert.deepEqual(independent?.providers, ['parallel']);
  assert.equal(found.coverage.urlScope, undefined);
  assert.equal(found.coverage.answerAssessment, 'not_assessed');
});

test('standard-source hints, literal IETF scope, and previously open mixed evidence stay on their original paths', async t => {
  const issuer = { url: 'https://www.rfc-editor.org/rfc/rfc9111.html', title: 'RFC 9111: HTTP Caching', text: 'HTTP cache specification' };
  const datatracker = { url: 'https://datatracker.ietf.org/doc/rfc8470/', title: 'RFC 8470: Using Early Data in HTTP', text: 'HTTP early-data specification' };
  const forum = rows[2];
  const calls = controlled(t, () => [forum, issuer, datatracker]);
  const implementation = 'Find firsthand implementation discussions about deploying RFC 8470 and RFC 9111, not the standards texts; not limited to Reddit';
  const scoped = await invoke(implementation);
  assert.deepEqual(urls(scoped.results), urls([forum]));
  assert.deepEqual(scoped.coverage.urlScope, { host: 'reddit.com', returnedMatches: 1 });
  assert.equal(calls.at(-1).query, implementation + ' site:reddit.com');
  assert.match(calls.at(-1).objective, /comments on Reddit/u);
  assert.doesNotMatch(calls.at(-1).objective, /site:rfc-editor\.org/u);

  const standards = 'Find RFC 8470 and RFC 9111 original publications';
  const pure = await invoke(standards);
  assert.equal(calls.at(-1).query, standards + ' site:rfc-editor.org');
  assert.equal(pure.coverage.urlScope, undefined, 'the pure standard author hint is not a local URL filter');
  const literal = standards + ' site:ietf.org';
  const ietf = await invoke(literal);
  assert.equal(calls.at(-1).query, literal);
  assert.deepEqual(urls(ietf.results), urls([datatracker]));
  assert.deepEqual(ietf.coverage.urlScope, { host: 'ietf.org', returnedMatches: 1 });

  const both = 'Find the official original paper and firsthand implementation discussions; not limited to Reddit';
  const mixed = await invoke(both);
  assert.equal(calls.at(-1).query, both);
  assert.match(calls.at(-1).objective, /comments on Reddit/u);
  assert.deepEqual(urls(mixed.results), urls([forum, issuer, datatracker]));
  assert.equal(mixed.coverage.urlScope, undefined);
});

test('an opt-out must name the inferred forum and may not override an earlier quoted source condition', async t => {
  const hn = { url: 'https://news.ycombinator.com/item?id=8571234', title: 'Firsthand Dropbox observations', text: 'Independent HN discussion.' };
  const reddit = { ...rows[2], url: rows[2].url.replace('www.', 'old.') };
  const other = { url: 'https://support.dropbox.com/files/sync', title: 'Dropbox synchronization', text: 'The product support page.' };
  const fixture = [hn, reddit, other];
  const calls = controlled(t, () => fixture);
  const q = '找 Dropbox 的亲历讨论，按这个来源条件';
  for (const [query, host, retained] of [
    [q + '『只在 news.ycombinator.com 找』，不限于 Reddit', 'news.ycombinator.com', hn],
    ['😸 找 Dropbox 的亲历讨论，“来自本地测试”后按『只在 news.ycombinator.com 找』，不限于 「 Reddit 」', 'news.ycombinator.com', hn],
    [q + '『只在 old.reddit.com 找』，不限于 Reddit', 'old.reddit.com', reddit],
    [q + '『只找 Reddit 讨论』，不限于 Reddit', 'reddit.com', reddit],
    [q + '『只看 Reddit』，不限于 news.ycombinator.com', 'reddit.com', reddit],
    [q + '『只在 support.dropbox.com 找』，不限于 Reddit', 'support.dropbox.com', other],
    ['Find firsthand Dropbox comparisons; not just on old.reddit.com', 'old.reddit.com', reddit],
  ]) {
    const found = await invoke(query);
    assert.deepEqual(urls(found.results), urls([retained]));
    assert.deepEqual(found.coverage.urlScope, { host, returnedMatches: 1 });
    assert.equal(calls.at(-1).query, query + ' site:' + host);
  }
  // Ordinary product names are not source restrictions; the terminal forum
  // in a standalone qualifier may be quoted or named by a canonical subhost.
  for (const query of [
    'Find Dropbox storage behavior notes and the paid-plan checklist',
    'Find firsthand discussion of the Dropbox desktop client; not limited to old.reddit.com',
    '找 Dropbox 的亲历讨论，不限于「 Reddit 」',
    'Find firsthand Dropbox comparisons; not limited to Hacker News',
  ]) {
    const found = await invoke(query);
    assert.deepEqual(urls(found.results), urls(fixture));
    assert.equal(found.coverage.urlScope, undefined);
    assert.equal(calls.at(-1).query, query);
  }
});
