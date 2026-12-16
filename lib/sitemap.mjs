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

const xmlDeclRx = /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"(?:UTF-8|utf-8)"|'(?:UTF-8|utf-8)'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/;

function isXmlSpace(c) {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

function isXmlNameStartAscii(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isXmlNameCharAscii(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45 || c === 46 || c === 95;
}

function isValidXmlChar(c) {
  return (c >= 0x20 && c < 0xfffe) || c === 9 || c === 10 || c === 13;
}

const xmlInvalidCharRx = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/;

// Strict fast-path for canonical XML sitemaps without comments, CDATA, DOCTYPE,
// nested tags inside entries, or non-&amp; entities. Returns null on any
// unfamiliar or malformed construct so SaxesParser handles validation & errors.
function tryFastXmlSitemap(text) {
  const len = text.length;
  if (len === 0 || text.includes('<!') || text.includes(']]>') || xmlInvalidCharRx.test(text)) return null;
  const hasAmpOrCr = text.includes('&') || text.includes('\r');
  let pos = 0;
  if (text.charCodeAt(0) === 60 && text.charCodeAt(1) === 63) {
    const m = xmlDeclRx.exec(text);
    if (!m) return null;
    pos = m[0].length;
  }
  while (pos < len && isXmlSpace(text.charCodeAt(pos))) pos++;
  if (pos >= len || text.charCodeAt(pos) !== 60) return null;
  pos++;
  let isIndex, rootName, entryName;
  if (text.startsWith('urlset', pos)) {
    isIndex = false;
    rootName = 'urlset';
    entryName = 'url';
    pos += 6;
  } else if (text.startsWith('sitemapindex', pos)) {
    isIndex = true;
    rootName = 'sitemapindex';
    entryName = 'sitemap';
    pos += 12;
  } else {
    return null;
  }
  const afterRoot = text.charCodeAt(pos);
  if (afterRoot !== 62 && afterRoot !== 47 && !isXmlSpace(afterRoot)) return null;

  // Parse root attributes strictly (XML 1.0 + Namespaces 1.0).
  let seenAttrs, declaredPrefixes, usedPrefixes;
  while (pos < len) {
    const wsStart = pos;
    while (pos < len && isXmlSpace(text.charCodeAt(pos))) pos++;
    const c = text.charCodeAt(pos);
    if (c === 62) { // '>'
      pos++;
      break;
    }
    if (c === 47 && text.charCodeAt(pos + 1) === 62) { // '/>'
      pos += 2;
      if (usedPrefixes) {
        for (const p of usedPrefixes) {
          if (!declaredPrefixes || !declaredPrefixes.has(p)) return null;
        }
      }
      while (pos < len && isXmlSpace(text.charCodeAt(pos))) pos++;
      return pos === len ? { index: isIndex, locations: [], truncated: false } : null;
    }
    if (pos === wsStart) return null; // missing whitespace before attribute
    const nameStart = pos;
    let colonPos = -1;
    if (!isXmlNameStartAscii(c)) return null;
    pos++;
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (isXmlNameCharAscii(ch)) {
        pos++;
      } else if (ch === 58 && colonPos < 0) { // ':'
        colonPos = pos;
        pos++;
        if (pos >= len || !isXmlNameStartAscii(text.charCodeAt(pos))) return null;
        pos++;
      } else {
        break;
      }
    }
    const attrName = text.slice(nameStart, pos);
    seenAttrs ??= new Set();
    if (seenAttrs.has(attrName)) return null;
    seenAttrs.add(attrName);
    while (pos < len && isXmlSpace(text.charCodeAt(pos))) pos++;
    if (text.charCodeAt(pos) !== 61) return null; // '='
    pos++;
    while (pos < len && isXmlSpace(text.charCodeAt(pos))) pos++;
    const quote = text.charCodeAt(pos);
    if (quote !== 34 && quote !== 39) return null;
    pos++;
    const valStart = pos;
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === quote) break;
      if (ch === 60 || ch === 38) return null;
      pos++;
    }
    if (pos >= len) return null;
    const valEnd = pos;
    pos++; // consume closing quote
    if (colonPos >= 0) {
      const prefix = text.slice(nameStart, colonPos);
      if (prefix === 'xmlns') {
        const bound = text.slice(colonPos + 1, nameStart + attrName.length);
        if (bound === 'xmlns' || bound === 'xml' || valEnd === valStart) return null;
        const uri = text.slice(valStart, valEnd);
        if (uri === 'http://www.w3.org/2000/xmlns/' || uri === 'http://www.w3.org/XML/1998/namespace') return null;
        declaredPrefixes ??= new Set(['xml']);
        declaredPrefixes.add(bound);
      } else if (prefix !== 'xml') {
        usedPrefixes ??= [];
        usedPrefixes.push(prefix);
        if (usedPrefixes.length > 1) return null;
      }
    } else if (attrName === 'xmlns') {
      const uri = text.slice(valStart, valEnd);
      if (uri === 'http://www.w3.org/2000/xmlns/' || uri === 'http://www.w3.org/XML/1998/namespace') return null;
    }
  }
  if (usedPrefixes) {
    for (const p of usedPrefixes) {
      if (!declaredPrefixes || !declaredPrefixes.has(p)) return null;
    }
  }

  const locations = [];
  const entryLen = entryName.length;
  const rootLen = rootName.length;
  let count = 0;
  let truncated = false;

  for (;;) {
    let ch = text.charCodeAt(pos);
    if (ch <= 32) {
      while (pos < len && isXmlSpace(text.charCodeAt(pos))) pos++;
      ch = text.charCodeAt(pos);
    }
    // Ultra-fast common path: <url><loc>URL</loc></url> with no & or \r.
    if (!isIndex && !hasAmpOrCr && ch === 60 &&
        text.charCodeAt(pos + 1) === 117 && text.charCodeAt(pos + 2) === 114 &&
        text.charCodeAt(pos + 3) === 108 && text.charCodeAt(pos + 4) === 62 &&
        text.charCodeAt(pos + 5) === 60 && text.charCodeAt(pos + 6) === 108 &&
        text.charCodeAt(pos + 7) === 111 && text.charCodeAt(pos + 8) === 99 &&
        text.charCodeAt(pos + 9) === 62) {
      const contentStart = pos + 10;
      const closeLt = text.indexOf('<', contentStart);
      if (closeLt >= contentStart &&
          text.charCodeAt(closeLt + 1) === 47 && text.charCodeAt(closeLt + 2) === 108 &&
          text.charCodeAt(closeLt + 3) === 111 && text.charCodeAt(closeLt + 4) === 99 &&
          text.charCodeAt(closeLt + 5) === 62 &&
          text.charCodeAt(closeLt + 6) === 60 && text.charCodeAt(closeLt + 7) === 47 &&
          text.charCodeAt(closeLt + 8) === 117 && text.charCodeAt(closeLt + 9) === 114 &&
          text.charCodeAt(closeLt + 10) === 108 && text.charCodeAt(closeLt + 11) === 62) {
        if (++count > MAX_ENTRIES) {
          truncated = true;
        } else {
          const rawLen = closeLt - contentStart;
          if (rawLen > MAX_LOCATION_CHARS) {
            truncated = true;
          } else if (rawLen > 0) {
            const firstC = text.charCodeAt(contentStart);
            const lastC = text.charCodeAt(closeLt - 1);
            if (firstC > 32 && firstC < 127 && lastC > 32 && lastC < 127) {
              locations.push(text.slice(contentStart, closeLt));
            } else {
              const trimmed = text.slice(contentStart, closeLt).trim();
              if (trimmed.length > 0) locations.push(trimmed);
            }
          }
        }
        pos = closeLt + 12;
        continue;
      }
    }

    if (pos >= len || ch !== 60) return null;
    if (text.charCodeAt(pos + 1) === 47) { // '</'
      pos += 2;
      if (!text.startsWith(rootName, pos)) return null;
      pos += rootLen;
      while (pos < len && isXmlSpace(text.charCodeAt(pos))) pos++;
      if (text.charCodeAt(pos) !== 62) return null;
      pos++;
      while (pos < len && isXmlSpace(text.charCodeAt(pos))) pos++;
      return pos === len ? { index: isIndex, locations, truncated } : null;
    }
    pos++;
    if (!text.startsWith(entryName, pos)) return null;
    pos += entryLen;
    let c = text.charCodeAt(pos);
    if (c !== 62) {
      if (c === 47 && text.charCodeAt(pos + 1) === 62) {
        pos += 2;
        if (++count > MAX_ENTRIES) truncated = true;
        continue;
      }
      if (!isXmlSpace(c)) return null;
      while (pos < len && isXmlSpace(text.charCodeAt(pos))) pos++;
      c = text.charCodeAt(pos);
      if (c === 47 && text.charCodeAt(pos + 1) === 62) {
        pos += 2;
        if (++count > MAX_ENTRIES) truncated = true;
        continue;
      }
      if (c !== 62) return null;
    }
    pos++; // consume '>'
    if (++count > MAX_ENTRIES) truncated = true;
    let entry = true;

    // Parse children of <url> or <sitemap>.
    for (;;) {
      while (pos < len && isXmlSpace(text.charCodeAt(pos))) pos++;
      if (pos >= len || text.charCodeAt(pos) !== 60) return null;
      if (text.charCodeAt(pos + 1) === 47) { // '</'
        pos += 2;
        if (!text.startsWith(entryName, pos)) return null;
        pos += entryLen;
        while (pos < len && isXmlSpace(text.charCodeAt(pos))) pos++;
        if (text.charCodeAt(pos) !== 62) return null;
        pos++;
        break;
      }
      pos++;
      const tagStart = pos;
      if (!isXmlNameStartAscii(text.charCodeAt(pos))) return null;
      pos++;
      while (pos < len && isXmlNameCharAscii(text.charCodeAt(pos))) pos++;
      const tagLen = pos - tagStart;
      const isLoc = tagLen === 3 && text.charCodeAt(tagStart) === 108 && text.charCodeAt(tagStart + 1) === 111 && text.charCodeAt(tagStart + 2) === 99;
      c = text.charCodeAt(pos);
      if (c !== 62) {
        if (c === 47 && text.charCodeAt(pos + 1) === 62) {
          pos += 2;
          if (isLoc && entry && count <= MAX_ENTRIES) entry = false;
          continue;
        }
        if (!isXmlSpace(c)) return null;
        while (pos < len && isXmlSpace(text.charCodeAt(pos))) pos++;
        c = text.charCodeAt(pos);
        if (c === 47 && text.charCodeAt(pos + 1) === 62) {
          pos += 2;
          if (isLoc && entry && count <= MAX_ENTRIES) entry = false;
          continue;
        }
        if (c !== 62) return null;
      }
      pos++; // consume '>'
      const contentStart = pos;
      const closeLt = text.indexOf('<', contentStart);
      if (closeLt < 0 || text.charCodeAt(closeLt + 1) !== 47) return null;
      const closeNameStart = closeLt + 2;
      if (closeNameStart + tagLen >= len) return null;
      for (let i = 0; i < tagLen; i++) {
        if (text.charCodeAt(closeNameStart + i) !== text.charCodeAt(tagStart + i)) return null;
      }
      let closeEnd = closeNameStart + tagLen;
      while (closeEnd < len && isXmlSpace(text.charCodeAt(closeEnd))) closeEnd++;
      if (text.charCodeAt(closeEnd) !== 62) return null;

      const capture = isLoc && entry && count <= MAX_ENTRIES;
      let ampCount = 0;
      if (hasAmpOrCr) {
        for (let i = contentStart; i < closeLt; i++) {
          const ch2 = text.charCodeAt(i);
          if (ch2 === 13) {
            if (capture) return null; // let SaxesParser normalize CR inside <loc>
          } else if (ch2 === 38) { // '&'
            if (text.charCodeAt(i + 1) === 97 && text.charCodeAt(i + 2) === 109 &&
                text.charCodeAt(i + 3) === 112 && text.charCodeAt(i + 4) === 59) {
              ampCount++;
              i += 4;
            } else {
              return null;
            }
          }
        }
      }

      if (capture) {
        entry = false;
        const decodedLen = (closeLt - contentStart) - ampCount * 4;
        if (decodedLen > MAX_LOCATION_CHARS) {
          truncated = true;
        } else if (decodedLen > 0) {
          if (ampCount === 0) {
            const firstC = text.charCodeAt(contentStart);
            const lastC = text.charCodeAt(closeLt - 1);
            if (firstC > 32 && firstC < 127 && lastC > 32 && lastC < 127) {
              locations.push(text.slice(contentStart, closeLt));
            } else {
              const trimmed = text.slice(contentStart, closeLt).trim();
              if (trimmed.length > 0) locations.push(trimmed);
            }
          } else {
            const trimmed = text.slice(contentStart, closeLt).replaceAll('&amp;', '&').trim();
            if (trimmed.length > 0) locations.push(trimmed);
          }
        }
      }
      pos = closeEnd + 1;
    }
  }
}

export async function parseSitemap(bytes, signal, { allowText = false } = {}) {
  throwIfAborted(signal);
  const compressed = bytes[0] === 0x1f && bytes[1] === 0x8b;
  const xmlError = error => error instanceof VendorError ? error :
    new VendorError('Invalid XML sitemap', { code: 'INVALID_RESPONSE', cause: error });

  if (!compressed && bytes.byteLength <= MAX_SITEMAP_BYTES) {
    let decoded;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (error) {
      if (!allowText) throw xmlError(error);
      // With allowText, invalid UTF-8 in a later 64 KiB chunk after a non-XML
      // first chunk must still surface the XML rejection error.
    }
    if (decoded !== undefined) {
      throwIfAborted(signal);
      const fast = tryFastXmlSitemap(decoded);
      if (fast !== null) return fast;
      // Synchronous fallback without ReadableStream overhead.
      let parser = xmlSitemap(), detect = allowText, legacyError;
      const writeChunk = chunk => {
        if (detect) {
          const first = /[^ \t\r\n]/u.exec(chunk);
          if (first) {
            detect = false;
            if (first[0] !== '<') {
              try {
                parser.write(chunk);
                return;
              } catch (error) {
                legacyError = xmlError(error);
              }
              parser = textSitemap();
              chunk = chunk.slice(first.index);
            }
          }
        }
        parser.write(chunk);
      };
      try {
        writeChunk(decoded);
        throwIfAborted(signal);
        const result = parser.close();
        return legacyError ? { ...result, xmlWarning: legacyError.message } : result;
      } catch (error) {
        throwIfAborted(signal);
        throw legacyError ?? xmlError(error);
      }
    }
  }

  let parser = xmlSitemap(), detect = allowText, legacyError;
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
