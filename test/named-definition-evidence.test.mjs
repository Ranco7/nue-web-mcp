import {test} from 'node:test';
import assert from 'node:assert/strict';
import {findEvidencePassages} from '../lib/passages.mjs';

test('named definition request retains full source paragraphs beside common-word distractors', () => {
  const filler = 'Definition of domain names and labels. '.repeat(90);
  const text = filler + '\n\nA "U-label" is an example Unicode label. It is normalized and contains a non-ASCII character. 🌙\n\n' +
    filler + '\n\nAn "A-label" is a distinct example ASCII encoding. It must satisfy a separate validity rule.\n\n' + filler;
  const q = 'A-label U-label definition Internationalized domain names';
  for (const query of [q, 'U-label definition']) {
    const hits = findEvidencePassages(text, query, 42);
    assert.ok(hits.some(p=>p.text.includes('A "U-label" is an example Unicode label. It is normalized and contains a non-ASCII character. 🌙')));
    if (query===q) assert.ok(hits.some(p=>p.text.includes('An "A-label" is a distinct example ASCII encoding. It must satisfy a separate validity rule.')));
    for (const [i,p] of hits.entries()) {
      assert.equal(p.text,text.slice(p.start-42,p.end-42));
      assert.ok(p.text.isWellFormed());
      if(i) assert.ok(hits[i-1].end<=p.start);
    }
  }
});

test('expanded named alias definition is rescued without interpreting a negative mention as a definition', () => {
  const common = 'The URI URL definition can be compared in this reference. '.repeat(90);
  const definition = 'A Uniform Resource Identifier (URI) is a compact reference to a resource. Additional restrictions apply.';
  const counter = 'A URI is not a file path. This illustrative contrast does not define the term.';
  const text = common + '\n\n' + counter + '\n\n' + common + '\n\n' + definition + '\n\n' + common;
  const hits = findEvidencePassages(text, 'URI URL definition');
  assert.ok(hits.some(p=>p.text.includes(definition)));
  const exact = findEvidencePassages(text, '"URI"');
  assert.equal(exact.length,3); assert.ok(exact.every(p=>p.text==='URI' && p.queryMatch==='exact'));
});
