const utf8 = new TextDecoder();
const rawTextTags = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noscript']);
const mediaParameters = /(?:^|;)\s*([^\s=;]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^;]*))/gu;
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

function decoderFor(label) {
  if (!label) return;
  try {
    return new TextDecoder(label);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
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

export function decodeDocumentText(bytes, contentType, mediaType) {
  let decoder;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) decoder = utf8;
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) decoder = decoderFor('utf-16le');
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) decoder = decoderFor('utf-16be');

  // JSON from HTTP services is UTF-8. Charset declarations apply to documents
  // and other text representations, with an HTML-specific metadata fallback.
  if (mediaType === 'application/json' || mediaType?.endsWith('+json')) decoder ??= utf8;
  decoder ??= decoderFor(charsetParameter(contentType));
  if (!decoder && (!mediaType || mediaType === 'text/html')) decoder = htmlDecoder(bytes, mediaType);
  decoder ??= utf8;
  return { text: decoder.decode(bytes), encoding: decoder.encoding };
}
