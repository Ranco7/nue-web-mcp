import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coverage, queryTerms } from '../lib/routing.mjs';

test('Han query bigrams follow characters, including supplementary-plane ideographs', () => {
  for (const [input, expected] of [
    ['HTTP浮𠮷亭', ['http', '浮𠮷', '𠮷亭']],
    ['𠀀𠀁', ['𠀀𠀁']],
    ['𠮷', ['𠮷']],
    ['档案库', ['档案', '案库']],
  ]) assert.deepEqual(queryTerms(input), expected, input);
});

test('different Han characters with a shared UTF-16 half cannot satisfy search coverage', () => {
  const rows = ['alder', 'birch', 'cedar'].map(site => ({
    url: 'https://' + site + '.example/report', title: '村𠮸',
  }));
  assert.deepEqual(coverage(rows, '村𠮷', 3, false),
    { relevant: 0, domains: 0, sufficient: false });
  rows.forEach(row => { row.title = '村𠮷'; });
  assert.deepEqual(coverage(rows, '村𠮷', 3, false),
    { relevant: 3, domains: 3, sufficient: true });
});
