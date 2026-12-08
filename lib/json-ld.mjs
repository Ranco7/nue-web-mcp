import { jsonMembers } from './local-extraction.mjs';
import { VendorError } from './util.mjs';

const MAX_BLOCKS = 24;
const MAX_BLOCK_CHARS = 160000;
const MAX_TOTAL_CHARS = 512000;
const schemaName = value => value.replace(/^https?:\/\/schema\.org\//iu, '');

function* inlineBlocks(html) {
  const tokens = /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noscript)(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)(<\/\1\s*>|$)|<(\/?)([a-z][\w:-]*)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/dgiu;
  const attributes = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  let templates = 0;
  for (const match of html.matchAll(tokens)) {
    if (match[6]?.toLowerCase() === 'template') {
      templates = match[5] ? Math.max(0, templates - 1) : templates + 1;
      continue;
    }
    if (templates || match[1]?.toLowerCase() !== 'script' || !match[4]) continue;
    let type;
    for (const [, key, quoted, single, bare] of match[2].matchAll(attributes)) {
      if (key.toLowerCase() === 'type') {
        type = (quoted ?? single ?? bare ?? '').trim().toLowerCase();
        break;
      }
    }
    if (type === 'application/ld+json') yield { raw: match[3], offset: match.indices[3][0] };
  }
}

function* arrayObjects(text, base) {
  const tokens = /"(?:\\[\s\S]|[^"\\])*"|[\[\]{}]/gu;
  let depth = 0, start;
  for (const { 0: token, index } of text.matchAll(tokens)) {
    if (token === '[' || token === '{') {
      if (depth === 1 && token === '{') start = index;
      depth++;
    } else if (token === ']' || token === '}') {
      if (depth === 2 && token === '}' && start !== undefined) {
        const raw = text.slice(start, index + 1);
        yield { raw, value: JSON.parse(raw), offset: base + start };
        start = undefined;
      }
      depth--;
    }
  }
}

function* records(raw, value, offset) {
  if (!value || typeof value !== 'object') return;
  const roots = Array.isArray(value) ? arrayObjects(raw, offset) : [{ raw, value, offset }];
  for (const root of roots) {
    yield root;
    if (Array.isArray(root.value['@graph'])) {
      const graph = jsonMembers(root.raw).get('@graph');
      if (graph) yield* arrayObjects(graph.quote, root.offset + graph.at);
    }
  }
}

export function selectJsonLd(text, mediaType, selector) {
  const document = mediaType === 'application/ld+json';
  if (!document && mediaType && !['text/html', 'application/xhtml+xml'].includes(mediaType))
    throw new VendorError('JSON-LD selection requires an HTML or JSON-LD response', { code: 'UNSUPPORTED' });

  const blocks = document ? [{ raw: text, offset: 0 }] : inlineBlocks(text);
  const type = schemaName(selector.type);
  let count = 0, total = 0, selected;
  for (const block of blocks) {
    total += block.raw.length;
    if (++count > MAX_BLOCKS || block.raw.length > MAX_BLOCK_CHARS || total > MAX_TOTAL_CHARS)
      throw new VendorError('JSON-LD blocks exceed the local selection budget', { code: 'TOO_LARGE' });
    const raw = block.raw.trim();
    let value;
    try { value = JSON.parse(raw); } catch { continue; }
    const start = block.offset + block.raw.length - block.raw.trimStart().length;
    for (const node of records(raw, value, start)) {
      const types = Array.isArray(node.value['@type']) ? node.value['@type'] : [node.value['@type']];
      if (!types.some(value => typeof value === 'string' && schemaName(value) === type)) continue;
      const ids = [node.value['@id'], node.value.url].filter(value => typeof value === 'string');
      if (selector.id !== undefined && !ids.includes(selector.id)) continue;
      if (selected && selected.text !== node.raw)
        throw new VendorError(selector.id === undefined
          ? 'Multiple JSON-LD entities match this type. Specify an exact id.'
          : 'Multiple JSON-LD entities match this type and id', { code: 'AMBIGUOUS' });
      selected ??= {
        text: node.raw,
        source: { type, id: ids[0], start: node.offset, end: node.offset + node.raw.length },
      };
    }
  }
  if (!selected) throw new VendorError('Requested JSON-LD entity was not found', { code: 'NOT_FOUND' });
  return selected;
}
