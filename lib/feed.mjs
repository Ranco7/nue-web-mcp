import { SaxesParser } from 'saxes';
import { htmlToText } from './html-extraction.mjs';
import { isUtf8Label } from './text-encoding.mjs';
import { oneLine, throwIfAborted, VendorError } from './util.mjs';

const ATOM = 'http://www.w3.org/2005/Atom';
const XML = 'http://www.w3.org/XML/1998/namespace';
const MAX_ENTRIES = 2000;
const MAX_FIELD_CHARS = 4096;
export const MAX_FEED_BYTES = 2 * 1024 * 1024;

function hasXmlStart(bytes) {
  let i = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
  if (i >= bytes.length || bytes[i] !== 0x3c) return false;
  return bytes[i + 1] !== 0x21 || (bytes[i + 2] === 0x2d && bytes[i + 3] === 0x2d);
}

export function parseFeed(source, url, signal, { utf8Only = false } = {}) {
  const bytes = source instanceof Uint8Array ? source : undefined;
  if (bytes && !hasXmlStart(bytes))
    throw new VendorError('Expected an RSS or Atom feed', { code: 'INVALID_RESPONSE' });
  const origin = new URL(url).origin;
  const entries = [], path = [], bases = [];
  const parser = new SaxesParser({ xmlns: true });
  let atom, entryDepth, entry, field, count = 0, truncated = false;
  function assignLink(value, base) {
    if (entry.url || !value) return;
    if (value.length > MAX_FIELD_CHARS) {
      truncated = true;
      return;
    }
    if (!URL.canParse(value, base)) return;
    const target = new URL(value, base);
    if (target.origin === origin && !target.username && !target.password) entry.url = target.href;
  }
  if (utf8Only) {
    parser.on('xmldecl', ({ encoding }) => {
      if (encoding !== undefined && !isUtf8Label(encoding))
        throw new VendorError('Mislabelled feed must declare UTF-8 or omit the encoding', { code: 'INVALID_RESPONSE' });
    });
  }
  parser.on('doctype', () => {
    throw new VendorError('Feed XML has a document type declaration', { code: 'INVALID_RESPONSE' });
  });
  parser.on('opentag', tag => {
    path.push(tag);
    const depth = path.length;
    if (depth > 64) throw new VendorError('Feed XML exceeds 64 nested elements', { code: 'TOO_LARGE' });
    const base = depth === 1 ? url : bases.at(-1);
    const xmlBase = Object.values(tag.attributes).find(attr => attr.uri === XML && attr.local === 'base');
    bases.push(!xmlBase ? base : URL.canParse(xmlBase.value, base) ? new URL(xmlBase.value, base).href : undefined);

    if (depth === 1) {
      atom = tag.local === 'feed' && tag.uri === ATOM;
      if (!atom && (tag.local !== 'rss' || tag.uri))
        throw new VendorError('Expected an RSS or Atom feed', { code: 'INVALID_RESPONSE' });
      entryDepth = atom ? 2 : 3;
      return;
    }
    if (depth === entryDepth) {
      const parent = path[depth - 2];
      const isItem = atom ? tag.local === 'entry' && tag.uri === ATOM
        : tag.local === 'item' && !tag.uri && parent.local === 'channel' && !parent.uri;
      if (isItem) {
        if (++count > MAX_ENTRIES) truncated = true;
        else entry = {};
      }
      return;
    }
    if (!entry || depth !== entryDepth + 1 || tag.uri !== (atom ? ATOM : '')) return;
    if (atom && tag.local === 'link') {
      const rel = tag.attributes.rel?.value ?? 'alternate';
      const type = tag.attributes.type?.value?.toLowerCase();
      if (rel === 'alternate' && (!type || type === 'text/html' || type === 'application/xhtml+xml'))
        assignLink(tag.attributes.href?.value, bases.at(-1));
      return;
    }
    const key = atom ? { title: 'title', summary: 'description', published: 'published', updated: 'updated' }[tag.local]
      : { title: 'title', description: 'description', pubDate: 'published', link: 'link' }[tag.local];
    if (typeof key !== 'string' || entry[key]) return;
    const type = tag.attributes.type?.value;
    field = { key, text: '', html: atom ? type === 'html' : key === 'description', xhtml: atom && type === 'xhtml' };
  });
  const append = text => {
    if (!field || (path.length !== entryDepth + 1 && !field.xhtml)) return;
    const remaining = MAX_FIELD_CHARS - field.text.length;
    if (text.length > remaining) {
      truncated = true;
      field.cut = true;
    }
    field.text += text.slice(0, remaining);
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    const depth = path.length;
    if (field && depth === entryDepth + 1) {
      const value = field.text.trim();
      if (field.key === 'link') {
        if (!field.cut) assignLink(value, bases.at(-1));
      } else if (value && (!field.cut || ['title', 'description'].includes(field.key))) {
        entry[field.key] = oneLine(field.html ? htmlToText(value, url).text : value);
      }
      field = undefined;
    }
    if (entry && depth === entryDepth) {
      if (entry.url) entries.push(entry);
      entry = undefined;
    }
    path.pop();
    bases.pop();
  });
  try {
    if (bytes) {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      for (let at = 0, step = 4096; at < bytes.length; at += step, step = 65536) {
        throwIfAborted(signal);
        parser.write(decoder.decode(bytes.subarray(at, at + step), { stream: true }));
      }
      throwIfAborted(signal);
      const tail = decoder.decode();
      if (tail) parser.write(tail);
    } else {
      for (let at = 0; at < source.length; at += 65536) {
        throwIfAborted(signal);
        parser.write(source.slice(at, at + 65536));
      }
    }
    parser.close();
    return { entries, truncated };
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof VendorError) throw error;
    throw new VendorError('Invalid XML feed', { code: 'INVALID_RESPONSE', cause: error });
  }
}
