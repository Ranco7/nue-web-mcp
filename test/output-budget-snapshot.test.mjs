import assert from 'node:assert/strict';
import { test } from 'node:test';
import { budgetOutput, jsonSnapshot, readOutput } from '../lib/output-budget.mjs';

test('a clipped JSON snapshot saves the already measured encoding, including UTF-16 offsets', async t => {
  const url = 'https://docs.example.org/utf8';
  const value = { results: [{ url, text: '前言🌙\n"引用"\\后续。'.repeat(220) }] };
  const expected = JSON.stringify(value), stringify = JSON.stringify;
  let completeMeasurements = 0;
  t.mock.method(JSON, 'stringify', function (target, ...args) {
    if (target === value) completeMeasurements++;
    return stringify(target, ...args);
  });

  // The raw JSON fits the character cap but exceeds the smaller, legacy byte cap.
  const initial = await budgetOutput(value, {maxOutputChars: expected.length, maxUtf8Bytes: 2300, maxTokens: 1024}, undefined, 'read_pages');
  assert.equal(completeMeasurements, 1);
  assert.ok(Buffer.byteLength(stringify(initial)) <= 1024);
  assert.equal(initial.responseTruncated, true);
  const { id, totalChars, format } = initial.continuation;
  assert.equal(format, 'json');
  assert.equal(totalChars, expected.length);

  let all = '', parts = 0, next = 0;
  do {
    const page = await readOutput({id, offset: next, maxOutputChars: 1050, maxUtf8Bytes: 1050});
    assert.equal(page.offset, all.length);
    assert.equal(page.text.isWellFormed(), true);
    assert.ok(Buffer.byteLength(stringify(page)) <= 1050);
    all += page.text;
    parts++;
    next = page.nextOffset;
  } while (next !== undefined);
  assert.ok(parts > 1);
  assert.equal(all, expected);
  assert.equal((await readOutput({id, find:'引用', sourceUrl:url})).matches[0].url, url);
});

test('exact fits stay inline and existing expanded JSON cursors keep their own bytes', async () => {
  const url = 'https://docs.example.org/source';
  const preview = { results: [{ url, title: '日历🌙', snippet: '文字。'.repeat(500) }] };
  const raw = JSON.stringify(preview);
  assert.equal(await budgetOutput(preview, {maxOutputChars: raw.length, maxUtf8Bytes: Buffer.byteLength(raw)}), preview);
  const full = { results: [{...preview.results[0], snippet: preview.results[0].snippet + '补充段落'}] };
  const cursor = await jsonSnapshot(full);
  const clipped = await budgetOutput(preview, { maxUtf8Bytes: 1000 }, cursor);
  assert.equal(clipped.continuation.id, cursor.id);
  assert.equal((await readOutput({id:cursor.id})).text, JSON.stringify(full));
});
