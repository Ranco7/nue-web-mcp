import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText } from '../lib/html-extraction.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const pageUrl = 'https://math.example.org/formulas';

async function call(name, args) {
  const def = full.find(tool => tool.name === `nue_mcp_${name}`);
  const r = await callTool(def, def.input.parse(args), { fetch: { publicOnly: true } });
  assert.equal(r.isError, undefined, r.content?.[0]?.text);
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
  return r.structuredContent;
}

test('linearizes valid Presentation MathML fractions, roots, scripts, limits, and grouping without losing operators', () => {
  const html = `<!DOCTYPE html><html><head><title>Math</title></head><body><main>
    <p>Prob: <math display="block"><mrow><mi>P</mi><mo>(</mo><mi>A</mi><mo>)</mo><mo>=</mo><mfrac><mn>17</mn><mn>64</mn></mfrac></mrow></math></p>
    <p>Derivative: <math alttext="IGNORE_ALTTEXT"><mrow><msup><mi>f</mi><mo>′</mo></msup><mo>&#x2061;</mo><mrow><mo>(</mo><mi>x</mi><mo>)</mo></mrow><mo>=</mo><mfrac><mrow><mo href="./1.4#E4">d</mo><mi>f</mi></mrow><mrow><mo href="./1.4#E4">d</mo><mi>x</mi></mrow></mfrac><mo>=</mo><mrow><munder><mo>lim</mo><mrow><mi>h</mi><mo>→</mo><mn>0</mn></mrow></munder><mfrac><mrow><mi>f</mi><mo>&#x2061;</mo><mrow><mo>(</mo><mi>x</mi><mo>+</mo><mi>h</mi><mo>)</mo></mrow><mo>−</mo><mi>f</mi><mo>&#x2061;</mo><mrow><mo>(</mo><mi>x</mi><mo>)</mo></mrow></mrow><mi>h</mi></mfrac></mrow><mo>.</mo></mrow></math></p>
    <p>Quadratic: <math data-mw='{"body":{"extsrc":"IGNORE_DATAMW"}}'><mrow><mi>x</mi><mo>=</mo><mfrac><mrow><mo>−</mo><mi>b</mi><mo>±</mo><msqrt><mrow><msup><mi>b</mi><mn>2</mn></msup><mo>−</mo><mn>4</mn><mi>a</mi><mi>c</mi></mrow></msqrt></mrow><mrow><mn>2</mn><mi>a</mi></mrow></mfrac></mrow></math></p>
    <p>Root &amp; atop &amp; scripts: <math><mroot><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow><mn>3</mn></mroot></math>, <math><mfrac linethickness="0"><mn>5</mn><mn>2</mn></mfrac></math>, <math><msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup></math>, <math><mrow><munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mi>n</mi></munderover><msub><mi>a</mi><mi>i</mi></msub></mrow></math>, <math><mrow><munder><mo>lim inf</mo><mrow><mi>n</mi><mo>→</mo><mi>∞</mi></mrow></munder><msub><mi>a</mi><mi>n</mi></msub></mrow></math>, <math><mrow><mn>2</mn><mfrac><mn>1</mn><mn>3</mn></mfrac></mrow></math>.</p>
    <p>Invisible operators: <math><mrow><mi>sin</mi><mo>&#x2061;</mo><mi>x</mi></mrow></math>, <math><mrow><mi>ph</mi><mo>&#x2061;</mo><mfrac><msub><mi>z</mi><mn>1</mn></msub><msub><mi>z</mi><mn>2</mn></msub></mfrac></mrow></math>, <math><mrow><mn>2</mn><mrow><mo>&#x2062;</mo><mn>3</mn></mrow></mrow></math>, <math><mrow><mi>a</mi><mo>&#x2062;</mo><mi>b</mi></mrow></math>, <math><mrow><mn>2</mn><mo>&#x2062;</mo><mspace width="0.5em"/><mfrac><mn>3</mn><mn>4</mn></mfrac></mrow></math>, <math><msub><mi>M</mi><mrow><mi>a</mi><mrow><mo>&#x2063;</mo><mi>b</mi></mrow></mrow></msub></math>, <math><mrow><mn>2</mn><mrow><mo>&#x2064;</mo><mfrac><mn>3</mn><mn>4</mn></mfrac></mrow></mrow></math>.</p>
    <p>Phantom &amp; mspace: <math><mrow><mi>a</mi><msup><mi>x</mi><mrow><mn>2</mn><mpadded width="0"><mphantom><mo>|</mo></mphantom></mpadded></mrow></msup><mspace width="2em"/><mi>b</mi><mspace width="-0.167em"/><mi>c</mi><mspace width="thinmathspace"/><mi>d</mi></mrow></math></p>
    <p>Closing delimiter &amp; boundaries: <math><mrow><mo>(</mo><mi>x</mi><mo>+</mo><mi>k</mi><msup><mo>)</mo><mn>2</mn></msup><mo>=</mo><mi>a</mi><msqrt><mi>s</mi></msqrt></mrow></math>, <math><mfrac><mn>1</mn><mn>2</mn></mfrac></math><math><mfrac><mn>3</mn><mn>4</mn></mfrac></math>, Let<math><mi>\u{1D465}</mi></math>be real, a<math><msup><mi>x</mi><mn>2</mn></msup></math>b, See<a href="/x"><math><mfrac><mn>1</mn><mn>2</mn></mfrac></math></a>now</p>
    <p>Operators &amp; strict #127 entities: <math><mrow><msub><mi>x</mi><mn>1</mn></msub><mo>&lt;</mo><msub><mi>x</mi><mn>2</mn></msub></mrow></math> prose between <math><mrow><mi>y</mi><mo>></mo><mn>0</mn></mrow></math> and <math><mtext>&amp;lt;lit a=1&copy_right &a&shy;uml;</mtext></math>.</p>
  </main></body></html>`;

  const { text } = htmlToText(html, pageUrl);
  assert.ok(text.includes('Prob: P(A)=17/64') && !text.includes('1764'));
  assert.ok(text.includes('Derivative: f^{′}(x)=(df)/(dx)=lim_{h→0} (f(x+h)−f(x))/h.'));
  assert.ok(!text.includes('IGNORE_ALTTEXT') && !text.includes('\u2061'));
  assert.ok(text.includes('Quadratic: x=(−b±sqrt(b^{2}−4ac))/(2a)'));
  assert.ok(!text.includes('IGNORE_DATAMW'));
  assert.ok(text.includes('root(3, x+1), 5 atop 2, x_{i}^{2}, ∑_{i=1}^{n} a_{i}, lim inf_{n→∞} a_{n}, 2 1/3.'));
  assert.ok(text.includes('Invisible operators: sin x, ph (z_{1})/(z_{2}), 2×3, a b, 2×3/4, M_{a,b}, 2+3/4.'));
  assert.ok(text.includes('Phantom & mspace: ax^{2} bc d'));
  assert.ok(text.includes('Closing delimiter & boundaries: (x+k)^{2}=a sqrt(s), 1/2 3/4, Let \u{1D465} be real, a x^{2} b, See[1/2](https://math.example.org/x)now'));
  assert.ok(text.includes('Operators & strict #127 entities: x_{1}<x_{2} prose between y>0 and &lt;lit a=1&copy_right &auml;.'));
});

test('prevents duplicate representations (semantics/annotation, KaTeX, MathJax) and preserves #129 sup/sub, code, raw, tables, anchors, and #128 cache', async t => {
  const html = `<!DOCTYPE html><html><head><title>Integration</title></head><body><main>
    <h2 id="sec-eq">Section <math><mfrac><mn>1</mn><mn>2</mn></mfrac></math></h2>
    <p>KaTeX: <span class="katex"><span class="katex-mathml"><math><semantics><mfrac><mi>a</mi><mi>b</mi></mfrac><annotation encoding="application/x-tex">\\frac{a}{b}</annotation><annotation-xml encoding="MathML-Content"><apply><divide/><ci>a</ci><ci>b</ci></apply></annotation-xml></semantics></math></span><span class="katex-html" aria-hidden="true">ab</span></span></p>
    <p>MathJax: <mjx-container><mjx-math aria-hidden="true">xy</mjx-math><mjx-assistive-mml><math><msup><mi>x</mi><mi>y</mi></msup></math></mjx-assistive-mml></mjx-container></p>
    <p>Coexist with #129 &amp; escaped code: 10<sup>24</sup>kg, H<sub>2</sub>O, <code>&lt;mfrac&gt;&lt;mn&gt;1&lt;/mn&gt;&lt;mn&gt;2&lt;/mn&gt;&lt;/mfrac&gt;</code>, <span title="The &lt;math&gt; element">attr</span>.</p>
    <pre><code>&lt;math&gt;&lt;mfrac&gt;&lt;mn&gt;1&lt;/mn&gt;&lt;mn&gt;2&lt;/mn&gt;&lt;/mfrac&gt;&lt;/math&gt;</code></pre>
    <table><thead><tr><th id="col">Ratio <math><mfrac><mi>p</mi><mi>q</mi></mfrac></math></th></tr></thead><tbody><tr><th id="row">Row A</th><td headers="row col">3</td></tr></tbody></table>
    <p>${'Trailing padding paragraph for savedText continuation coordinates. '.repeat(30)}</p>
  </main></body></html>`;

  t.mock.method(globalThis, 'fetch', async () => new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  }));

  const fullFetch = await call('fetch', { url: pageUrl, reader: 'direct', maxChars: 20000, maxUtf8Bytes: 30000 });
  assert.ok(fullFetch.text.includes(`## Section 1/2[](${pageUrl}#sec-eq)`));
  assert.ok(fullFetch.text.includes('KaTeX: a/b') && !fullFetch.text.includes('\\frac{a}{b}') && !fullFetch.text.includes('KaTeX: a/bab'));
  assert.ok(fullFetch.text.includes('MathJax: x^{y}') && !fullFetch.text.includes('MathJax: xy'));
  assert.ok(fullFetch.text.includes('10^{24}kg, H_{2}O, <mfrac><mn>1</mn><mn>2</mn></mfrac>, attr.'));
  assert.ok(fullFetch.text.includes('<math><mfrac><mn>1</mn><mn>2</mn></mfrac></math>'));
  assert.ok(fullFetch.text.includes('Row A / Ratio p/q: 3'));

  // #128 savedText paging matches canonical full text verbatim.
  const clipped = await call('fetch', { url: pageUrl, reader: 'direct', maxChars: 1000, maxUtf8Bytes: 12000 });
  assert.ok(clipped.metadata.savedText);
  const next = await call('read_output', { ...clipped.metadata.savedText.arguments, maxOutputChars: 1000 });
  assert.equal(next.text, fullFetch.text.slice(1000, 1000 + next.text.length));

  // Raw output keeps original MathML intact.
  const raw = await call('fetch', { url: pageUrl, reader: 'direct', format: 'raw', maxChars: 5000, maxUtf8Bytes: 12000 });
  assert.ok(raw.text.includes('<mfrac><mi>a</mi><mi>b</mi></mfrac>'));

  // Anchored Read Pages resolves heading containing MathML and matches exact UTF-16 coordinates.
  const rp = await call('read_pages', { urls: [`${pageUrl}#sec-eq`], query: '"KaTeX: a/b"', reader: 'direct', maxUtf8Bytes: 8000 });
  assert.equal(rp.results[0].passageScope.kind, 'fragment');
  assert.equal(rp.results[0].passages.length, 1);
  const p = rp.results[0].passages[0];
  assert.equal(fullFetch.text.slice(p.start, p.end), p.text);
});

test('fails closed on unknown, complex, hidden, malformed, nested, deep, or sentinel MathML without leaking annotations', () => {
  const deepRows = '<mrow>'.repeat(200) + '<mn>1</mn>' + '</mrow>'.repeat(200);
  const html = `<!DOCTYPE html><html><body><main>
    <p>Complex mtable with annotation: <math><semantics><mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>2</mn></mtd></mtr></mtable><annotation encoding="application/x-tex">DUPLICATE_TEX</annotation></semantics></math></p>
    <p>Nested math in annotation-xml &amp; literal close: <math><semantics><mfrac><mi>a</mi><mi>b</mi></mfrac><annotation-xml encoding="MathML-Presentation"><math><mi>z</mi></math><mtext>XML_LEAK</mtext></annotation-xml></semantics></math> / <math><semantics><mfrac><mi>c</mi><mi>d</mi></mfrac><annotation encoding="application/x-tex">x </math> <math> TEX_LEAK</annotation></semantics></math> / <math><semantics><mtable><mtr><mtd><mn>9</mn></mtd></mtr></mtable><ANNOTATION-XML><math><mi>z</mi></math>UPPER_LEAK</ANNOTATION-XML></semantics></math> / <math><semantics><mtable><mtr><mtd><mn>7</mn></mtd></mtr></mtable><annotation><annotation>X</annotation>NEST_LEAK</annotation></semantics></math></p>
    <p>Malformed annotation quote &amp; leading annot: <math><semantics><mtable></mtable><annotation-xml encoding="x-tex>QUOTE_LEAK</annotation-xml></semantics></math> <math><mfrac><mn>1</mn><mn>2</mn></mfrac></math> <span id="ok">tail</span> / <math><semantics><!-- c --><annotation>LEAD</annotation><mfrac><mn>3</mn><mn>4</mn></mfrac></semantics></math></p>
    <p>Wrong arity mfrac: <math><mfrac><mn>1</mn><mn>2</mn><mn>3</mn></mfrac></math> and <math><mfrac><mn>1</mn></mfrac></math></p>
    <p>Empty phantom/blank/bidi operand: <math><mfrac><mphantom><mn>1</mn></mphantom><mn>2</mn></mfrac></math>|<math><mfrac><mtext>   </mtext><mn>2</mn></mfrac></math>|<math><msup><mi>x</mi><mtext>&#x202E;</mtext></msup></math></p>
    <p>Unclosed token: <math><mfrac><mn>1</mn><mn>2</mfrac></math></p>
    <p>Unknown tag: <math><unknown><mn>1</mn></unknown><mfrac><mn>1</mn><mn>2</mn></mfrac></math></p>
    <p>Nested math: <math><math><mfrac><mn>1</mn><mn>2</mn></mfrac></math></math></p>
    <p>Hidden/obstructed: <math hidden><mfrac><mn>1</mn><mn>2</mn></mfrac></math>|<math inert><mfrac><mn>1</mn><mn>2</mn></mfrac></math>|<math style="display:/**/none"><mfrac><mn>1</mn><mn>2</mn></mfrac></math>|<math><mfrac><mn>1</mn><mn style="display:/**/none">2</mn></mfrac></math></p>
    <p>Non-limit accents &amp; over/under: <math><mover accent="true"><mi>z</mi><mo title="complex conjugate">¯</mo></mover></math> / <math><mrow><mi>ph</mi><mo>&#x2061;</mo><mover accent="true"><mi>z</mi><mo>¯</mo></mover></mrow></math> / <math><mover><mi>x</mi><mo>^</mo></mover></math> / <math><mover><mo>lim</mo><mo>¯</mo></mover></math> / <math><munder><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mo>⏟</mo></munder></math></p>
    <p>Unpaired brace in script: <math><msup><mi>x</mi><mi>a}b</mi></msup></math></p>
    <p>Deep mrow: <math>${deepRows}</math></p>
    <p>Live math inside code: <code><math><mfrac><mn>1</mn><mn>2</mn></mfrac></math></code></p>
    <p>Unclosed math: <math><mfrac><mn>1</mn><mn>2</mn></mfrac> tail</p>
  </main></body></html>`;

  const { text } = htmlToText(html, pageUrl);
  assert.ok(!text.includes('DUPLICATE_TEX'), 'bailed-out semantics must still strip annotation');
  assert.ok(text.includes('Nested math in annotation-xml & literal close: a/b / c/d / 9 / 7'));
  assert.ok(!text.includes('XML_LEAK') && !text.includes('TEX_LEAK') && !text.includes('UPPER_LEAK') && !text.includes('NEST_LEAK') && !text.includes('QUOTE_LEAK') && !text.includes('LEAD'));
  assert.ok(text.includes('Malformed annotation quote & leading annot: 1/2 tail / 34'));
  assert.ok(text.includes('Wrong arity mfrac: 123 and 1'));
  assert.ok(!/Empty phantom\/blank\/bidi operand:[^\n]*(?:\/2|\^\{\})/u.test(text));
  assert.ok(text.includes('Unclosed token: 12') && !text.includes('Unclosed token: 1/2'));
  assert.ok(!/Unknown tag:[^\n]*1\/2/u.test(text));
  assert.ok(!/Nested math:[^\n]*1\/2/u.test(text));
  assert.ok(!/Hidden\/obstructed:[^\n]*1\/2/u.test(text));
  assert.ok(!/Non-limit accents & over\/under:[^\n]*(?:\^\{|_\{)/u.test(text));
  assert.ok(text.includes('Non-limit accents & over/under: z¯ / ph\u2061z¯ / x^ / lim¯ / a+b⏟'));
  assert.ok(!text.includes('x^{a}b}'));
  assert.ok(text.includes('Deep mrow: 1'));
  assert.ok(text.includes('Live math inside code: 12'));
  assert.ok(text.includes('Unclosed math: 12 tail'));

  // Adversarial unclosed-quote / repeated-annotation inputs stay strictly linear.
  const t0 = performance.now();
  htmlToText(`<main>${'<math a="'.repeat(4000)}</main>`, pageUrl);
  htmlToText(`<main><math>${'<annotation>'.repeat(4000)}</main>`, pageUrl);
  htmlToText(`<main><math><annotation-xml>${'<a x="1" y=">'.repeat(2000)}</annotation-xml></math>${'z'.repeat(200000)}</main>`, pageUrl);
  assert.ok(performance.now() - t0 < 500, 'scanner must stay linear on adversarial unclosed tags');
});
