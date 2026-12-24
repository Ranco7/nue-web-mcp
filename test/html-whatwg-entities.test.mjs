import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeEntities, htmlToText } from '../lib/html-extraction.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const tools = getTools('full');
const tool = name => tools.find(t => t.name === 'nue_mcp_' + name);
const call = (name, args) => callTool(tool(name), args, { fetch: { publicOnly: true } });
const ok = reply => { assert.equal(reply.isError, undefined, reply.content[0]?.text); return reply.structuredContent; };

test('WHATWG named entities in inline code, pre, and prose decode strictly once and match exact Read Pages queries', async t => {
  const googleUrl = 'https://developers.google.com/crawling/docs/robots-txt/robots-txt-spec';
  const googleHtml = `<!doctype html><html><head><title>Robots.txt Spec</title></head><body><main>
    <h1>How Google interprets the robots.txt specification</h1>
    <p>For example, <code>https://www.ex&auml;mple.com/robots.txt</code> applies to <code>https://www.ex&auml;mple.com/</code>.</p>
    <p>Literal escaped entity: <code>&amp;auml;</code> and preformatted:</p>
    <pre><code>https://www.ex&auml;mple.com/robots.txt\n&amp;auml;</code></pre>
  </main></body></html>`;

  const apacheDeUrl = 'https://httpd.apache.org/docs/2.4/de/mod/core.html';
  const apacheDeHtml = `<!doctype html><html><head><title>core - Apache HTTP Server</title></head><body><main>
    <table><tr><th>Beschreibung:</th><td>St&auml;ndig verf&uuml;gbare Kernfunktionen des Apache HTTP Servers</td></tr></table>
    <p>Gr&ouml;&szlig;e, &Uuml;bersicht, &Auml;nderung, &Ouml;ffnung, Fran&ccedil;ais, Espa&ntilde;ol.</p>
    <h2 id="erkl&auml;rung">Erkl&auml;rung <a href="#erkl&auml;rung">&para;</a></h2>
    <p>Abschnittstext f&uuml;r Erkl&auml;rung.</p>
  </main></body></html>`;

  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input);
    if (href.startsWith(googleUrl)) return new Response(googleHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    if (href.startsWith(apacheDeUrl)) return new Response(apacheDeHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    throw new Error('Unexpected fetch: ' + href);
  });

  // Google robots-txt-spec: exact quoted Read Pages hit + Fetch text & strict single-decode of &amp;auml;
  const gFetch = ok(await call('fetch', { url: googleUrl, reader: 'direct', maxChars: 3000, maxUtf8Bytes: 5000 }));
  assert.ok(gFetch.text.includes('https://www.exämple.com/robots.txt'));
  assert.ok(gFetch.text.includes('https://www.exämple.com/'));
  assert.ok(gFetch.text.includes('Literal escaped entity: &auml;'));
  assert.ok(gFetch.text.includes('```\nhttps://www.exämple.com/robots.txt\n&auml;\n```'));

  const gRP = ok(await call('read_pages', {
    urls: [googleUrl], query: '"https://www.exämple.com/robots.txt"', reader: 'direct', maxChars: 3000, maxUtf8Bytes: 5000,
  })).results[0];
  assert.equal(gRP.passages.length, 2);
  assert.equal(gFetch.text.slice(gRP.passages[0].start, gRP.passages[0].end), 'https://www.exämple.com/robots.txt');

  // Apache DE: umlauts/eszett/&para; decoded with zero leftover named entities.
  const aFetch = ok(await call('fetch', { url: apacheDeUrl, reader: 'direct', maxChars: 3000, maxUtf8Bytes: 5000 }));
  assert.ok(aFetch.text.includes('Ständig verfügbare Kernfunktionen des Apache HTTP Servers'));
  assert.ok(aFetch.text.includes('Größe, Übersicht, Änderung, Öffnung, Français, Español.'));
  assert.ok(aFetch.text.includes('## Erklärung [¶](' + apacheDeUrl + '#erkl%C3%A4rung)'));
  assert.equal(/&[a-z][a-z0-9]*;/i.test(aFetch.text), false);
});

test('href destinations, page URLs, and semicolon-less query parameters are never double-decoded or corrupted', async t => {
  const url = 'https://docs.example.org/search?q=&auml;&b=1';
  const html = `<!doctype html><html><head><title>URL &amp;auml; Test</title></head><body><main>
    <p><a href="https://example.org/?q=&amp;auml;&amp;amp;b=2&amp;copy;c=3&amp;lt;x&amp;gt;&amp;shy;d=4">Ex&auml;mple &amp;auml;</a></p>
    <table><tr><th id="col1">Link</th></tr><tr><td headers="col1"><a href="https://example.org/?t=&amp;auml;">T&uuml;r</a></td></tr></table>
    <p><a href="#&amp;auml;">Frag</a></p>
    <p><a href="https://example.org/?a=1&copy=2&reg=3&copy_id=4&para/x=5&not=6">Query</a></p>
    <p>Prose URL: https://example.org/?a=1&copy=2&reg=3&not=4 and bare &copy &auml &amp</p>
    <h2 id="sec">Section</h2>
  </main></body></html>`;

  const rendered = htmlToText(html, url);
  assert.equal(rendered.title, 'URL &auml; Test');
  assert.ok(rendered.text.includes('[Exämple &auml;](https://example.org/?q=&auml;&amp;b=2&copy;c=3&lt;x&gt;&shy;d=4)'));
  assert.ok(rendered.text.includes('Link: [Tür](https://example.org/?t=&auml;)'));
  assert.ok(rendered.text.includes('[Frag](https://docs.example.org/search?q=&auml;&b=1#&auml;)'));
  assert.ok(rendered.text.includes('[Query](https://example.org/?a=1&copy=2&reg=3&copy_id=4&para/x=5&not=6)'));
  assert.ok(rendered.text.includes('Prose URL: https://example.org/?a=1&copy=2&reg=3&not=4 and bare &copy &auml &amp'));
  assert.ok(rendered.text.includes('## Section[](https://docs.example.org/search?q=&auml;&b=1#sec)'));

  // Non-HTML formats (raw, text/plain, text/markdown, application/json) never run HTML entity decoding.
  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input);
    if (href.endsWith('.txt')) return new Response('https://www.ex&auml;mple.com/', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    if (href.endsWith('.md')) return new Response('`https://www.ex&auml;mple.com/`', { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
    if (href.endsWith('.json')) return new Response('{"url":"https://www.ex&auml;mple.com/"}', { headers: { 'content-type': 'application/json; charset=utf-8' } });
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  });

  const raw = ok(await call('fetch', { url, reader: 'direct', format: 'raw', maxChars: 2000 }));
  assert.ok(raw.text.includes('Ex&auml;mple'));
  for (const suffix of ['.txt', '.md', '.json']) {
    const res = ok(await call('fetch', { url: 'https://docs.example.org/file' + suffix, reader: 'direct', maxChars: 2000 }));
    assert.ok(res.text.includes('&auml;'), suffix);
  }
});

test('numeric hazards, NUL invariant, whitespace/shy entities, and #126 &para; permalink parity hold', async t => {
  // Never emits NUL or lone surrogates; follows WHATWG Windows-1252 and strict semicolon rules.
  const hazards = decodeEntities('&#0;&#x0;&#xD800;&#xDFFF;&#x110000;&#999999999999999999999999;');
  assert.equal(hazards, '\uFFFD'.repeat(6));
  assert.equal(hazards.includes('\0'), false);
  assert.equal(hazards.isWellFormed(), true);
  assert.equal(decodeEntities('&#128;&#146;&#153;&#159;'), '€’™Ÿ');
  assert.equal(decodeEntities('&#9786 &#65 &#x42'), '&#9786 &#65 &#x42');

  // Whitespace and soft-hyphen compatibility preserved; single-pass consumption never splices adjacent tokens into new entities.
  assert.equal(decodeEntities('soft&shy;hyphen'), 'softhyphen');
  assert.equal(decodeEntities('&amp;shy;'), '&shy;');
  assert.equal(decodeEntities('&#38;shy;&amp;&shy;'), '&shy;&');
  assert.equal(decodeEntities('&a&shy;uml;'), '&auml;');
  assert.equal(decodeEntities('&co&shy;py;'), '&copy;');
  assert.equal(decodeEntities('&#&shy;65;&#x&shy;41;&a&thinsp;uml;'), '&#65;&#x41;&a uml;');
  assert.equal(decodeEntities('literal\u00ad soft&shy;hyphen &#173; &amp; ok'), 'literal\u00ad softhyphen \u00ad & ok');
  assert.equal(decodeEntities('a\u2009b &amp; c&thinsp;d&ensp;e&emsp;f&nbsp;g&#8201;h'), 'a\u2009b & c d e f g\u2009h');
  assert.equal(decodeEntities('&amp;thinsp;&amp;ensp;&amp;emsp;'), '&thinsp;&ensp;&emsp;');
  assert.equal(decodeEntities('&Lt;&Gt;&NotEqualTilde;&PRIME;&NBSP;&constructor;'), '≪≫≂̸&PRIME;&NBSP;&constructor;');
  assert.equal(htmlToText('<main><p>&a&shy;uml; and &co&shy;py;</p><p><a href="https://example.org/?q=&a&shy;uml;">&a&shy;uml;</a></p><pre>&a&shy;uml; &co&shy;py;</pre></main>', 'https://docs.example.org/').text,
    '&auml; and &copy;\n[&auml;](https://example.org/?q=&auml;)\n\n```\n&auml; &copy;\n```');

  // #126 equals-anchor witness works identically when permalink uses &para; instead of literal ¶.
  const doc = 'https://docs.example.org/systemd.timer.html';
  const html = `<html><body><main>
    <dt id="OnCalendar="><code>OnCalendar=</code><a href="#OnCalendar=">&para;</a></dt>
    <dd><p>Only one activation after sleep.</p></dd>
    <dt id="Persistent="><code>Persistent=</code><a href="#Persistent=">&para;</a></dt>
    <dd><p>Stores trigger timestamp on disk.</p></dd>
  </main></body></html>`;
  t.mock.method(globalThis, 'fetch', async () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  const row = ok(await call('read_pages', {
    urls: [doc + '#Persistent='], query: '"Only one activation after sleep."', reader: 'direct',
  })).results[0];
  assert.equal(row.url, doc);
  assert.equal(row.requestedUrl, doc + '#Persistent=');
  assert.equal(row.fragmentStatus, 'not_scoped');
});
