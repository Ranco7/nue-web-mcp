import { isStructuredJsonMediaType } from './direct-representation.mjs';
import { VendorError } from './util.mjs';

const utf8 = new TextDecoder();
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });
const rawTextTags = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noscript']);
const mediaParameters = /(?:^|;)\s*([^\s=;]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^;]*))/gu;
const xmlEncodingDecl = /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.[0-9]+"|'1\.[0-9]+')[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"([^"]+)"|'([^']+)')/u;
const utf8Labels = new Set([
  'utf-8', 'utf8', 'csutf8', 'unicode-1-1-utf-8', 'unicode11utf8', 'unicode20utf8', 'x-unicode20utf8',
]);

function charsetParameter(value) {
  for (const [, name, quoted, single, bare] of value.matchAll(mediaParameters)) {
    if (name.toLowerCase() === 'charset') return (quoted?.replace(/\\(.)/gu, '$1') ?? single ?? bare).trim();
  }
}

export function isUtf8Label(label) {
  return typeof label === 'string' && utf8Labels.has(label.replace(/^[ \t\n\f\r]+|[ \t\n\f\r]+$/gu, '').toLowerCase());
}

export function allowsStrictUtf8(contentType) {
  for (const [, name, quoted, single, bare] of contentType.matchAll(mediaParameters)) {
    if (name.toLowerCase() !== 'charset') continue;
    if (!isUtf8Label(quoted?.replace(/\\(.)/gu, '$1') ?? single ?? bare)) return false;
  }
  return true;
}

function decoderFor(label, fatal = false) {
  if (!label) return;
  try {
    const decoder = new TextDecoder(label, fatal ? { fatal: true } : undefined);
    return decoder.encoding === 'replacement' ? undefined : decoder;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}

/** Validate and canonicalize an explicit caller-supplied WHATWG charset label. */
export function canonicalEncoding(label) {
  if (typeof label !== 'string' || !label.trim())
    throw new VendorError('encoding must be a non-empty WHATWG charset label', { code: 'BAD_REQUEST' });
  const decoder = decoderFor(label.trim());
  if (!decoder || decoder.encoding === 'x-user-defined')
    throw new VendorError(`Unsupported encoding "${label.trim()}"; pass a valid WHATWG charset label such as "utf-8", "shift_jis", "gb18030", or "windows-1252"`, { code: 'BAD_REQUEST' });
  return decoder.encoding;
}

function htmlDecoder(bytes, mediaType) {
  // HTML authors must place encoding declarations in the first 1024 bytes.
  const head = utf8.decode(bytes.subarray(0, 1024));
  if (!mediaType && !/^\s*<(?:!doctype\s+html\b|(?:html|head|meta)\b)/iu.test(head)) return;
  const tags = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][\w:-]*)(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/giu;
  const attributes = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  let rawText;
  for (const [, slash, name, raw] of head.matchAll(tags)) {
    const tag = name?.toLowerCase();
    if (rawText) {
      if (slash && tag === rawText) rawText = undefined;
      continue;
    }
    if (slash || !tag) continue;
    if (rawTextTags.has(tag)) {
      rawText = tag;
      continue;
    }
    if (tag !== 'meta') continue;
    const values = new Map();
    for (const [, key, quoted, single, bare] of raw.matchAll(attributes)) {
      const attr = key.toLowerCase();
      if (!values.has(attr)) values.set(attr, quoted ?? single ?? bare ?? '');
    }
    const pragma = values.get('http-equiv')?.trim().toLowerCase() === 'content-type';
    const label = values.get('charset') ?? (pragma ? charsetParameter(values.get('content') ?? '') : undefined);
    if (label?.trim().toLowerCase() === 'x-user-defined') return decoderFor('windows-1252');
    const decoder = decoderFor(label);
    if (!decoder) continue;
    return decoder.encoding.startsWith('utf-16') ? utf8 : decoder;
  }
}

function xmlDecoder(bytes, mediaType) {
  if (mediaType !== 'application/xml' && mediaType !== 'text/xml' && !mediaType?.endsWith('+xml')) return;
  const match = xmlEncodingDecl.exec(utf8.decode(bytes.subarray(0, 256)));
  if (!match) return;
  const decoder = decoderFor(match[1] ?? match[2]);
  if (!decoder || decoder.encoding.startsWith('utf-16')) return;
  return decoder;
}

function countReplacements(text) {
  let count = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0xfffd) count++;
  return count;
}

function decodeStrictOrWarn(bytes, encoding, source, partial) {
  const fatal = encoding === 'utf-8' ? utf8Fatal : decoderFor(encoding, true);
  if (fatal) {
    try {
      return { text: fatal.decode(bytes), encoding };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  const lossy = encoding === 'utf-8' ? utf8 : decoderFor(encoding);
  const text = lossy.decode(bytes);
  const n = countReplacements(text);
  const chars = `${n} replacement character${n === 1 ? '' : 's'}`;
  const partialNote = partial ? ' (partial HTTP slices can also split multi-byte characters)' : '';
  if (source === 'default') {
    return {
      text,
      encoding: undefined,
      encodingWarning: `Response declared no charset and is not valid UTF-8 (${chars}); decoded lossily${partialNote}. Retry with an explicit encoding (for example, "shift_jis" or "windows-1252") if the source uses a legacy charset.`,
    };
  }
  if (source === 'override') {
    return {
      text,
      encoding,
      encodingWarning: `Response bytes are not valid ${encoding} (${chars}); decoded lossily${partialNote}.`,
    };
  }
  return {
    text,
    encoding,
    encodingWarning: `Response declared ${encoding} but contains invalid byte sequences (${chars}); decoded lossily${partialNote}. Retry with an explicit encoding if mislabelled.`,
  };
}

export function decodeDocumentText(bytes, contentType, mediaType, options = {}) {
  if (options.encoding !== undefined) {
    return decodeStrictOrWarn(bytes, canonicalEncoding(options.encoding), 'override', Boolean(options.partial));
  }
  let decoder;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) decoder = utf8;
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) decoder = decoderFor('utf-16le');
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) decoder = decoderFor('utf-16be');

  // JSON from HTTP services is UTF-8. Charset declarations apply to documents
  // and other text representations, with HTML/XML metadata fallbacks.
  if (isStructuredJsonMediaType(mediaType)) decoder ??= utf8;
  decoder ??= decoderFor(charsetParameter(contentType));
  if (!decoder && (!mediaType || mediaType === 'text/html')) decoder = htmlDecoder(bytes, mediaType);
  if (!decoder) decoder = xmlDecoder(bytes, mediaType);

  if (!decoder) return decodeStrictOrWarn(bytes, 'utf-8', 'default', Boolean(options.partial));
  return decodeStrictOrWarn(bytes, decoder.encoding, 'declared', Boolean(options.partial));
}
