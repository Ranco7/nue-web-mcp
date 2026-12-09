import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../src/worker.mjs';
import { htmlToText } from '../lib/html-extraction.mjs';

function surface(t, pages) {
  let count = 0;
  t.mock.method(Date, 'now', () => 1796806800000);
  t.mock.method(globalThis, 'fetch', async input => {
    const key = String(input).split('#')[0], page = pages[key];
    assert.ok(page, 'unexpected network request to ' + key);
    ++count;
    return new Response(page.text, { headers: { 'content-type': page.type ?? 'text/plain; charset=utf-8' } });
  });
  return {
    get count() { return count; },
    async call(name, args) {
      const http = await worker.fetch(new Request('https://worker.example/mcp/quote-fixture', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'nue_mcp_' + name, arguments: args } }),
      }), { NUE_TOOLSET: 'full', MCP_AUTH_TOKEN: 'quote-fixture' });
      const ret = (await http.json()).result;
      assert.equal(ret.isError, undefined, ret.content?.[0]?.text);
      assert.deepEqual(ret.structuredContent, JSON.parse(ret.content[0].text));
      return ret.structuredContent;
    },
  };
}
function check(hit, text, needle) {
  assert.equal(hit.queryMatch, 'exact');
  assert.equal(hit.text, needle);
  assert.equal(text.slice(hit.start, hit.end), needle);
  const left = hit.before ?? '', right = hit.after ?? '';
  assert.equal(text.slice(hit.start - left.length, hit.start), left);
  assert.equal(text.slice(hit.end, hit.end + right.length), right);
  assert.ok(left.length <= 96 && right.length <= 96);
  assert.ok(left.isWellFormed() && right.isWellFormed());
}

test('quoted output retains the literal coordinates and adjacent source, without crossing a linked section', async t => {
  const url = 'https://docs.example.org/terms';
  const phrase = '覆盖范围';
  const html = '<main><h2 id="previous">Previous</h2><p>OUTSIDE BEFORE.</p>' +
    '<h2 id="scope">范围</h2><p>先在购买后三天登记。' + phrase + '只包括屏幕烧屏，意外碎屏除外。</p>' +
    '<h2 id="next">Next</h2><p>OUTSIDE AFTER. 覆盖范围</p></main>';
  const src = htmlToText(html, url).text;
  const f = surface(t, { [url]: { text: html, type: 'text/html' } });
  const { results: [row] } = await f.call('read_pages', {
    urls: [url + '#scope'], reader: 'direct', query: 'other region',
    sourceQueries: [{ url: url + '#scope', query: '「' + phrase + '」' }],
  });
  assert.equal(f.count, 1);
  assert.equal(row.passages.length, 1);
  const [p] = row.passages;
  check(p, src, phrase);
  assert.match(p.before, /三天登记/u);
  assert.match(p.after, /意外碎屏除外/u);
  assert.doesNotMatch(p.before + p.after, /OUTSIDE/u);
  assert.ok(p.start - p.before.length >= row.passageScope.start);
  assert.ok(p.end + p.after.length <= row.passageScope.end);
});

test('every fitting literal survives the same character and UTF-8 budgets; optional neighbors use only the remainder', async t => {
  const a = 'https://docs.example.org/warranty', b = 'https://docs.example.org/schedule', needle = '测试短语';
  const paragraph = '测试须知：每个产品在不同条件下会出现测试短语。当前结论不能移用于其他地区，此说明与前后两个条件共同适用于登记日期之前的订单。';
  const make = tag => Array.from({ length: 4 }, (_, i) => tag + i + '节。' + paragraph).join('\n\n');
  const pages = { [a]: { text: make('第') }, [b]: { text: make('组') } };
  const f = surface(t, pages);
  for (const cap of [1000, 1100, 1200, 1400, 1800, 2000, 2200, 2800, 4000, 8000]) {
    const { count } = f;
    const v = await f.call('read_pages', { urls: [a, b], reader: 'direct', query: '"' + needle + '"',
      maxOutputChars: cap, maxUtf8Bytes: 8000, maxTokens: cap });
    assert.equal(f.count - count, 2);
    const raw = JSON.stringify(v);
    assert.ok(raw.length <= cap && Buffer.byteLength(raw) <= cap);
    assert.equal(v.continuation, undefined, 'context cannot trigger clipping when the original fits');
    assert.equal(v.results.length, 2);
    for (const row of v.results) {
      assert.equal(row.passages.length, 3);
      for (const hit of row.passages) {
        check(hit, pages[row.url].text, needle);
        if (cap === 1000) assert.equal(hit.after, undefined);
        if (cap >= 1200) assert.ok(hit.before && hit.after);
      }
    }
  }
  // The dispatcher adds clamp diagnostics after the reader runs. The reader
  // must reserve their serialized size, or a tight boundary may lose hits.
  const one = await f.call('read_pages', { urls: [a], reader: 'direct', query: '"' + needle + '"', maxOutputChars: 1, maxUtf8Bytes: 1000 });
  assert.deepEqual(one.adjustments, [{ parameter: 'maxOutputChars', requested: 1, applied: 1000 }]);
  assert.equal(one.continuation, undefined);
  assert.equal(one.results[0].passages.length, 3);
  assert.ok(Buffer.byteLength(JSON.stringify(one)) <= 1000);
});

test('partial Unicode scalars or hidden link destinations cannot become quote evidence', async t => {
  const a = 'https://docs.example.org/unicode';
  const needle = '明文𠮷';
  const body = '开头' + '🌙' + '前'.repeat(95) + needle + '后'.repeat(95) + '🌙' +
    '下一段。[链接描述](https://docs.example.org/hidden-destination)';
  const f = surface(t, { [a]: { text: body } });
  const read = q => f.call('read_pages', { urls: [a], reader: 'direct', query: q });
  const [p] = (await read('“' + needle + '”')).results[0].passages;
  check(p, body, needle);
  assert.equal(p.before, '前'.repeat(95));
  assert.equal(p.after, '后'.repeat(95));
  assert.deepEqual((await read('"hidden-destination"')).results[0].passages, []);
  assert.deepEqual((await read('"明文 吉"')).results[0].passages, []);
  assert.ok((await read('下一段')).results[0].passages.every(h => h.before === undefined && h.after === undefined));
});

function withoutContext(value) {
  return { ...value, results: value.results.map(row => row.passages ? { ...row,
    passages: row.passages.map(({ before, after, ...hit }) => hit),
  } : row) };
}

async function readArchive(f, cursor) {
  const count = f.count;
  let offset = cursor.offset, raw = '', parts = 0;
  do {
    const page = await f.call('read_output', {
      id: cursor.id, offset, maxOutputChars: 1111, maxUtf8Bytes: 1200, maxTokens: 1024,
    });
    assert.equal(page.totalChars, cursor.totalChars);
    assert.equal(page.offset, offset);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 1024);
    assert.ok(page.text.length && page.text.isWellFormed());
    raw += page.text;
    offset = page.nextOffset;
    assert.equal(raw.length, offset ?? cursor.totalChars);
    assert.ok(++parts < 25);
  } while (offset !== undefined);
  assert.ok(parts > 1);
  assert.equal(f.count, count, 'the archived result is stable; continuation must not reread the publisher');
  return raw;
}

test('a second page retains its direct source cursor at ±1 of all three output caps and across a 9,999-character archive', async t => {
  const a = 'https://docs.example.org/capitals', b = 'https://docs.example.org/long';
  const needle = '发行资料🌙';
  const cited = '前文："标记"是普通资料。\n' + needle + '保留原字。后文：文档的适用范围为公开网页。';
  const long = 'A long unqueried reference with no matching phrase. '.repeat(305);
  const f = surface(t, { [a]: { text: cited }, [b]: { text: long } });
  const args = { urls: [a, b], reader: 'direct', maxChars: 9000,
    sourceQueries: [{ url: a, query: '“' + needle + '”' }] };
  const first = await f.call('read_pages', args);
  args.maxChars += 9999 - JSON.stringify(withoutContext(first)).length;
  const rich = await f.call('read_pages', args);
  assert.equal(f.count, 4, 'one fetch per URL in each mixed batch');
  const primary = withoutContext(rich);
  const primaryRaw = JSON.stringify(primary);
  assert.equal(primaryRaw.length, 9999);
  assert.ok(JSON.stringify(rich).length > 9999, 'if archived, context would add a digit to totalChars');
  const literal = rich.results[0].passages[0];
  check(literal, cited, needle);
  assert.ok(literal.before && literal.after);
  const source = primary.results[1];
  assert.equal(source.text, long.slice(0, args.maxChars));
  assert.equal(source.nextOffset, args.maxChars);
  assert.equal(source.sourceContinuation.arguments.offset, args.maxChars);
  assert.match(source.sourceContinuation.arguments.sourceVersion, /^direct:[0-9a-f]{64}$/u);

  const charCount = raw => raw.length, bytes = raw => Buffer.byteLength(raw);
  for (const [measure, cap] of [
    [charCount, n => ({ maxOutputChars: n, maxUtf8Bytes: bytes(JSON.stringify(rich)) + 9 })],
    [bytes, n => ({ maxOutputChars: JSON.stringify(rich).length + 9, maxUtf8Bytes: n })],
    [bytes, n => ({ maxOutputChars: JSON.stringify(rich).length + 9, maxUtf8Bytes: n + 40, maxTokens: n })],
  ]) {
    const size = measure(primaryRaw);
    const expandedSize = measure(JSON.stringify(rich));
    for (const boundary of [size - 1, size, size + 1, expandedSize - 1, expandedSize, expandedSize + 1]) {
      const count = f.count;
      const v = await f.call('read_pages', { ...args, ...cap(boundary) });
      assert.equal(f.count - count, 2, 'context selection takes no extra reader calls');
      assert.ok(measure(JSON.stringify(v)) <= boundary);
      if (boundary === size - 1) {
        assert.equal(v.continuation.totalChars, 9999);
        assert.equal(await readArchive(f, v.continuation), primaryRaw);
        const found = await f.call('read_output', { id: v.continuation.id, find: needle, sourceUrl: a });
        assert.equal(found.matches.length, 1);
        assert.equal(found.matches[0].matchStart, literal.start);
        assert.equal(found.matches[0].matchEnd, literal.end);
      } else {
        assert.deepEqual(withoutContext(v), primary, 'the old primary includes the second page and its source cursor');
        const [hit] = v.results[0].passages;
        check(hit, cited, needle);
        if (boundary <= size + 1) assert.equal(hit.before ?? hit.after, undefined);
        if (boundary >= expandedSize) assert.deepEqual(v, rich);
      }
    }
  }
  const count = f.count;
  const next = await f.call('fetch', { ...source.sourceContinuation.arguments, maxChars: 1000 });
  assert.equal(f.count, count + 1);
  assert.equal(next.text, long.slice(args.maxChars, args.maxChars + 1000));
});
