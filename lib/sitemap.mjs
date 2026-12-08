import { SaxesParser } from 'saxes';
import { VendorError, throwIfAborted } from './util.mjs';

export const MAX_SITEMAP_BYTES = 12 * 1024 * 1024;
const MAX_ENTRIES = 50000;
const MAX_LOCATION_CHARS = 2048;

export async function parseSitemap(bytes, signal) {
  const parser = new SaxesParser({ xmlns: true });
  const locations = [];
  let depth = 0, count = 0;
  let namespace, entryName, location;
  let entry = false, truncated = false;
  parser.on('doctype', () => {
    throw new VendorError('Sitemap XML has a document type declaration', { code: 'INVALID_RESPONSE' });
  });
  parser.on('opentag', tag => {
    depth++;
    if (depth > 64) throw new VendorError('Sitemap XML exceeds 64 nested elements', { code: 'TOO_LARGE' });
    if (depth === 1) {
      namespace = tag.uri;
      if (tag.local === 'sitemapindex') entryName = 'sitemap';
      else if (tag.local === 'urlset') entryName = 'url';
      else throw new VendorError('Expected a sitemap index or URL set', { code: 'INVALID_RESPONSE' });
    } else if (depth === 2) {
      entry = tag.local === entryName && tag.uri === namespace;
      if (entry && ++count > MAX_ENTRIES) truncated = true;
    } else if (depth === 3 && entry && count <= MAX_ENTRIES && tag.local === 'loc' && tag.uri === namespace) {
      location = '';
      entry = false;
    } else if (depth > 3 && location !== undefined) {
      location = null;
    }
  });
  const append = text => {
    if (typeof location !== 'string') return;
    if (location.length + text.length > MAX_LOCATION_CHARS) {
      location = null;
      truncated = true;
    } else location += text;
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    if (depth === 3) {
      const value = location?.trim();
      if (value) locations.push(value);
      location = undefined;
    }
    if (depth === 2) entry = false;
    depth--;
  });

  const compressed = bytes[0] === 0x1f && bytes[1] === 0x8b;
  let offset = 0;
  const input = new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      const end = Math.min(offset + 64 * 1024, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
  const stream = compressed ? input.pipeThrough(new DecompressionStream('gzip'), { signal }) : input;
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0;
  try {
    for (;;) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_SITEMAP_BYTES)
        throw new VendorError(`Sitemap decompression response exceeds ${MAX_SITEMAP_BYTES} bytes`, { code: 'TOO_LARGE' });
      parser.write(decoder.decode(value, { stream: true }));
    }
    throwIfAborted(signal);
    parser.write(decoder.decode()).close();
    return { index: entryName === 'sitemap', locations, truncated };
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof VendorError) throw error;
    throw new VendorError('Invalid XML sitemap', { code: 'INVALID_RESPONSE', cause: error });
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
