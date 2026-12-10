import { SaxesParser } from 'saxes';
import { VendorError, throwIfAborted } from './util.mjs';

export const MAX_SITEMAP_BYTES = 12 * 1024 * 1024;
const MAX_ENTRIES = 50000;
const MAX_LOCATION_CHARS = 2048;

export function isAbsoluteSitemapUrl(value) {
  return /^https?:\/\/[^/\s?#]/iu.test(value) && !/[\x00-\x20\x7f\s]/u.test(value) && URL.canParse(value);
}

function xmlSitemap() {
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

  return {
    write: chunk => parser.write(chunk),
    close() {
      parser.close();
      return { index: entryName === 'sitemap', locations, truncated };
    },
  };
}

function textSitemap() {
  const locations = [];
  let tail = '', truncated = false;
  function checkLength(line) {
    // Allow the CR of a CRLF separator to arrive before its LF.
    if (line.length > MAX_LOCATION_CHARS + 1)
      throw new VendorError('Text sitemap line exceeds 2048 characters', { code: 'TOO_LARGE' });
  }
  function add(line) {
    checkLength(line);
    const value = line.trim();
    if (!value) return;
    if (value.length > MAX_LOCATION_CHARS)
      throw new VendorError('Text sitemap URL exceeds 2048 characters', { code: 'TOO_LARGE' });
    if (!isAbsoluteSitemapUrl(value))
      throw new VendorError('Expected one absolute HTTP(S) URL per line in the text sitemap', { code: 'INVALID_RESPONSE' });
    if (locations.length < MAX_ENTRIES) locations.push(value);
    else truncated = true;
  }
  return {
    write(chunk) {
      const lines = chunk.split('\n');
      if (lines.length === 1) tail += chunk;
      else {
        add(tail + lines[0]);
        for (let i = 1; i < lines.length - 1; i++) add(lines[i]);
        tail = lines.at(-1);
      }
      checkLength(tail);
    },
    close() {
      add(tail);
      return { index: false, locations, truncated, format: 'text' };
    },
  };
}

export async function parseSitemap(bytes, signal, { allowText = false } = {}) {
  let parser = xmlSitemap(), detect = allowText, legacyError;
  const xmlError = error => error instanceof VendorError ? error :
    new VendorError('Invalid XML sitemap', { code: 'INVALID_RESPONSE', cause: error });
  function write(chunk) {
    if (detect) {
      const first = /[^ \t\r\n]/u.exec(chunk);
      if (first) {
        detect = false;
        if (first[0] !== '<') {
          try {
            parser.write(chunk);
            return;
          } catch (error) {
            // Preserve the actual XML rejection before testing the optional
            // interpretation, using the same decoder and no extra body read.
            legacyError = xmlError(error);
          }
          parser = textSitemap();
          chunk = chunk.slice(first.index);
        }
      }
    }
    parser.write(chunk);
  }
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
      write(decoder.decode(value, { stream: true }));
    }
    throwIfAborted(signal);
    write(decoder.decode());
    const result = parser.close();
    return legacyError ? { ...result, xmlWarning: legacyError.message } : result;
  } catch (error) {
    throwIfAborted(signal);
    throw legacyError ?? xmlError(error);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
