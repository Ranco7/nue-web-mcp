import assert from 'node:assert/strict';
import { test } from 'node:test';
import { performance } from 'node:perf_hooks';
import { htmlLinkTargets, htmlToText } from '../lib/html-extraction.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const invoke = (name, args) => {
  const def = full.find(tool => tool.name === `nue_mcp_${name}`);
  return callTool(def, def.input.parse(args), { fetch: { publicOnly: true } });
};

test('strips HTML5 quoted attributes containing > without leaking Parsoid data-mw JSON/HTML across Direct read_pages and fetch', async t => {
  const url = 'https://en.wikipedia.org/wiki/IPA_pulmonic_consonant_chart_with_audio';
  const hdrs = [
    ['Bilabial', 'BL'], ['Labiodental', 'LD'], ['Dental', 'D'],
    ['Alveolar', 'A'], ['Postalveolar', 'PA'], ['Retroflex', 'RF'],
    ['Palatal', 'P'], ['Velar', 'V'], ['Uvular', 'U'],
  ];
  const thCells = hdrs.map(([full, abbr], i) =>
    `<th scope="col"><a rel="mw:WikiLink" href="/wiki/${full}_consonant" title="${full} consonant">` +
    `<abbr title="${full}" about="#mwt${253 + i}" typeof="mw:ExpandedAttrs" ` +
    `data-mw='{"attribs":[[{"txt":"title"},{"html":"&lt;span typeof=\\"mw:Nowiki\\" id=\\"mwZ${i}\\">${full}&lt;/span>"}]]}'>${abbr}</abbr></a></th>`,
  ).join('\n');
  const html = `<!doctype html><html><head><title>IPA chart</title></head><body><main>
    <h2>Non-pulmonic consonants</h2>
    <p>Consonant table with Parsoid expanded attributes and vowel dots below. ${'Phonetic transcription context. '.repeat(12)}</p>
    <table><tr>${thCells}</tr><tr><td>Clicks</td><td>ʘ</td><td></td><td>ǀ</td><td></td><td>ǃ</td><td></td><td>ǂ</td><td></td><td></td></tr></table>
    <p>Vowel separator: <span class="skin-invert-image" typeof="mw:File mw:ExpandedAttrs" data-mw='{"attribs":[["alt",{"html":"alt=&lt;span typeof=\\"mw:Entity\\" id=\\"mwbQ\\">•&lt;/span>","txt":"•"}]]}'><span>•</span></span> [y]</p>
  </main></body></html>`;

  t.mock.method(globalThis, 'fetch', async () => new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  }));

  const rp = await invoke('read_pages', { urls: [url], query: 'Non-pulmonic', reader: 'direct', maxUtf8Bytes: 6000 });
  assert.equal(rp.isError, undefined);
  const row = rp.structuredContent.results[0];
  assert.equal(row.attempts[0].ok, true);
  const joined = row.passages.map(p => p.text).join('\n');
  assert.doesNotMatch(joined, /<\/span>|data-mw|attribs|\}\]\}'/u);
  for (const [fullName, abbr] of hdrs) {
    assert.ok(joined.includes(`[${abbr}](https://en.wikipedia.org/wiki/${fullName}_consonant)`), `missing clean link for ${abbr}`);
  }

  const fetched = await invoke('fetch', { url, reader: 'direct', maxChars: 12000, maxUtf8Bytes: 16000 });
  assert.equal(fetched.isError, undefined);
  assert.doesNotMatch(fetched.structuredContent.text, /<\/span>|data-mw|attribs|\}\]\}'/u);
  assert.ok(fetched.structuredContent.text.includes('Vowel separator: • [y]'));
});

test('handles quoted > in every HTML tag position, nested quotes, prose angles, and hostile unclosed quotes in linear time', () => {
  const base = 'https://example.org/doc/';

  // 1. Quoted > across <a> (before/after href), <li>, <h2>, <sup>, <pre>, <th> (annotateTableHeaders), <title>, <body>, <main>, <article>, <script>, and hidden <td>.
  const multiTag = `<!doctype html><html><head><title data-mw='{"x":"a > b"}'>Clean Title</title></head>
    <body data-mw='{"x":"body > leak"}'><main data-mw='{"x":"main > leak"}'><article data-mw='{"x":"art > leak"}'>
      <h2 id="sec" data-mw='{"x":"h2 > leak"}'>Heading</h2>
      <p>Lead prose to keep the article region selected cleanly across extraction checks. ${'Documentation sentence. '.repeat(18)}</p>
      <ul><li data-mw='{"x":"li > leak"}'><a data-mw='{"x":"a1 > leak"}' href="/before">Before</a> and <a href="/after" data-mw='{"x":"a2 > leak"}'>After</a></li></ul>
      <p>Power: 10<sup><span data-mw='{"x":"sup > leak"}'>24</span></sup> kg; nested quotes: <abbr title="Bob's > shop">BS</abbr> and <abbr title='a " b > c'>AC</abbr>.</p>
      <p>Prose angles: x &lt; 5 and don't say y &gt; 3; raw x < 5 and don't say y > 3.</p>
      <pre data-mw='{"x":"pre > leak"}'><code data-mw='{"x":"code > leak"}'>if (a &lt; b &amp;&amp; c &gt; d) return "ok";</code></pre>
      <table><tr><th id="h1"><abbr data-mw='{"attribs":[[{"html":"&lt;span>Bilabial&lt;/span>"}]]}'>BL</abbr></th></tr>
        <tr><td headers="h1">ʘ</td><td data-mw='{"x":"td > leak"}' hidden>HIDDEN_SECRET</td></tr></table>
      <script data-mw='{"x":"a > </script>"}'>EVIL_SCRIPT_LEAK(); <a href="/evil">Evil</a></script>
    </article></main></body></html>`;

  const extracted = htmlToText(multiTag, base);
  assert.equal(extracted.title, 'Clean Title');
  assert.doesNotMatch(extracted.text, /leak|EVIL_SCRIPT_LEAK|HIDDEN_SECRET|<\/span>/u);
  assert.ok(extracted.text.includes('## Heading'));
  assert.ok(extracted.text.includes('- [Before](https://example.org/before) and [After](https://example.org/after)'));
  assert.ok(extracted.text.includes('10^{24} kg'));
  assert.ok(extracted.text.includes('BS and AC.'));
  assert.ok(extracted.text.includes("x < 5 and don't say y > 3;"));
  assert.ok(extracted.text.includes('if (a < b && c > d) return "ok";'));
  assert.ok(extracted.text.includes('BL: ʘ'));
  const links = [...htmlLinkTargets(multiTag, base)];
  assert.deepEqual(links, ['https://example.org/before', 'https://example.org/after']);

  // 2. Single unclosed quote or unclosed trailing tag must NOT disable subsequent valid quoted-`>` tag stripping.
  const malformedThenValid = `<main><p><span title='oops>kept</span> <abbr title="Bilabial > label">BL</abbr></p></main>`;
  const recovered = htmlToText(malformedThenValid, base).text;
  assert.ok(recovered.includes('kept'));
  assert.ok(recovered.includes('BL'));
  assert.doesNotMatch(recovered, /Bilabial|label/u);

  const trailingEofNoGt = `<main><span a="> " x="<b data-mw='a>b'>hi"`;
  assert.doesNotMatch(htmlToText(trailingEofNoGt, base).text, /b'>/u);
  const trailingLaterUnclosedDouble = `<main><span a="> " b='<b data-mw="a>b">hi</b>' x="unclosed`;
  assert.doesNotMatch(htmlToText(trailingLaterUnclosedDouble, base).text, /b">/u);

  // 3. Unquoted href with '=' query parameters and valid >32 KiB quoted attributes embedding <a href=...>.
  const longAttrHtml = `<main><p><a href=/search?q=books&amp;sort=title>Books</a></p>` +
    `<div data-info="${'x'.repeat(36100)}<a href='/not-a-link'>fake</a>"></div>` +
    `<a href="/real">Real</a></main>`;
  const longText = htmlToText(longAttrHtml, base).text;
  assert.ok(longText.includes('[Books](https://example.org/search?q=books&sort=title)'));
  assert.ok(longText.includes('[Real](https://example.org/real)'));
  assert.doesNotMatch(longText, /not-a-link/u);
  assert.deepEqual(
    [...htmlLinkTargets(longAttrHtml, base)],
    ['https://example.org/search?q=books&sort=title', 'https://example.org/real'],
  );

  // 4. Strict O(n) linear performance on valueless attributes (~896 KB) and adversarial unclosed-quote inputs.
  const valueless896k = '<span data-empty>word</span>'.repeat(32000);
  const tVal = performance.now();
  htmlToText(valueless896k, base);
  assert.deepEqual([...htmlLinkTargets(valueless896k, base)], []);
  assert.ok(performance.now() - tVal < 100, 'valueless attributes must stay strictly linear');

  for (const hostile of [
    '<span a="'.repeat(50000),
    '<span a="'.repeat(50001) + '><p>ok</p>',
    '<span title="oops>text</span>'.repeat(20000),
    '<a x="1" y=">'.repeat(20000),
    '<span a="> " '.repeat(20000),
    '<span u=\'>' + '<span a="> " b=\'>'.repeat(20000),
    '<'.repeat(50000),
  ]) {
    const t0 = performance.now();
    htmlToText(hostile, base);
    [...htmlLinkTargets(hostile, base)];
    assert.ok(performance.now() - t0 < 250, `non-linear slowdown on hostile input (${hostile.slice(0, 24)})`);
  }
  const tComment = performance.now();
  assert.deepEqual([...htmlLinkTargets('<!--'.repeat(50000), base)], []);
  assert.ok(performance.now() - tComment < 100, 'htmlLinkTargets must stay linear on unclosed comments');
});
