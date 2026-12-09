import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../lib/server.mjs';
import worker from '../src/worker.mjs';

const origin = 'https://manual.example.org', seed = origin + '/docs/';
const release = origin + '/docs/r-2026-17';
const parameters = new URL('/docs/配置/发布失败时勿记日志', origin).href;
const namedRelease = new URL('/docs/发布日志', origin).href;
const news = '本版发布了筛选器，新增离线导出。';
const link = (href, label, attrs = '') => '<a href="' + href + '"' + attrs + '>' + label + '</a>';
const document = content => '<html><title>手册</title>' + content + '</html>';

async function surface(t, node = false, children = new Map()) {
  const pages = new Map([
    [release, '<main><h1>发布日志</h1><p>' + news + '</p></main>'],
    [parameters, '<main><h1>发布失败时勿记日志</h1><p>该参数只控制失败日志的写入，与产品版本变动无关。</p></main>'],
    [namedRelease, '<main><h1>发布日志</h1><p>' + news + '</p></main>'],
    ...children,
  ]);
  const requested = [];
  t.mock.method(globalThis, 'fetch', async href => {
    requested.push(href);
    assert.ok(pages.has(href), 'unexpected request ' + href);
    return new Response(document(pages.get(href)), { headers: { 'content-type': 'text/html; charset=utf-8' } });
  });
  let invoke;
  if (node) {
    const server = createServer({ toolset: 'full' });
    const client = new Client({ name: 'crawl-label-contract', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    t.after(async () => { await client.close(); await server.close(); });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    invoke = (name, args) => client.callTool({ name, arguments: args });
  } else {
    invoke = async (name, args) => {
      const reply = await worker.fetch(new Request('https://worker.example/mcp/offline-fixture', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }), { NUE_TOOLSET:'full', MCP_AUTH_TOKEN:'offline-fixture' });
      assert.equal(reply.status, 200);
      return (await reply.json()).result;
    };
  }
  return async (body, query, target, options = {}) => {
    pages.set(seed, body);
    const { frontier = [[target, 1]], depth = 1 } = options;
    const expected = [[seed, 0], ...frontier];
    const r = await invoke('nue_mcp_crawl_site', { url:seed, pathPrefix:'/docs', engine:'local', depth, limit:expected.length,
      maxChars:500, maxOutputChars:2500, maxUtf8Bytes:2500, maxTokens:2500, ...(query && {query}) });
    assert.equal(r.isError, undefined, r.content[0]?.text);
    const result = r.structuredContent;
    assert.deepEqual(requested.splice(0), expected.map(([url]) => url));
    assert.deepEqual(result.results.map(({url, depth}) => [url, depth]), expected);
    assert.equal(result.attempted, expected.length);
    assert.equal(result.remaining, 1);
    assert.equal(result.stopReason, 'page_limit');
    return result.results;
  };
}

const links = '<p>' + link('/docs/r-2026-17', '发布日志') + '</p><p>' +
  link(parameters, '发布失败时勿记日志参数') + '</p>';
const home = '<main><h1>产品文档</h1>' + links + '</main>';

for (const runtime of ['Node', 'Worker']) {
  test(runtime + ' Crawl uses the complete published link label before loose path terms', async t => {
    const crawl = await surface(t, runtime === 'Node');
    for (const q of [undefined, '发布日志', '「发布日志」']) {
      await t.test(q ?? 'ordinary breadth-first order', async () => {
        const rows = await crawl(home, q, release);
        assert.match(rows[1].text, /新增离线导出/u);
      });
    }
  });
}

test('a complete pathname segment remains stronger than label-only evidence', async t => {
  const crawl = await surface(t);
  const home = '<main>' + link(parameters, '发布日志') + link(namedRelease, '版本变动') + '</main>';
  await crawl(home, '发布日志', namedRelease);
});

test('equal exact labels keep page order rather than favoring a scattered pathname', async t => {
  const crawl = await surface(t);
  const home = '<main>' + link(release, '发布日志') + link(parameters, '发布日志') +
    link(parameters + '#again', '发布日志') + '</main>';
  await crawl(home, '发布日志', release);
});

test('suffixes, quotes, hidden text and conflicting duplicate targets cannot promote a link', async t => {
  const crawl = await surface(t);
  const weakPath = link(parameters, '写入配置');
  for (const candidate of [
    link(release, '发布失败时不要查发布日志'), link(release, '「发布日志」'),
    link(release, '发布日志', ' hidden'), link(release, '发布日志', ' style="display: none"'),
    link(release, '设置示例') + '<template><template></template>' + link(release, '发布日志') + '</template>',
    link(release, '设置示例') + link(release + '#flags', '发布日志') + link(release, '发布日志'),
    link(release, '发布日志') + link(release + '#flags', '设置示例'),
  ]) await crawl('<main>' + weakPath + candidate + '</main>', '发布日志', parameters);
});

test('a navigation-only page still offers the exact visible anchor and keeps its trimmed preview', async t => {
  const crawl = await surface(t);
  const rows = await crawl('<body><nav>' + link(parameters, '写入配置') +
    link(release, '发布<span>日志</span>') + '</nav></body>', '发布日志', release);
  assert.equal(rows[0].text, '');
  assert.match(rows[1].text, /新增离线导出/u);
});

test('a conflicting label on another parent does not promote the shared target at the next depth', async t => {
  const a = origin + '/docs/guide-a', b = origin + '/docs/guide-b';
  const crawl = await surface(t, false, new Map([
    [a, '<main>' + link(release, '发布日志') + link(parameters, '写入配置') + '</main>'],
    [b, '<main>' + link(release + '#flags', '配置样例') + '</main>'],
  ]));
  const top = '<main>' + link(a, '章节 A') + link(b, '章节 B') + '</main>';
  await crawl(top, '发布日志', parameters, { depth: 2, frontier: [[a, 1], [b, 1], [parameters, 2]] });
});

test('the same literal hidden style cannot boost a Crawl label with or without HTML attribute quotes', async t => {
  const changelog = new URL('/docs/本次发布的版本日志', origin).href;
  const feedback = origin + '/docs/feedback-archive';
  const published = '本期加入正式的离线导出。';
  const crawl = await surface(t, false, new Map([
    [changelog, '<main><p>' + published + '</p></main>'],
    [feedback, '<main><p>这是仅供记录页面模板的反馈存档。</p></main>'],
  ]));
  const real = '<main><h1>产品手册</h1><p>' + link(changelog, '版本改动清单') + '</p>';
  for (const [name, hidden] of [
    ['quoted display', '<p>' + link(feedback, '发布日志', ' style="display:none"') + '</p>'],
    ['bare display', '<p>' + link(feedback, '发布日志', ' style=display:none') + '</p>'],
    ['mixed-case bare display', '<p>' + link(feedback, '发布日志', ' STYLE=DiSpLaY:NoNe') + '</p>'],
    ['bare visibility on an ancestor', '<div style=visibility:hidden>' + link(feedback, '发布日志') + '</div>'],
  ]) {
    await t.test(name, async () => {
      const rows = await crawl(real + hidden + '</main>', '发布日志', changelog);
      assert.ok(rows[1].text.includes(published));
    });
  }
  await t.test('an otherwise visible exact label remains eligible', async () => {
    const visible = link(release, '<img src="/icons/mark" style=display:none>发布日志', ' style=display:block');
    const rows = await crawl(real + '<p>' + visible + '</p></main>', '发布日志', release);
    assert.match(rows[1].text, /新增离线导出/u);
  });
});
