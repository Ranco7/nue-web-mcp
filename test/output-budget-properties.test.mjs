import assert from 'node:assert/strict';
import { test } from 'node:test';
import { budgetOutput, readOutput } from '../lib/output-budget.mjs';

const encoder = new TextEncoder();
const bytes = s => encoder.encode(s).byteLength;
const motifs = ['abc', '汉字', 'é', '🌙', '\n"\\\u0000', 'a🌙汉\n"e\u0301'];
const limits = [
  { maxOutputChars: 1000, maxUtf8Bytes: 1600, maxTokens: 3300 },
  { maxOutputChars: 1800, maxUtf8Bytes: 1000, maxTokens: 2500 },
  { maxOutputChars: 1800, maxUtf8Bytes: 2500, maxTokens: 1000 },
  { maxOutputChars: 1100, maxTokens: 1400 },
];

function assertFits(value, cap, label) {
  const wire = JSON.stringify(value);
  assert.ok(wire.length <= cap.maxOutputChars, label + ': UTF-16 budget');
  assert.ok(bytes(wire) <= (cap.maxUtf8Bytes ?? Infinity), label + ': UTF-8 budget');
  assert.ok(bytes(wire) <= (cap.maxTokens ?? Infinity), label + ': legacy UTF-8 budget');
}

function scalarBoundary(s, at) {
  return !(s.charCodeAt(at - 1) >= 0xd800 && s.charCodeAt(at - 1) <= 0xdbff &&
           s.charCodeAt(at) >= 0xdc00 && s.charCodeAt(at) <= 0xdfff);
}

test('generated saved output respects both budgets and round-trips exactly', async () => {
  for (const [i, motif] of motifs.entries()) {
    for (const [j, cap] of limits.entries()) {
      const label = `motif=${i}, caps=${j}`;
      const value = { results: [{ url: 'https://example.org/public', text: motif.repeat(1700) }] };
      const original = JSON.stringify(value);
      const preview = await budgetOutput(value, cap, undefined, 'read_pages');
      assertFits(preview, cap, label);
      assert.equal(preview.responseTruncated, true, label);
      const { id, totalChars } = preview.continuation;
      assert.equal(totalChars, original.length, label);

      let offset = 0;
      const parts = [];
      for (;;) {
        const page = await readOutput({ id, offset, ...cap });
        assertFits(page, cap, label);
        assert.equal(page.offset, offset, label);
        assert.equal(page.totalChars, original.length, label);
        const end = offset + page.text.length;
        assert.ok(end > offset && end <= original.length, label);
        assert.ok(scalarBoundary(original, offset) && scalarBoundary(original, end), label);
        assert.equal(page.text, original.slice(offset, end), label);
        assert.equal(page.nextOffset, end === original.length ? undefined : end, label);
        parts.push(page.text);
        if (end === original.length) break;
        offset = end;
      }
      assert.equal(parts.join(''), original, label);
      if (motif.includes('🌙')) {
        const split = original.indexOf('🌙') + 1;
        await assert.rejects(readOutput({ id, offset: split, ...cap }), /offset splits a Unicode character/u);
      }
      const empty = await readOutput({ id, offset: original.length, ...cap });
      assertFits(empty, cap, label);
      assert.equal(empty.offset, original.length, label);
      assert.equal(empty.text, '', label);
      assert.equal(empty.nextOffset, undefined, label);
    }
  }
});

test('generated exact logical fits stay inline, including escaped Unicode', async () => {
  for (const motif of motifs) {
    const value = { text: motif.repeat(1000) };
    const wire = JSON.stringify(value);
    const cap = { maxOutputChars: wire.length, maxUtf8Bytes: bytes(wire), maxTokens: bytes(wire) };
    assert.deepEqual(await budgetOutput(value, cap), value, JSON.stringify(motif));
  }
});
