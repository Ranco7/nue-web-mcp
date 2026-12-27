import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchDirect, isDataXmlMediaType } from '../lib/reader-registry.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const fetchDef = full.find(tool => tool.name === 'nue_mcp_fetch');
const readOutDef = full.find(tool => tool.name === 'nue_mcp_read_output');
const readPagesDef = full.find(tool => tool.name === 'nue_mcp_read_pages');
const inspectDef = full.find(tool => tool.name === 'nue_mcp_inspect_page');
const mapDef = full.find(tool => tool.name === 'nue_mcp_map_site');

const invoke = (def, args) => callTool(def, def.input.parse(args), { fetch: { publicOnly: true } });

const constitutionXml = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<DataRoot>',
  '  <ApplData><LawFullText><Law><LawBody>',
  '    <Article Num="13"><ArticleTitle>第十三条</ArticleTitle><Paragraph Num="1"><ParagraphSentence><Sentence>すべて国民は、個人として尊重される。生命、自由及び幸福追求に対する国民の権利については、公共の福祉に反しない限り、立法その他の国政の上で、最大の尊重を必要とする。</Sentence></ParagraphSentence></Paragraph></Article>',
  ...Array.from({ length: 18 }, (_, i) =>
    `    <Article Num="${i + 14}"><ArticleTitle>第${i + 14}条</ArticleTitle><Paragraph Num="1"><ParagraphSentence><Sentence>条文本文ダミー${i + 14}。</Sentence></ParagraphSentence></Paragraph></Article>`),
  `    <Article Num="79"><ArticleTitle>第七十九条</ArticleTitle><Paragraph Num="1"><ParagraphSentence><Sentence>${'最高裁判所は、その長たる裁判官及び法律の定める員数のその他の裁判官でこれを構成し、その長たる裁判官以外の裁判官は、内閣でこれを任命する。'.repeat(5)}</Sentence></ParagraphSentence></Paragraph></Article>`,
  '  </LawBody></Law></LawFullText></ApplData>',
  '</DataRoot>',
].join('\n');

const registryXml = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<?xml-stylesheet type="text/xsl" href="http-status-codes.xsl"?>',
  '<registry xmlns="http://www.iana.org/assignments" id="http-status-codes">',
  '  <title>Hypertext Transfer Protocol (HTTP) Status Code Registry</title>',
  '  <record><value>200</value><description>OK</description><xref type="rfc" data="rfc9110"/>, Section 15.3.1</record>',
  '  <record><value>503</value><description>Temporary Server Error (503) — cannot provide the page you requested right now</description><xref type="rfc" data="rfc9110"/>, Section 15.6.4</record>',
  '</registry>',
].join('\n');

test('isDataXmlMediaType classifies RFC 7303/6838 data XML while excluding XHTML, SVG, HTML, and malformed values', () => {
  for (const ok of [
    'text/xml', 'application/xml', 'application/rss+xml', 'application/atom+xml',
    'application/rdf+xml', 'application/mathml+xml', 'application/problem+xml',
    'application/vnd.geo+xml',
  ]) {
    assert.equal(isDataXmlMediaType(ok), true, `expected data XML: ${ok}`);
  }
  for (const no of [
    undefined, '', 'text/html', 'application/xhtml+xml', 'image/svg+xml',
    'application/json', 'text/plain', '+xml', '/+xml', 'text/+xml', 'text/a/b+xml',
    'text/html; profile="urn:example+xml"', `application/${'a'.repeat(250)}+xml`,
  ]) {
    assert.equal(isDataXmlMediaType(no), false, `expected non-data-XML: ${String(no)}`);
  }
});

test('data XML preserves full text, markup, attributes, exact coordinates, and lossless continuation without extra GETs', async t => {
  let fetches = 0;
  const lawUrl = 'https://laws.e-gov.go.jp/api/1/lawdata/321CONSTITUTION';
  const ianaUrl = 'https://www.iana.org/assignments/http-status-codes/http-status-codes.xml';

  t.mock.method(globalThis, 'fetch', async input => {
    fetches++;
    const href = String(input).split('#', 1)[0];
    if (href === lawUrl) {
      return new Response(constitutionXml + '\r\n', {
        status: 200,
        headers: { 'content-type': 'text/xml;charset=UTF-8', 'cache-control': 'max-age=60' },
      });
    }
    if (href === ianaUrl) {
      return new Response(registryXml, {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      });
    }
    throw new Error(`unexpected fetch: ${href}`);
  });

  // 1. Default Direct fetch returns full XML (not Article 79 only).
  const lawFetch = await invoke(fetchDef, { url: lawUrl, reader: 'direct', maxChars: 20000, maxUtf8Bytes: 25000 });
  assert.equal(lawFetch.isError, undefined);
  assert.equal(lawFetch.structuredContent.metadata.truncated, false);
  assert.equal(lawFetch.structuredContent.metadata.totalChars, constitutionXml.length);
  assert.equal('sourceEncoding' in lawFetch.structuredContent.metadata, false);
  assert.equal(lawFetch.structuredContent.text, constitutionXml);

  // 2. format:raw preserves exact trailing CRLF verbatim.
  const lawRaw = await invoke(fetchDef, { url: lawUrl, reader: 'direct', format: 'raw', maxChars: 20000, maxUtf8Bytes: 25000 });
  assert.equal(lawRaw.structuredContent.text, constitutionXml + '\r\n');

  // 3. Read Pages exact query finds Article 13 with verifiable UTF-16 offset.
  const needle = '公共の福祉に反しない限り';
  const lawRead = await invoke(readPagesDef, {
    urls: [lawUrl],
    reader: 'direct',
    query: `"${needle}"`,
    maxUtf8Bytes: 4500,
  });
  const row = lawRead.structuredContent.results[0];
  assert.equal(row.attempts[0].ok, true);
  assert.ok(row.passages?.length >= 1, 'expected exact passage in Article 13');
  const expectedOffset = constitutionXml.indexOf(needle);
  assert.equal(row.passages[0].start, expectedOffset);
  assert.equal(row.passages[0].end, expectedOffset + needle.length);
  assert.equal(constitutionXml.slice(row.passages[0].start, row.passages[0].end), row.passages[0].text);
  assert.equal(row.passages[0].text, needle);

  // 4. Local inspect_page preserves full XML and does not misclassify XML 503 data as soft-503.
  const ianaInspect = await invoke(inspectDef, {
    url: ianaUrl,
    engine: 'local',
    captureObservation: true,
    maxChars: 20000,
    maxUtf8Bytes: 20000,
  });
  assert.equal(ianaInspect.isError, undefined, ianaInspect.content?.[0]?.text);
  assert.equal(ianaInspect.structuredContent.sourceMediaType, 'application/xml');
  assert.equal(ianaInspect.structuredContent.sourceEncoding, 'utf-8');
  assert.equal(ianaInspect.structuredContent.text, registryXml);
  assert.deepEqual(ianaInspect.structuredContent.warnings, []);
  assert.ok(ianaInspect.structuredContent.text.includes('<title>Hypertext Transfer Protocol (HTTP) Status Code Registry</title>'));
  assert.ok(ianaInspect.structuredContent.text.includes('<xref type="rfc" data="rfc9110"/>'));
  assert.equal(ianaInspect.structuredContent.observation, undefined, 'XML stays outside HTML/plain/md observation receipt allowlist');

  // 5. Tight-budget fetch continuation reconstructs full XML with 0 extra GETs.
  const beforeClip = fetches;
  const clipped = await invoke(fetchDef, { url: lawUrl, reader: 'direct', maxChars: 1000, maxUtf8Bytes: 4500 });
  assert.equal(fetches, beforeClip + 1);
  assert.equal(clipped.structuredContent.text, constitutionXml.slice(0, 1000));
  assert.ok(clipped.structuredContent.metadata.savedText);
  let rest = '';
  let offset = clipped.structuredContent.metadata.savedText.arguments.offset;
  while (true) {
    const page = await invoke(readOutDef, {
      ...clipped.structuredContent.metadata.savedText.arguments,
      offset,
      maxOutputChars: 1500,
    });
    rest += page.structuredContent.text;
    if (page.structuredContent.nextOffset === undefined) break;
    offset = page.structuredContent.nextOffset;
  }
  assert.equal(clipped.structuredContent.text + rest, constitutionXml);
  assert.equal(fetches, beforeClip + 1, 'savedText continuation must not re-fetch');

  // 6. Batch shared XML read (two fragments on same URL) uses 1 GET without HTML rendering.
  const beforeBatch = fetches;
  const batched = await invoke(readPagesDef, {
    urls: [`${lawUrl}#a13`, `${lawUrl}#a79`],
    reader: 'direct',
    query: `"${needle}"`,
    maxUtf8Bytes: 6000,
  });
  assert.equal(fetches, beforeBatch + 1, 'cacheable XML fragments share one GET');
  assert.equal(batched.structuredContent.results[0].attempts[0].ok, true);
  assert.equal(batched.structuredContent.results[1].attempts[0].ok, true);
  assert.equal(batched.structuredContent.results[1].attempts[0].reusedDocument, true);
  assert.equal(batched.structuredContent.results[0].passages[0].start, expectedOffset);
  assert.equal(batched.structuredContent.results[1].passages[0].start, expectedOffset);
});

test('XHTML, SVG, MathML, RSS/Atom, sitemap, parametered HTML, XXE, lossy XML, and HTTP 206 preserve contracts', async t => {
  const xhtmlBody = '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>XHTML Doc</title></head><body><nav>Skip Nav</nav><main><p>' + 'Structured XHTML prose paragraph content. '.repeat(8) + '</p></main></body></html>';
  const mathmlBody = '<math xmlns="http://www.w3.org/1998/Math/MathML"><mfrac><mi>a</mi><mi>b</mi></mfrac></math>';
  const svgBody = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
  const xxeBody = '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE doc [ <!ENTITY secret SYSTEM "file:///etc/passwd"> ]><doc>&secret;</doc>';
  const feedBody = '<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>News</title><entry><title>Release</title><link href="https://example.org/release"/><updated>2026-12-27T00:00:00Z</updated></entry></feed>';
  const sitemapBody = '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.org/docs/guide</loc></url></urlset>';
  const paramHtml = '<!doctype html><html><head><title>Param HTML</title></head><body><main><p>' + 'Normal HTML with +xml parameter. '.repeat(12) + '</p></main></body></html>';
  const sjisDeclared = Buffer.concat([
    Buffer.from('<?xml version="1.0" encoding="Shift_JIS"?><r>', 'ascii'),
    Buffer.from([0x93, 0x8c, 0x8b, 0x9e]),
    Buffer.from('</r>', 'ascii'),
  ]);
  const sjisUndeclared = Buffer.concat([
    Buffer.from('<r>', 'ascii'),
    Buffer.from([0x93, 0x8c, 0x8b, 0x9e]),
    Buffer.from('</r>', 'ascii'),
  ]);

  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input);
    if (href === 'https://example.org/doc.xhtml')
      return new Response(xhtmlBody, { status: 200, headers: { 'content-type': 'application/xhtml+xml; charset=utf-8' } });
    if (href === 'https://example.org/formula.mml')
      return new Response(mathmlBody, { status: 200, headers: { 'content-type': 'application/mathml+xml' } });
    if (href === 'https://example.org/icon.svg')
      return new Response(svgBody, { status: 200, headers: { 'content-type': 'image/svg+xml' } });
    if (href === 'https://example.org/xxe.xml')
      return new Response(xxeBody, { status: 200, headers: { 'content-type': 'application/xml' } });
    if (href === 'https://example.org/atom.xml')
      return new Response(feedBody, { status: 200, headers: { 'content-type': 'application/atom+xml' } });
    if (href === 'https://example.org/robots.txt')
      return new Response('Sitemap: https://example.org/sitemap.xml\n', { status: 200, headers: { 'content-type': 'text/plain' } });
    if (href === 'https://example.org/sitemap.xml')
      return new Response(sitemapBody, { status: 200, headers: { 'content-type': 'application/xml' } });
    if (href === 'https://example.org/')
      return new Response(paramHtml, { status: 200, headers: { 'content-type': 'text/html; profile="urn:example+xml"' } });
    if (href === 'https://example.org/sjis-decl.xml')
      return new Response(sjisDeclared, { status: 200, headers: { 'content-type': 'text/xml' } });
    if (href === 'https://example.org/sjis-lossy.xml')
      return new Response(sjisUndeclared, { status: 200, headers: { 'content-type': 'text/xml' } });
    if (href === 'https://example.org/partial.xml')
      return new Response('<root><item>slice</item>', {
        status: 206,
        headers: { 'content-type': 'application/xml', 'content-range': 'bytes 0-23/100' },
      });
    if (href === 'https://example.org/doc.docx')
      return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
        status: 200,
        headers: {
          'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'content-length': '4',
        },
      });
    return new Response('Not Found', { status: 404 });
  });

  const xhtml = await invoke(fetchDef, { url: 'https://example.org/doc.xhtml', reader: 'direct' });
  assert.equal(xhtml.structuredContent.title, 'XHTML Doc');
  assert.ok(xhtml.structuredContent.text.includes('Structured XHTML prose paragraph content.'));
  assert.ok(!xhtml.structuredContent.text.includes('Skip Nav'));
  assert.ok(!xhtml.structuredContent.text.includes('<main>'));

  const htmlParam = await invoke(fetchDef, { url: 'https://example.org/', reader: 'direct' });
  assert.equal(htmlParam.structuredContent.title, 'Param HTML');
  assert.ok(!htmlParam.structuredContent.text.includes('<main>'));

  const mml = await invoke(fetchDef, { url: 'https://example.org/formula.mml', reader: 'direct' });
  assert.equal(mml.isError, undefined);
  assert.equal(mml.structuredContent.text, mathmlBody);

  const svgDefault = await invoke(fetchDef, { url: 'https://example.org/icon.svg', reader: 'direct' });
  assert.equal(svgDefault.structuredContent.metadata.kind, 'image');
  assert.equal(svgDefault.content.filter(b => b.type === 'image').length, 1);
  const svgRaw = await invoke(fetchDef, { url: 'https://example.org/icon.svg', reader: 'direct', format: 'raw' });
  assert.equal(svgRaw.structuredContent.text, svgBody);
  assert.equal(svgRaw.content.filter(b => b.type === 'image').length, 0);

  const xxe = await invoke(fetchDef, { url: 'https://example.org/xxe.xml', reader: 'direct' });
  assert.equal(xxe.structuredContent.text, xxeBody);

  const mappedFeed = await invoke(mapDef, { url: 'https://example.org/atom.xml', engine: 'feed', limit: 5 });
  assert.equal(mappedFeed.isError, undefined);
  assert.equal(mappedFeed.structuredContent.links[0].url, 'https://example.org/release');
  const mappedSite = await invoke(mapDef, { url: 'https://example.org/', engine: 'local', limit: 5 });
  assert.equal(mappedSite.isError, undefined);
  assert.ok(mappedSite.structuredContent.links.some(link => link.url === 'https://example.org/docs/guide'));

  const directAtom = await invoke(fetchDef, { url: 'https://example.org/atom.xml', reader: 'direct' });
  assert.equal(directAtom.structuredContent.text, feedBody);

  const sjisOk = await invoke(fetchDef, { url: 'https://example.org/sjis-decl.xml', reader: 'direct' });
  assert.equal(sjisOk.structuredContent.metadata.sourceEncoding, 'shift_jis');
  assert.equal(sjisOk.structuredContent.metadata.encodingWarning, undefined);
  assert.ok(sjisOk.structuredContent.text.includes('<r>東京</r>'));

  const sjisLossy = await invoke(inspectDef, { url: 'https://example.org/sjis-lossy.xml', engine: 'local', captureObservation: true });
  assert.equal(sjisLossy.isError, undefined, sjisLossy.content?.[0]?.text);
  assert.ok(sjisLossy.structuredContent.partialSource?.includes('Lossy decoding'));
  assert.ok(sjisLossy.structuredContent.warnings.some(w => /not valid UTF-8/i.test(w)));
  assert.equal(sjisLossy.structuredContent.observation, undefined);
  const sjisLossyFetch = await invoke(fetchDef, { url: 'https://example.org/sjis-lossy.xml', reader: 'direct' });
  assert.ok(sjisLossyFetch.structuredContent.metadata.warnings?.some(w => /not valid UTF-8/i.test(w)));
  assert.ok(sjisLossyFetch.structuredContent.metadata.partialSource?.includes('Lossy decoding'));
  assert.equal(sjisLossyFetch.structuredContent.metadata.savedText, undefined);
  const sjisExplicit = await invoke(fetchDef, { url: 'https://example.org/sjis-lossy.xml', reader: 'direct', encoding: 'shift_jis' });
  assert.equal(sjisExplicit.structuredContent.text, '<r>東京</r>');

  const partialXml = await invoke(readPagesDef, { urls: ['https://example.org/partial.xml'], reader: 'direct' });
  assert.ok(partialXml.structuredContent.results[0].partialSource?.includes('HTTP 206'));
  assert.equal(partialXml.structuredContent.results[0].nextOffset, undefined);

  await assert.rejects(
    () => fetchDirect('https://example.org/doc.docx', undefined, true),
    error => error.code === 'BINARY',
  );
});

test('mislabelled HTML challenge and soft-503 pages served as text/xml are rejected while valid XML errors and counterexamples stay verbatim', async t => {
  const challengeHtml = '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body><h1>Just a moment...</h1><p>Checking your browser before accessing example.org.</p></body></html>';
  const bareAttrChallenge = '<html data-x="/>" data-xmlns="urn:custom" xmlns:og="http://ogp.me/ns#"><head><title>Just a moment...</title></head><body><p>Checking your browser before accessing example.org.</p></body></html>';
  const navLinks = Array.from({ length: 120 }, (_, i) => `<li><a href="/park/section-${i}.htm">Park Section ${i} Information</a></li>`).join('\n');
  const npsSoft503Html = `<!doctype html><html lang="en"><head><title>Temporary Server Error - CMSB</title></head><body><div id="top-nav"><ul>${navLinks}</ul></div><div id="content"><h1>Temporary Server Error (503)</h1><div>We're sorry, but we cannot provide the page you requested right now.</div></div></body></html>`;
  const xhtmlAsXml = '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>XHTML Over XML</title></head><body><nav>Skip Menu</nav><main><p>' + 'XHTML served as application/xml prose. '.repeat(10) + '</p></main></body></html>';

  const xmlBusinessError = '<?xml version="1.0" encoding="UTF-8"?><error><code>503</code><title>Temporary Server Error - CMSB</title><message>We\'re sorry, but we cannot provide the page you requested right now.</message></error>';
  const verbatimXmlCases = [
    ['business-503', xmlBusinessError],
    ['nested-html-child', '<?xml version="1.0"?><error><html><title>Temporary Server Error</title><body>We\'re sorry, but we cannot provide the page you requested right now.</body></html></error>'],
    ['commented-doctype', '<?xml version="1.0"?><!-- <!doctype html><html> --><DataRoot><item>ok</item></DataRoot>'],
    ['doctype-internal-subset', '<!DOCTYPE html [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><root>&xxe;</root>'],
    ['doctype-system-subset', '<!DOCTYPE html SYSTEM "foo.dtd" [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><root>&xxe;</root>'],
    ['doctype-htmlfoo', '<!DOCTYPE htmlfoo><htmlfoo>ok</htmlfoo>'],
    ['foreign-xmlns', '<html xmlns="urn:example:custom"><title>Temporary Server Error</title><msg>We\'re sorry, but we cannot provide the page you requested right now.</msg></html>'],
    ['quoted-gt-foreign-xmlns', '<html data-x="a>b" xmlns="urn:example:custom"><msg>ok</msg></html>'],
    ['self-closing-html', '<html/>'],
    ['self-closing-html-attr', '<html id="1" />'],
    ['html-underscore-root', '<html_content>ok</html_content>'],
    ['html-dash-root', '<html-doc>ok</html-doc>'],
    ['over-8k-comment', `<!-- ${'x'.repeat(9000)} --><!doctype html><html><title>Just a moment...</title></html>`],
    ['unclosed-comment', '<!-- unclosed comment <!doctype html><html><title>Just a moment...</title></html>'],
  ];
  const verbatimMap = new Map(verbatimXmlCases.map(([slug, body]) => [`https://example.org/xml-keep/${slug}`, body]));

  t.mock.method(globalThis, 'fetch', async input => {
    const href = String(input).split('#', 1)[0];
    if (href === 'https://example.org/challenge.xml')
      return new Response(challengeHtml, { status: 200, headers: { 'content-type': 'text/xml; charset=utf-8', 'cache-control': 'max-age=60' } });
    if (href === 'https://example.org/bare-challenge.xml')
      return new Response(bareAttrChallenge, { status: 200, headers: { 'content-type': 'text/xml' } });
    if (href === 'https://example.org/nps-503.xml')
      return new Response(npsSoft503Html, { status: 200, headers: { 'content-type': 'text/xml; charset=utf-8' } });
    if (href === 'https://example.org/nps-503.csv')
      return new Response(npsSoft503Html, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } });
    if (href === 'https://example.org/xhtml-as-xml.xml')
      return new Response(xhtmlAsXml, { status: 200, headers: { 'content-type': 'application/xml; charset=utf-8' } });
    if (verbatimMap.has(href))
      return new Response(verbatimMap.get(href), { status: 200, headers: { 'content-type': 'text/xml; charset=utf-8' } });
    return new Response('Not Found', { status: 404 });
  });

  // 1. Mislabelled HTML challenge & NPS soft-503 as text/xml fail across fetch, read_pages, batched read_pages, and inspect_page.
  for (const badUrl of [
    'https://example.org/challenge.xml',
    'https://example.org/bare-challenge.xml',
    'https://example.org/nps-503.xml',
    'https://example.org/nps-503.csv',
  ]) {
    const fetched = await invoke(fetchDef, { url: badUrl, reader: 'direct' });
    assert.equal(fetched.isError, true, `fetch must reject mislabelled HTML: ${badUrl}`);

    const read = await invoke(readPagesDef, { urls: [badUrl], reader: 'direct', maxUtf8Bytes: 4000 });
    assert.equal(read.structuredContent.results[0].attempts[0].ok, false, `read_pages must reject mislabelled HTML: ${badUrl}`);
    assert.equal(read.structuredContent.results[0].attempts[0].code, 'EMPTY', badUrl);

    const inspected = await invoke(inspectDef, { url: badUrl, engine: 'local', maxUtf8Bytes: 4000 });
    assert.equal(inspected.isError, true, `inspect_page must reject mislabelled HTML: ${badUrl}`);
  }

  // Batched fragments on mislabelled HTML-as-text/xml also go through renderDirectHtml and fail.
  const batchedBad = await invoke(readPagesDef, {
    urls: ['https://example.org/challenge.xml#a', 'https://example.org/challenge.xml#b'],
    reader: 'direct',
    maxUtf8Bytes: 4000,
  });
  assert.equal(batchedBad.structuredContent.results[0].attempts[0].ok, false);
  assert.equal(batchedBad.structuredContent.results[1].attempts[0].ok, false);

  // Explicit format:raw still inspects the raw HTTP-200 body verbatim.
  const rawChallenge = await invoke(fetchDef, { url: 'https://example.org/challenge.xml', reader: 'direct', format: 'raw' });
  assert.equal(rawChallenge.isError, undefined);
  assert.equal(rawChallenge.structuredContent.text, challengeHtml);
  const rawNps = await invoke(fetchDef, { url: 'https://example.org/nps-503.xml', reader: 'direct', format: 'raw', maxChars: 20000, maxUtf8Bytes: 30000 });
  assert.equal(rawNps.isError, undefined);
  assert.ok(rawNps.structuredContent.text.includes('Temporary Server Error (503)'));

  // 2. XHTML served as application/xml renders cleanly as HTML (raw still returns verbatim XML).
  const xhtmlRes = await invoke(fetchDef, { url: 'https://example.org/xhtml-as-xml.xml', reader: 'direct' });
  assert.equal(xhtmlRes.isError, undefined);
  assert.equal(xhtmlRes.structuredContent.title, 'XHTML Over XML');
  assert.ok(xhtmlRes.structuredContent.text.includes('XHTML served as application/xml prose.'));
  assert.ok(!xhtmlRes.structuredContent.text.includes('Skip Menu'));
  const xhtmlRaw = await invoke(fetchDef, { url: 'https://example.org/xhtml-as-xml.xml', reader: 'direct', format: 'raw' });
  assert.equal(xhtmlRaw.structuredContent.text, xhtmlAsXml);

  // 3. Valid HTTP-200 XML business errors and XML counterexamples remain verbatim across fetch, read_pages, and inspect_page.
  for (const [slug, expected] of verbatimXmlCases) {
    const target = `https://example.org/xml-keep/${slug}`;
    const fetched = await invoke(fetchDef, { url: target, reader: 'direct', maxChars: 20000, maxUtf8Bytes: 25000 });
    assert.equal(fetched.isError, undefined, `fetch must keep XML verbatim: ${slug}`);
    assert.equal(fetched.structuredContent.text, expected, `fetch verbatim mismatch: ${slug}`);

    const read = await invoke(readPagesDef, { urls: [target], reader: 'direct', maxChars: 20000, maxUtf8Bytes: 25000 });
    assert.equal(read.structuredContent.results[0].attempts[0].ok, true, `read_pages must keep XML verbatim: ${slug}`);
    assert.equal(read.structuredContent.results[0].text, expected, `read_pages verbatim mismatch: ${slug}`);

    const inspected = await invoke(inspectDef, { url: target, engine: 'local', maxChars: 20000, maxUtf8Bytes: 25000 });
    assert.equal(inspected.isError, undefined, `inspect_page must keep XML verbatim: ${slug}`);
    assert.equal(inspected.structuredContent.sourceMediaType, 'text/xml', slug);
    assert.equal(inspected.structuredContent.text, expected, `inspect_page verbatim mismatch: ${slug}`);
  }
});
