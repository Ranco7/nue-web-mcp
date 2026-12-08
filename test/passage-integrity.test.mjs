import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evidenceRegion, findEvidencePassages, findPassages } from '../lib/passages.mjs';
import { htmlToText } from '../lib/html-extraction.mjs';
import { readPages } from '../lib/research.mjs';

test('fixed-width evidence windows are intact source slices when their edges meet a non-BMP character', () => {
  const pages = [
    'target ' + 'x'.repeat(892) + '🌙' + 'x'.repeat(70),
    'x'.repeat(639) + '𠮷' + 'x'.repeat(350) + ' target',
  ];
  for (const page of pages) {
    for (const [hits, offset] of [[findPassages(page, 'target'), 0], [findEvidencePassages(page, 'target', 27), 27]]) {
      const [hit] = hits;
      assert.ok(hit.text.includes('target'));
      assert.ok(hit.text.isWellFormed(), 'Slicing intact source must not introduce unpaired UTF-16 surrogates');
      assert.equal(hit.text, page.slice(hit.start - offset, hit.end - offset));
      assert.ok(hit.text.length <= 900);
    }
  }
});

test('a short target includes its child headings, never its sibling’s claims', async t => {
  const url = 'https://docs.example.org/short-section';
  const html = '<main><h2 id="bit">Bit</h2><p>Yes.</p><h3>Flag</h3><p>On.</p><h2 id="byte">Byte</h2><p>Separate warranty guarantee.</p></main>';
  const text = htmlToText(html, url).text;
  const region = evidenceRegion(text, `${url}#bit`);
  assert.equal(region.kind, 'fragment');
  assert.ok(region.text.includes('On.'));
  assert.ok(!region.text.includes('Byte'));
  assert.equal(region.text, text.slice(region.start, region.end));
  t.mock.method(globalThis, 'fetch', async () => new Response(html, { headers: { 'content-type': 'text/html' } }));
  const { results: [row] } = await readPages({ urls: [`${url}#bit`], query: 'warranty', reader: 'direct' }, { fetch: { publicOnly: true } });
  assert.deepEqual(row.passages, [], 'an unrelated sibling cannot supply the requested evidence');
});

test('an inline link destination alone is not evidence, but labels, plain URLs, and code remain searchable', () => {
  const link = '[Readable 🌙 label](https://example.org/hidden-landing-page)';
  const paragraphs = [link, '`' + link + '`', '~~~~\n' + link + '\n~~~~', 'https://example.org/hidden-landing-page'];
  for (const query of ['hidden', 'hidden landing page']) {
    for (const [index, text] of paragraphs.entries()) {
      const parts = findEvidencePassages(text, query);
      assert.equal(parts.length > 0, index > 0, `${query}: ${text}`);
      for (const hit of parts) assert.equal(hit.text, text.slice(hit.start, hit.end));
    }
  }
  assert.ok(findEvidencePassages(link, 'Readable').length);
  assert.deepEqual(findEvidencePassages('An unmatched ` mark.\n\n' + link, 'hidden'), []);
  assert.ok(findEvidencePassages('``outer ` tick ' + link + '``', 'hidden').length);
  assert.ok(findEvidencePassages('```md\n' + link, 'hidden').length);
});

test('quoted evidence is a case-sensitive, contiguous source hit, not a bag of words', async t => {
  const approximate = 'a Copper crate and a clay owl';
  const phrase = 'Copper 𠮷 owl';
  const page = approximate + '. ' + 'Unrelated clay text. '.repeat(150) + phrase + ' ' + phrase;
  const offset = 31;
  for (const query of [`"${phrase}"`, `“${phrase}”`, `「${phrase}」`]) {
    const hits = findEvidencePassages(page, query, offset);
    assert.deepEqual(hits.map(p => p.start - offset), [page.indexOf(phrase), page.lastIndexOf(phrase)]);
    for (const hit of hits) {
      assert.equal(hit.queryMatch, 'exact');
      assert.equal(hit.text, phrase);
      assert.equal(hit.text, page.slice(hit.start - offset, hit.end - offset));
    }
  }
  for (const q of ['"Copper owl"', '"copper 𠮷 owl"', '"hidden"'])
    assert.deepEqual(findEvidencePassages(page + ' [source](https://example.org/hidden)', q), []);
  assert.ok(findEvidencePassages(approximate, 'Copper owl').some(p => p.queryMatch === 'related'));
  assert.ok(findEvidencePassages(phrase, phrase).some(p => p.queryMatch === 'exact'));
  assert.equal(findEvidencePassages('Symbols: 🌙!', '「🌙!」')[0]?.text, '🌙!');

  const url = 'https://docs.example.org/quote-check';
  t.mock.method(globalThis, 'fetch', async () => new Response('<main><h2 id="answer">Answer</h2><p>' + page + '</p></main>', { headers: { 'content-type': 'text/html' } }));
  const { results: [r] } = await readPages({ urls: [`${url}#answer`], query: `“${phrase}”`, reader: 'direct' }, { fetch: { publicOnly: true } });
  assert.equal(r.passages.length, 2);
  assert.ok(r.passages.every(p => p.queryMatch === 'exact' && p.text === phrase));
});

test('snapshot context can widen evidence without discarding a verified literal match', async () => {
  const { NEARBY_EVIDENCE } = await import('../lib/passages.mjs');
  const { budgetOutput } = await import('../lib/output-budget.mjs');
  const url = 'https://docs.example.org/context';
  const row = {url, passages:[{start:5,end:10,text:'exact',queryMatch:'exact'}]};
  row[NEARBY_EVIDENCE] = [{start:0,end:15,text:'wide exact span'}];
  const result = await budgetOutput({results:[row]}, {}, undefined, 'read_pages');
  assert.deepEqual(result.results[0].passages, [{start:0,end:15,text:'wide exact span',queryMatch:'exact'}]);
  row.passages[0].queryMatch = 'related';
  const related = await budgetOutput({results:[row]}, {}, undefined, 'read_pages');
  assert.deepEqual(related.results[0].passages, [{start:0,end:15,text:'wide exact span'}]);
});
