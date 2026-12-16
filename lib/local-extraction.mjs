import { z } from 'zod';
import { findPassages } from './passages.mjs';
import { queryTerms } from './query-terms.mjs';
import { localReleaseHeading } from './local-release-heading.mjs';

const escape = text => text.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
const pointer = text => text.replace(/~/g, '~0').replace(/\//g, '~1');

// The fallback extracts values on the page. It never guesses a missing value
// from the requested property name or treats an entire passage as a scalar fact.
function literal(text, schema) {
  if (schema.type === 'string') return text;
  if (schema.type === 'array' && schema.items?.type === 'string' && !text.startsWith('['))
    return text.split(/\s*[,，;；]\s*/u).filter(Boolean);
  try { return JSON.parse(text); } catch { return undefined; }
}

function labels(schema) {
  return Object.entries(schema.properties ?? {}).flatMap(([key, definition]) => {
    if (!key || !definition || typeof definition !== 'object') return [];
    const words = key.replace(/([a-z\d])([A-Z])/g, '$1 $2').split(/[\s_-]+/u);
    const names = [words.map(escape).join('[ _-]*')];
    if (typeof definition.title === 'string' && definition.title.trim()) names.push(escape(definition.title.trim()));
    return [{key, definition, pattern: names.join('|')}];
  });
}

export function schemaCheck(schema) {
  try {
    const checker = z.fromJSONSchema(schema);
    return value => checker.safeParse(value).success;
  } catch {
    // A schema dialect unsupported by the local reader must stay unresolved.
    return () => false;
  }
}

export function jsonMembers(text) {
  const spans = new Map();
  const tokens = /"(?:\\[\s\S]|[^"\\])*"|[\[\]{}:,]/gu;
  let depth = 0;
  let key, valueStart;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (depth === 1) {
      if (key === undefined && token.startsWith('"')) key = JSON.parse(token);
      else if (token === ':' && key !== undefined && valueStart === undefined) valueStart = match.index + 1;
      else if ((token === ',' || token === '}') && valueStart !== undefined) {
        const span = text.slice(valueStart, match.index);
        const quote = span.trim();
        spans.set(key, { quote, at: valueStart + span.indexOf(quote) });
        key = valueStart = undefined;
      }
    }
    if (token === '{' || token === '[') depth++;
    if (token === '}' || token === ']') depth--;
  }
  return spans;
}

// Resolve competing JSON examples against their enclosing Markdown headings
// before splitting into byte-limited sections. A field quote alone (e.g. "2")
// cannot distinguish two named entities using the same schema.
function selectExample(body, specs, prompt) {
  if (!body || !specs.length || !/(?:`{3}|~{3})/u.test(body)) return;
  const blocks = [], headings = [];
  const structure = /^(?: {0,3}(#{1,6})[ \t]+(.+)| {0,3}(`{3,}|~{3,})([^\n]*?)\r?\n([\s\S]*?)^ {0,3}\3[ \t]*\r?$)/gmu;
  for (const m of body.matchAll(structure)) {
    if (m[1]) {
      headings.length = m[1].length;
      headings[m[1].length-1] = m[2].replace(/\s+#+\s*$/u, '').trim();
      continue;
    }
    if (!/^(?:json)?$/iu.test(m[4].trim())) continue;
    const quote = m[5].trim();
    if (!quote.startsWith('{')) continue;
    let object;
    try { object = JSON.parse(quote); } catch { continue; }
    const at = m.index + m[0].indexOf('\n') + 1 + m[5].indexOf(quote);
    blocks.push({quote, at, headings:[...headings].filter(Boolean),
      relevant: specs.some(({key}) => Object.hasOwn(object, key))});
  }
  if (blocks.length < 2 || !blocks.some(b => b.relevant)) return;
  const words = value => new Set(queryTerms((value ?? '').normalize('NFKC')).flatMap(t => t.split(/[_.-]+/u)));
  const fields = words(specs.map(s => [s.key, s.definition.title].filter(Boolean).join(' ')).join(' '));
  const requested = new Set([...words(prompt)].filter(t => !fields.has(t) && !/^(?:extract|find|get|return|report|show|give|please|me)$/u.test(t)));
  const names = blocks.map(b => words(b.headings.join(' ')));
  const owners = new Map();
  for (const name of names) for (const token of name) owners.set(token, (owners.get(token) ?? 0) + 1);
  const matches = blocks.filter((_, i) => [...names[i]].some(token => owners.get(token) === 1 && requested.has(token)));
  if (matches.length === 1 && matches[0].relevant) return matches[0];
  const relevant = blocks.filter(b => b.relevant);
  // An unrelated example shouldn't create an ambiguity for a schema-only
  // request. An explicit match to the unrelated section still wins over
  // guessing a value from a different section.
  if (!requested.size && relevant.length === 1) return relevant[0];
  return {ambiguous:true, warning:'Multiple JSON examples; no unique requested section. Candidates: ' +
    blocks.slice(0, 6).map(b => (b.headings.at(-1) ?? 'unlabeled').slice(0, 100) + ' at ' + b.at).join('; ')};
}

export function localExtractor(args, body, releaseSource) {
  const schema = args.schema;
  if (!schema) return text => {
    const passages = findPassages(text, args.prompt, true).map(hit => hit.text);
    return {
      json: {fields: {passages}, evidence: passages.map((quote, i) => ({path:'/passages/' + i, quote}))},
      matched: passages.length > 0,
    };
  };

  const check = schemaCheck(schema);
  const specs = labels(schema).map(field => ({...field, accepts:schemaCheck(field.definition)}));
  const patterns = specs.map(x => '(?:' + x.pattern + ')');
  const boundary = patterns.length ? new RegExp('(?:^|[\\s|])(?:\\*\\*)?(' + patterns.join('|') +
    ')(?:\\*\\*)?\\s*[:：]\\s*(?:\\*\\*)?', 'giu') : undefined;
  const matchers = specs.map(x => new RegExp('^(?:' + x.pattern + ')$', 'iu'));

  const scoped = selectExample(body, specs, args.prompt);
  const heading = !scoped && localReleaseHeading(body, args, specs, releaseSource);
  return (text, start = 0) => {
    if (scoped?.ambiguous || (scoped && (scoped.at < start || scoped.at + scoped.quote.length > start + text.length)))
      return {json:{fields:{}, evidence:[]}, matched:false, warning:scoped.warning};
    // Also handle a JSON response or a fenced JSON example with nested objects.
    const candidates = scoped ? [scoped.quote] : [];
    if (!scoped) {
      let firstNonWs = 0;
      while (firstNonWs < text.length) {
        const c = text.charCodeAt(firstNonWs);
        if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11 && !(c > 127 && /\s/u.test(text[firstNonWs]))) break;
        firstNonWs++;
      }
      if (firstNonWs < text.length && (text.charCodeAt(firstNonWs) === 123 || text.charCodeAt(firstNonWs) === 91))
        candidates.push(text.trim());
      if (text.includes('```')) {
        for (const m of text.matchAll(/(?:^|\n)\x60{3}(?:json)?[ \t]*\r?\n([\s\S]*?)\n\x60{3}/gi))
          candidates.push(m[1].trim());
      }
    }
    let partialJson;
    for (const quote of candidates) {
      if (!/^[{[]/.test(quote)) continue;
      let value;
      try { value = JSON.parse(quote); } catch { continue; }
      if (specs.length && value && typeof value === 'object' && !Array.isArray(value)) {
        const fields = Object.create(null), evidence = [];
        const spans = jsonMembers(quote);
        const location = scoped ? scoped.at - start : text.indexOf(quote);
        for (const { key, accepts } of specs) {
          const span = spans.get(key);
          if (!span || !accepts(value[key])) continue;
          fields[key] = value[key];
          evidence.push({ path: '/' + pointer(key), quote: span.quote, at: location + span.at });
        }
        if (evidence.length) {
          const record = { json: { fields, evidence }, matched: true };
          if (check(fields)) return record;
          partialJson ??= record;
        }
      } else if (check(value)) return {json:{fields:value, evidence:[{path:'', quote}]}, matched:true};
    }
    if (partialJson) return partialJson;
    if (args.jsonLd || scoped) return { json: { fields: Object.create(null), evidence: [] }, matched: false };

    const fields = Object.create(null), evidence = [], alternatives = [];
    function record(spec, raw, quote, at) {
      if (!raw || raw.length > 2000) return;
      const { key, definition, accepts } = spec;
      const value = literal(raw, definition);
      if (value === undefined || !accepts(value)) return;
      const path = '/' + pointer(key);
      if (Object.hasOwn(fields, key)) {
        if (!Array.isArray(value) && !Array.isArray(fields[key]) &&
            JSON.stringify(fields[key]) !== JSON.stringify(value) && alternatives.length < 64)
          alternatives.push({ key, path, value, quote, at });
        return;
      }
      fields[key] = value;
      if (Array.isArray(value) && value.every(item => ['string', 'number', 'boolean'].includes(typeof item)))
        value.forEach((_, index) => evidence.push({ path: path + '/' + index, quote, at }));
      else evidence.push({ path, quote, at });
    }
    if (heading && heading.at >= start && heading.at + heading.quote.length <= start + text.length)
      for (const [spec, raw] of heading.values) record(spec, raw, heading.quote, heading.at - start);
    const unformat = value => value.trim().replace(/^\*\*([\s\S]*)\*\*$/u, '$1').trim();
    if (boundary) {
      const len = text.length;
      for (let lineStart = 0; lineStart <= len; ) {
        const nl = text.indexOf('\n', lineStart);
        const rawEnd = nl < 0 ? len : nl;
        const lineEnd = rawEnd > lineStart && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
        const nextStart = nl < 0 ? len + 1 : nl + 1;
        if (lineEnd > lineStart) {
          const line = text.slice(lineStart, lineEnd);
          const hasPipe = line.includes('|');
          if (hasPipe) {
            // Both direct HTML table extraction and hosted Markdown use pipe rows.
            // Require exactly two cells, with the field name in the first cell.
            const trimmed = line.trim();
            const cells = trimmed.replace(/^\||\|$/gu, '').trim().split(/\s+\|\s+/u);
            if (cells.length === 2) {
              const cell0 = unformat(cells[0]);
              const index = matchers.findIndex(pattern => pattern.test(cell0));
              if (index >= 0) {
                record(specs[index], unformat(cells[1]), trimmed);
                lineStart = nextStart;
                continue;
              }
            }
          }
          if (line.includes(':') || line.includes('：')) {
            boundary.lastIndex = 0;
            const matches = [];
            let m;
            while ((m = boundary.exec(line)) !== null) matches.push(m);
            for (let i = 0; i < matches.length; i++) {
              const match = matches[i];
              const spec = specs[matchers.findIndex(pattern => pattern.test(match[1]))];
              const end = matches[i + 1]?.index;
              record(spec, line.slice(match.index + match[0].length, end).trim().replace(/^\*\*|\*\*$/gu, '').trim(),
                line.slice(match.index, end).trim());
            }
          }
        }
        lineStart = nextStart;
      }
    }
    return { json: { fields, evidence }, matched: evidence.length > 0, alternatives };
  };
}
