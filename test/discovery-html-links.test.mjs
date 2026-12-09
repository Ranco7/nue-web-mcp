import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, getTools } from '../lib/tools.mjs';

const def = getTools('full').find(tool => tool.name === 'nue_mcp_map_site');

async function localMap(t, url, source, limit) {
  const origin = new URL(url).origin;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async href => {
    requests.push(href);
    const [body, type] = href === url ? [source, 'text/html'] :
      href === origin + '/sitemap.xml' ? ['<urlset/>', 'application/xml'] : ['Local discovery fixture.', 'text/plain'];
    return new Response(body, { headers: { 'content-type': type } });
  });
  const result = await callTool(def, { engine: 'local', url, limit });
  assert.equal(result.isError, undefined, result.content[0].text);
  return { ...result.structuredContent, requests };
}

// Multiline end tags and labels from archived MDN Array pages. A later ordinary
// end tag used to make the first anchor absorb all its neighbours.
test('site mapping preserves distinct navigation targets and labels with multiline end tags', async t => {
  const origin = 'https://developer.mozilla.org';
  const url = origin + '/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/toSorted';
  const links = [
    ['/en-US/docs/Web/API/Geolocation_API', 'Geolocation API'],
    ['/en-US/docs/Web/API/History_API/Working_with_the_History_API', 'Working with the History API'],
    ['/zh-CN/docs/Web/JavaScript/Reference/Operators', 'Expressions & operators'],
  ];
  const body = '<a\n href="' + links[0][0] + '">Geolocation API</a\n      >' +
    '<a\n href="' + links[1][0] + '">Working with the History API</a\n      >' +
    '<a\n href="' + links[2][0] + '">Expressions &amp; operators</a\n      >' +
    '<a href="https://www.w3.org/TR/">W3C</a>';
  const r = await localMap(t, url, body, 3);
  assert.deepEqual(r.links, links.map(([path, title]) => ({ url: origin + path, title, firstSource: 'input-page' })));
  assert.deepEqual(r.requests, [url, origin + '/robots.txt', origin + '/sitemap.xml']);
});

// V2EX's client template and Python collections' empty self-link both used
// to create plausible-looking paths that the publisher didn't link to.
test('site mapping excludes inert markup and does not invent links for empty hrefs', async t => {
  const origin = 'https://www.v2ex.com';
  const url = origin + '/t/1174064';
  const body = '<script>const row = `<a href="${link}" class="pro-unit-go">›</a>' +
    '<a href="/member/${encodeURIComponent(memberUsername)}">${escapeHtml(memberUsername)}</a>`;</script>' +
    '<a href=""><code>collections</code> — Container datatypes</a>' +
    '<!-- <a href="/comment">Example</a> -->' +
    '<template><template></template><a href="/preview">Preview</a></template>' +
    '<a href="/about">About</a>';
  const r = await localMap(t, url, body, 1);
  assert.deepEqual(r.links, [{ url: origin + '/about', title: 'About', firstSource: 'input-page' }]);
  assert.equal(r.discovered, 1);
  assert.deepEqual(r.requests, [url, origin + '/robots.txt', origin + '/sitemap.xml']);
});

test('a capped site map keeps a complete opening href without inventing a truncated label', async t => {
  const origin = 'https://www.nasa.gov', url = origin + '/missions/';
  const path = '/technology/space-comms/nasa-volunteers-tracked-artemis-ii-could-help-future-missions/';
  const html = '<a href="' + path + '"><span>Article</span><svg height="16" wid';
  const r = await localMap(t, url, html, 1);
  assert.deepEqual(r.links, [{ url: origin + path, firstSource: 'input-page' }]);
  assert.deepEqual(r.requests, [url, origin + '/robots.txt', origin + '/sitemap.xml']);
});
