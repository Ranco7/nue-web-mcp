import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText } from '../lib/html-extraction.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const pageUrl = 'https://science.example.org/factsheet/';

async function call(name, args) {
  const def = full.find(tool => tool.name === `nue_mcp_${name}`);
  const r = await callTool(def, def.input.parse(args), { fetch: { publicOnly: true } });
  assert.equal(r.isError, undefined, r.content?.[0]?.text);
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
  return r.structuredContent;
}

function mockHtml(t, body, url = pageUrl) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async input => {
    calls.push(String(input));
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' },
    });
  });
  return calls;
}

test('preserves scientific, unit, math, chemistry, nested, and Unicode sup/sub semantics without crushing magnitude', () => {
  const html = `<!DOCTYPE html><html><head><title>Metrics</title></head><body><main>
    <p>Mass (10<sup>24</sup>kg), Distance (10<sup>6</sup> km), Density (kg/m<sup>3</sup>), Gravity (m/s<sup>2</sup>).</p>
    <p>Prefixes: 10<sup>30</sup> to 10<sup>&minus;30</sup> and 10<sup>-6</sup> m, 10<sup><span>24</span></sup>.</p>
    <p>Chemistry: H<sub>2</sub>O, CO<sub>2</sub>, C<sub>8</sub>H<sub>10</sub>N<sub>4</sub>O<sub>2</sub>, SO<sub>4</sub><sup>2&minus;</sup>, <sub>92</sub><sup>238</sup>U.</p>
    <p>Math &amp; nesting: x<sup>2</sup>, 2<sup>2<sup>n</sup></sup>, x<sup>a<sub>1</sub></sup>, f<sup>-1</sup>(x), a<sub>i,j</sub>, 4<sup>th</sup>, M<sup>lle</sup>.</p>
    <p>Case &amp; whitespace: 10<SUP class="exp">\n  24\n</SUP>kg and H<Sub> 2 </Sub>O.</p>
    <p>Code vs HTML: <code>O(n<sup>2</sup>)</code> vs <code>10&lt;sup&gt;24&lt;/sup&gt;</code> and <code>H&lt;sub&gt;2&lt;/sub&gt;O</code>.</p>
    <pre>Mass (10<sup>24</sup> kg)    5.9722\nJ<sub>2</sub> (x 10<sup>-6</sup>)  1082.63\nLiteral: &lt;sup&gt;24&lt;/sup&gt; &amp; &lt;sub&gt;2&lt;/sub&gt;</pre>
  </main></body></html>`;

  const { text } = htmlToText(html, pageUrl);
  assert.ok(text.includes('Mass (10^{24}kg), Distance (10^{6} km), Density (kg/m^{3}), Gravity (m/s^{2}).'));
  assert.ok(!text.includes('1024kg') && !text.includes('106 km'));
  assert.ok(text.includes('Prefixes: 10^{30} to 10^{−30} and 10^{-6} m, 10^{24}.'));
  assert.ok(text.includes('Chemistry: H_{2}O, CO_{2}, C_{8}H_{10}N_{4}O_{2}, SO_{4}^{2−}, _{92}^{238}U.'));
  assert.ok(text.includes('Math & nesting: x^{2}, 2^{2^{n}}, x^{a_{1}}, f^{-1}(x), a_{i,j}, 4^{th}, M^{lle}.'));
  assert.ok(text.includes('Case & whitespace: 10^{24}kg and H_{2}O.'));
  assert.ok(text.includes('Code vs HTML: O(n^{2}) vs 10<sup>24</sup> and H<sub>2</sub>O.'));
  assert.ok(text.includes('Mass (10^{24} kg)    5.9722'));
  assert.ok(text.includes('J_{2} (x 10^{-6})  1082.63'));
  assert.ok(text.includes('Literal: <sup>24</sup> & <sub>2</sub>'));
});

test('keeps footnotes, links, headings, table header annotations, entities, and anchors consistent', async t => {
  const html = `<!DOCTYPE html><html><head><title>Planetary Data</title></head><body><main>
    <h2 id="mass-sec">Mass (10<sup>24</sup>kg)</h2>
    <p>Earth mass is 5.97<sup><a href="#fn1">[1]</a></sup> with footnote<sup><a href="#fn2">2</a></sup> and <a href="#mass-sec">10<sup>24</sup>kg</a>. Also &amp;auml; stays literal.</p>
    <p>Standalone anchor inside sup stays intact: <sup><a name="ref-a"></a>note</sup></p>
    <table>
      <thead><tr><th id="body">Body</th><th id="mass">Mass (10<sup>24</sup>kg)</th></tr></thead>
      <tbody><tr><th id="earth">Earth</th><td headers="earth mass">5.97</td></tr></tbody>
    </table>
    <p id="fn1">Footnote 1: Measured in 10<sup>24</sup>kg units. ${'Reference background prose. '.repeat(60)}</p>
  </main></body></html>`;

  mockHtml(t, html);
  const fetched = await call('fetch', { url: pageUrl, reader: 'direct', maxChars: 1000, maxUtf8Bytes: 12000 });
  assert.ok(fetched.text.includes(`## Mass (10^{24}kg)[](${pageUrl}#mass-sec)`));
  assert.ok(fetched.text.includes(`5.97^{[[1]](${pageUrl}#fn1)}`));
  assert.ok(fetched.text.includes(`footnote^{[2](${pageUrl}#fn2)}`));
  assert.ok(fetched.text.includes(`[10^{24}kg](${pageUrl}#mass-sec)`));
  assert.ok(fetched.text.includes('Also &auml; stays literal.'));
  assert.ok(fetched.text.includes(`\n[](${pageUrl}#ref-a)\n`), 'empty named anchor inside sup must stay standalone');
  assert.ok(fetched.text.includes('Earth / Mass (10^{24}kg): 5.97'), 'table header annotations must match cell sup formatting');

  // Saved full-text paging (#128) coordinates match canonical text verbatim.
  assert.ok(fetched.metadata.savedText);
  const fullFetched = await call('fetch', { url: pageUrl, reader: 'direct', maxChars: 50000, maxUtf8Bytes: 60000 });
  const paged = await call('read_output', { ...fetched.metadata.savedText.arguments, maxOutputChars: 1000 });
  assert.equal(paged.text, fullFetched.text.slice(1000, 1000 + paged.text.length));

  // Raw format remains untouched HTML.
  const raw = await call('fetch', { url: pageUrl, reader: 'direct', format: 'raw', maxChars: 5000, maxUtf8Bytes: 12000 });
  assert.ok(raw.text.includes('10<sup>24</sup>kg') && !raw.text.includes('10^{24}kg'));

  // Direct Inspect Page preserves exact superscript semantics.
  const inspected = await call('inspect_page', { url: pageUrl, engine: 'local', maxChars: 5000, maxUtf8Bytes: 12000 });
  assert.ok(inspected.text.includes('Mass (10^{24}kg)'));
  assert.ok(inspected.text.includes('Earth / Mass (10^{24}kg): 5.97'));

  // Read Pages resolves heading anchor with sup and matches exact quotes & offsets.
  const rp = await call('read_pages', {
    urls: [`${pageUrl}#mass-sec`],
    query: '"10^{24}kg"',
    reader: 'direct',
    maxUtf8Bytes: 8000,
  });
  const [row] = rp.results;
  assert.equal(row.passageScope.kind, 'fragment');
  assert.ok(row.passages.length >= 1);
  for (const p of row.passages) assert.equal(fullFetched.text.slice(p.start, p.end), p.text);
});

test('malformed, empty, hidden, block-crossing, misnested, oversized, and non-sup/sub tags never emit broken braces', () => {
  const longText = 'disclaimer '.repeat(12).trim();
  const html = `<!DOCTYPE html><html><body><main>
    <p>Empty: A<sup></sup>B<sub> </sub>C<sup>&nbsp;</sup>D<sup><span style="display:none">x</span></sup>E<sup/>F</p>
    <p>Hidden: 10<sup hidden>24</sup>kg 10<sup aria-hidden="true">6</sup>km 10<sup style="display:none">3</sup>m</p>
    <p>Unclosed: 10<sup>24 kg</p>
    <p>Block: 10<sup>24<br>kg</sup> and 10<sup><div>24</div></sup></p>
    <p>Misnested scripts: 10<sup>a<sub>b</sup></sub></p>
    <p>Misnested link: <a href="#x">10<sup>24</a></sup> and <sup><a href="#y">24</sup></a></p>
    <p>Too deep: 1<sup>2<sup>3<sup>4<sup>5<sup>6</sup></sup></sup></sup></sup></p>
    <p>Oversized: note<sup>${longText}</sup></p>
    <p>Attr &amp; similar tags: <span title="10<sup>24</sup>">ok</span> <support>keep</support> <summary>sum</summary> <sup data-x="a > b">2</sup></p>
    <pre>Multiline pre sup: 10<sup>24\nnext</sup></pre>
    <textarea>10<sup>24</sup></textarea>
  </main></body></html>`;

  const { text } = htmlToText(html, pageUrl);
  assert.ok(text.includes('Empty: AB C D EF'), `got: ${text}`);
  assert.ok(!text.includes('^{}') && !text.includes('_{}'));
  assert.ok(text.includes('Hidden: 10 kg 10 km 10 m'));
  assert.ok(text.includes('Unclosed: 1024 kg'));
  assert.ok(!/Unclosed:[^\n]*\^\{/u.test(text));
  assert.ok(!/Block:[^\n]*\^\{/u.test(text));
  assert.ok(!/Misnested scripts:[^\n]*\^\{/u.test(text));
  assert.ok(!/Misnested link:[^\n]*\^\{/u.test(text));
  assert.ok(!/Too deep:[^\n]*\^\{/u.test(text));
  assert.ok(!/Oversized:[^\n]*\^\{/u.test(text));
  assert.ok(!/Attr & similar tags:[^\n]*10\^\{24\}/u.test(text));
  assert.ok(text.includes('keep sum ^{2}'));
  assert.ok(!/Multiline pre sup:[^\n]*\^\{/u.test(text));
  assert.ok(text.includes('\n1024') && !text.includes('10^{24}'));
  // Ensure every emitted ^{ or _{ is balanced on the same line.
  for (const line of text.split('\n')) {
    let depth = 0;
    for (let i = 0; i < line.length; i++) {
      if ((line[i] === '^' || line[i] === '_') && line[i + 1] === '{') { depth++; i++; }
      else if (line[i] === '}' && depth > 0) depth--;
    }
    assert.equal(depth, 0, `unbalanced braces on line: ${line}`);
  }
});

test('rejects unpaired raw/entity braces and entity newlines in final visible content while preserving sibling spans', () => {
  const html = `<!DOCTYPE html><html><body><main>
    <p>Unpaired close: x<sup>a}b</sup> and 10<sup>24</sup>kg</p>
    <p>Unpaired open: x<sup>{a</sup> and H<sub>2</sub>O</p>
    <p>Entity brace: x<sup>&#125;</sup> x<sup>&#123;a</sup> x<sup>&rcub;</sup> x<sup>}a{</sup></p>
    <p>Entity newline: note<sup>A&#10;B</sup> note<sup>A&#13;B</sup> note<sup>&#10;A</sup> note<sup>A&NewLine;B</sup></p>
    <p>Link href unpaired brace: word<sup><a href="https://science.example.org/?q=a}b">1</a></sup></p>
    <p>Valid nested &amp; escaped literal entity: 2<sup>2<sup>n</sup></sup> and x<sup>&amp;#125;</sup></p>
    <pre>Pre bad: x<sup>a}b</sup> note<sup>A&#10;B</sup> and good 10<sup>24</sup> kg</pre>
  </main></body></html>`;

  const { text } = htmlToText(html, pageUrl);
  assert.ok(text.includes('Unpaired close: xa}b and 10^{24}kg'));
  assert.ok(text.includes('Unpaired open: x{a and H_{2}O'));
  assert.ok(text.includes('Entity brace: x} x{a x} x}a{'));
  assert.ok(!text.includes('x^{a}b}') && !text.includes('x^{{a}') && !text.includes('x^{}}'));
  assert.ok(text.includes('Entity newline: noteA\nB noteA\rB note\nA noteA\nB'));
  assert.ok(!/note\^\{/u.test(text));
  assert.ok(text.includes('Link href unpaired brace: word[1](https://science.example.org/?q=a}b)'));
  assert.ok(text.includes('Valid nested & escaped literal entity: 2^{2^{n}} and x^{&#125;}'));
  assert.ok(text.includes('Pre bad: xa}b noteA\nB and good 10^{24} kg'));
});

test('handles 840KB unclosed sup and deep overflow linearly without RangeError', () => {
  const huge = `<main><p><sup>${'<span>x</span>'.repeat(60000)}<br>rest 10<sup>24</sup>kg</p></main>`;
  const res = htmlToText(huge, pageUrl);
  assert.equal(res.text.startsWith('x'.repeat(100)), true);
  assert.ok(res.text.endsWith('\nrest 10^{24}kg'));
  assert.equal(res.text.length, 60000 + '\nrest 10^{24}kg'.length);

  const deep = `<main><p>${'<sup>'.repeat(5000)}z${'</sup>'.repeat(5000)} and 10<sup>6</sup> km</p></main>`;
  const deepRes = htmlToText(deep, pageUrl);
  assert.equal(deepRes.text, 'z and 10^{6} km');
});
