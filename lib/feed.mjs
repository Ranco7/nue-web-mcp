import { SaxesParser } from 'saxes';
import { htmlToText } from './html-extraction.mjs';
import { isUtf8Label } from './text-encoding.mjs';
import { oneLine, throwIfAborted, VendorError } from './util.mjs';

const ATOM = 'http://www.w3.org/2005/Atom';
const RSS1 = 'http://purl.org/rss/1.0/';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const DC = 'http://purl.org/dc/elements/1.1/';
const DCTERMS = 'http://purl.org/dc/terms/';
const XML = 'http://www.w3.org/XML/1998/namespace';
const MAX_ENTRIES = 2000;
const MAX_FIELD_CHARS = 4096;
export const MAX_FEED_BYTES = 2 * 1024 * 1024;
export const DEFERRED_PUBLISHED = Symbol('dcterms:issued fallback published');

const W3CDTF = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?)?)?$/u;

function isW3cDtf(value) {
  const match = W3CDTF.exec(value);
  if (!match) return false;
  const [, year, month, day] = match;
  if (month !== undefined && (+month < 1 || +month > 12)) return false;
  if (day === undefined) return true;
  const check = new Date(0);
  check.setUTCFullYear(+year, +month - 1, +day);
  return check.getUTCFullYear() === +year && check.getUTCMonth() === +month - 1 && check.getUTCDate() === +day;
}

const expectedFeed = () => new VendorError('Expected an RSS or Atom feed', { code: 'INVALID_RESPONSE' });
const named = (tag, uri, local) => tag.uri === uri && tag.local === local;

function hasXmlStart(bytes) {
  let i = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
  if (i >= bytes.length || bytes[i] !== 0x3c) return false;
  return bytes[i + 1] !== 0x21 || (bytes[i + 2] === 0x2d && bytes[i + 3] === 0x2d);
}

export function parseFeed(source, url, signal, { utf8Only = false } = {}) {
  const bytes = source instanceof Uint8Array ? source : undefined;
  if (bytes && !hasXmlStart(bytes))
    throw expectedFeed();
  const origin = new URL(url).origin;
  const entries = [], path = [], bases = [];
  const parser = new SaxesParser({ xmlns: true });
  let atom, rss1, entryNamespace, entryDepth, entry, entryId, entryIssued, field, count = 0, truncated = false;

  function rdfId(tag, local) {
    // The RSS 1.0 spec also spells resource without a prefix on an rdf:li.
    const raw = Object.values(tag.attributes).find(a => a.uri === RDF && a.local === local)?.value
      ?? (local === 'resource' ? tag.attributes.resource?.value : undefined);
    if (raw === undefined) return;
    if (raw.length <= MAX_FIELD_CHARS) {
      // Absolute RDF identifiers compare as strings; never use them as article URLs.
      if (/^[a-z][a-z0-9+.-]*:/iu.test(raw)) return raw;
      const base = bases.at(-1);
      if (!URL.canParse(raw, base)) return;
      const id = new URL(raw, base).href;
      if (id.length <= MAX_FIELD_CHARS) return id;
    }
    truncated = true;
  }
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
      atom = named(tag, ATOM, 'feed');
      if (named(tag, RDF, 'RDF')) rss1 = { members: [], items: new Map() };
      else if (!atom && !named(tag, '', 'rss')) throw expectedFeed();
      entryNamespace = atom ? ATOM : rss1 ? RSS1 : '';
      entryDepth = atom || rss1 ? 2 : 3;
      return;
    }
    if (rss1 && depth === 4 && named(tag, RDF, 'Seq') &&
        named(path[1], RSS1, 'channel') && named(path[2], RSS1, 'items')) {
      if (rss1.sequence) throw expectedFeed();
      rss1.sequence = tag;
    }
    if (rss1 && depth === 5 && path[3] === rss1.sequence && named(tag, RDF, 'li')) {
      if (rss1.members.length >= MAX_ENTRIES) truncated = true;
      else {
        const id = rdfId(tag, 'resource');
        if (id !== undefined) rss1.members.push(id);
      }
    }
    if (depth === entryDepth) {
      if (named(tag, entryNamespace, atom ? 'entry' : 'item') &&
          (depth === 2 || named(path[1], '', 'channel'))) {
        if (++count > MAX_ENTRIES) truncated = true;
        else if (!rss1) {
          entry = {};
          entryIssued = undefined;
        } else {
          entryId = rdfId(tag, 'about');
          if (entryId !== undefined) {
            entry = {};
            entryIssued = undefined;
          }
        }
      }
      return;
    }
    if (!entry) return;
    if (depth !== entryDepth + 1) {
      if (field && (field.key === 'date' || field.key === 'issued') && depth > entryDepth + 1)
        field.nested = true;
      return;
    }
    if (tag.uri === DC || tag.uri === DCTERMS) {
      const dcKey = tag.local === 'date' ? 'date'
        : tag.uri === DCTERMS && tag.local === 'issued' ? 'issued' : undefined;
      if (!dcKey || (dcKey === 'issued' ? entryIssued : entry.date)) return;
      field = { key: dcKey, text: '', html: false, xhtml: false };
      return;
    }
    if (tag.uri !== entryNamespace) return;
    if (atom && tag.local === 'link') {
      const rel = tag.attributes.rel?.value ?? 'alternate';
      const type = tag.attributes.type?.value?.toLowerCase();
      if (rel === 'alternate' && (!type || type === 'text/html' || type === 'application/xhtml+xml'))
        assignLink(tag.attributes.href?.value, bases.at(-1));
      return;
    }
    const key = atom ? { title: 'title', summary: 'description', published: 'published', updated: 'updated' }[tag.local]
      : { title: 'title', description: 'description', pubDate: 'published', link: 'link' }[tag.local];
    if (typeof key !== 'string' || entry[key] || (rss1 && key === 'published')) return;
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
      } else if (field.key === 'date' || field.key === 'issued') {
        if (!field.cut && !field.nested && isW3cDtf(value)) {
          if (field.key === 'issued') entryIssued = value;
          else entry.date = value;
        }
      } else if (value && (!field.cut || ['title', 'description'].includes(field.key))) {
        entry[field.key] = oneLine(field.html ? htmlToText(value, url).text : value);
      }
      field = undefined;
    }
    if (entry && depth === entryDepth) {
      if (!entry.published && entryIssued) {
        entry.published = entryIssued;
        entry[DEFERRED_PUBLISHED] = true;
      }
      if (entry.published || entry.updated) delete entry.date;
      if (rss1) {
        // Repeated rdf:about cannot identify one unambiguous item.
        rss1.items.set(entryId, rss1.items.has(entryId) || !entry.url ? undefined : entry);
      } else if (entry.url) entries.push(entry);
      entry = undefined;
      entryIssued = undefined;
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
    if (rss1) {
      if (!rss1.sequence) throw expectedFeed();
      for (const id of rss1.members) {
        const item = rss1.items.get(id);
        if (item) entries.push(item);
      }
    }
    return { entries, truncated };
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof VendorError) throw error;
    throw new VendorError('Invalid XML feed', { code: 'INVALID_RESPONSE', cause: error });
  }
}
