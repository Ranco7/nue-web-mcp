import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';

import { startHttpServer } from '../lib/http.mjs';

async function fetchDirectImage(url, response) {
  const localFetch = globalThis.fetch;
  const {server, url: endpoint} = await startHttpServer({host:'127.0.0.1',port:0,toolset:'full'});
  globalThis.fetch = async (input, init) => {
    const href = String(input?.url ?? input);
    if (href.startsWith(endpoint)) return localFetch(input, init);
    assert.equal(href, url);
    const {body, ...options} = response;
    return new Response(body, options);
  };
  try {
    const wire = await fetch(endpoint, {method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'nue_mcp_fetch',arguments:{url,reader:'direct'}}})});
    assert.equal(wire.status,200);
    const frame = (await wire.text()).split('\n').find(line => line.startsWith('data: '));
    const {result, error} = JSON.parse(frame.slice(6));
    assert.equal(error,undefined);
    assert.equal(result.isError,undefined);
    assert.equal(result.structuredContent.text,'');
    return result;
  } finally {
    globalThis.fetch = localFetch;
    await new Promise(resolve => {server.close(resolve);server.closeAllConnections();});
  }
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makeIhdr(width, height) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = 8; // 8-bit grayscale
  d[9] = 0;
  return pngChunk('IHDR', d);
}

function makeSolidScanlines(width, height, value, compression) {
  const row = Buffer.alloc(1 + width, value);
  row[0] = 0; // PNG filter type 0 (None)
  return deflateSync(Buffer.concat(Array.from({ length: height }, () => row)), compression);
}

function makeFcTl(seq, width, height) {
  const d = Buffer.alloc(26);
  d.writeUInt32BE(seq, 0);
  d.writeUInt32BE(width, 4);
  d.writeUInt32BE(height, 8);
  d.writeUInt16BE(1, 20); // delay_num
  d.writeUInt16BE(10, 22); // delay_den
  return pngChunk('fcTL', d);
}

function makeTwoFrameApng(width = 1800, height = 100) {
  const acTl = Buffer.alloc(8);
  acTl.writeUInt32BE(2, 0); // num_frames = 2, num_plays = 0
  const fdatSeq = Buffer.alloc(4);
  fdatSeq.writeUInt32BE(2, 0);
  return Buffer.concat([
    PNG_SIG,
    makeIhdr(width, height),
    pngChunk('acTL', acTl),
    makeFcTl(0, width, height),
    pngChunk('IDAT', makeSolidScanlines(width, height, 0x00)),
    makeFcTl(1, width, height),
    pngChunk('fdAT', Buffer.concat([fdatSeq, makeSolidScanlines(width, height, 0xff)])),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeFlatPng(width = 2880, height = 1800, compression) {
  return Buffer.concat([
    PNG_SIG,
    makeIhdr(width, height),
    pngChunk('IDAT', makeSolidScanlines(width, height, 0x20, compression)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function listPngChunkTypes(buf) {
  assert.ok(buf.subarray(0, 8).equals(PNG_SIG), 'valid PNG signature');
  const types = [];
  for (let off = 8; off < buf.length; ) {
    assert.ok(off + 12 <= buf.length, 'complete chunk header');
    const len = buf.readUInt32BE(off);
    assert.ok(off + 12 + len <= buf.length, 'complete chunk payload');
    types.push(buf.subarray(off + 4, off + 8).toString('ascii'));
    off += 12 + len;
  }
  return types;
}

function assertRawPngPassthrough(result, expectedBytes) {
  const imageBlocks = (result.content ?? []).filter((b) => b.type === 'image');
  assert.equal(imageBlocks.length, 1, 'emits exactly one MCP ImageContent block');
  assert.equal(imageBlocks[0].mimeType, 'image/png');
  const delivered = Buffer.from(imageBlocks[0].data, 'base64');
  assert.equal(delivered.length, expectedBytes.length, 'raw byte length preserved');
  assert.ok(delivered.equals(expectedBytes), 'raw image bytes passed through verbatim');

  const meta = result.structuredContent?.metadata;
  assert.equal(meta?.kind, 'image');
  assert.equal(meta?.mimeType, 'image/png');
  assert.equal(meta?.byteLength, expectedBytes.length);
  assert.equal('imageBlock' in (result.structuredContent ?? {}), false, 'no duplicated imageBlock in structuredContent');
  return delivered;
}

test('nue_mcp_fetch Direct preserves raw bytes and both frames of an HTTP 200 APNG', async () => {
  const apng = makeTwoFrameApng(1800, 100);
  const result = await fetchDirectImage('https://example.com/anim.png', {
    status: 200,
    headers: { 'content-type': 'image/png' },
    body: apng,
  });
  const delivered = assertRawPngPassthrough(result, apng);
  assert.deepEqual(listPngChunkTypes(delivered), ['IHDR', 'acTL', 'fcTL', 'IDAT', 'fcTL', 'fdAT', 'IEND']);
});

test('nue_mcp_fetch Direct passes 2880x1800 PNG through verbatim without downscaling or byte bloat', async () => {
  const png = makeFlatPng(2880, 1800);
  const result = await fetchDirectImage('https://example.com/desktop.png', {
    status: 200,
    headers: { 'content-type': 'image/png' },
    body: png,
  });
  const delivered = assertRawPngPassthrough(result, png);
  assert.deepEqual(listPngChunkTypes(delivered), ['IHDR', 'IDAT', 'IEND']);
});

test('Direct image base64 matches across native and portable encoders', async () => {
  const png = makeFlatPng(320, 240, { level: 0 });
  assert.ok(png.length > 2 * 0x8000);
  const expected = png.toString('base64');
  const url = 'https://example.com/large.png';
  const imageResponse = { status: 200, headers: { 'content-type': 'image/png' } };
  const node = await fetchDirectImage(url, { ...imageResponse, body: png });
  assert.equal(node.content.find(block => block.type === 'image').data, expected);

  // Evaluate independent module copies so dispatch is selected on import.
  const savedBuffer = globalThis.Buffer;
  const nativeDescriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toBase64');
  const savedFetch = globalThis.fetch;
  try {
    globalThis.Buffer = undefined;
    const { fetchDirect: portable } = await import('../lib/reader-registry.mjs?portable-image-base64');
    Object.defineProperty(Uint8Array.prototype, 'toBase64', { configurable: true, value: undefined });
    const { fetchDirect: fallback } = await import('../lib/reader-registry.mjs?legacy-image-base64');
    if (nativeDescriptor) Object.defineProperty(Uint8Array.prototype, 'toBase64', nativeDescriptor);
    else delete Uint8Array.prototype.toBase64;
    globalThis.Buffer = savedBuffer;

    globalThis.fetch = async input => {
      assert.equal(String(input?.url ?? input), url);
      return new Response(png, imageResponse);
    };
    for (const read of [portable, fallback]) {
      const result = await read(url, undefined, true);
      assert.deepEqual(result.image, {
        data: expected, mimeType: 'image/png', byteLength: png.length, truncated: false,
      });
    }
  } finally {
    if (nativeDescriptor) Object.defineProperty(Uint8Array.prototype, 'toBase64', nativeDescriptor);
    else delete Uint8Array.prototype.toBase64;
    globalThis.Buffer = savedBuffer;
    globalThis.fetch = savedFetch;
  }
});
