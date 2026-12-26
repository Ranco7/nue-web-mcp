import { z } from 'zod';
import { findPassages, isQuestionWord } from './passages.mjs';
import { markdownBlocks } from './markdown-fences.mjs';
import { queryTerms } from './query-terms.mjs';
import { localReleaseHeading } from './local-release-heading.mjs';
import { withinJsonDepth, MAX_DIRECT_JSON_DEPTH } from './direct-json-projection.mjs';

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

export function jsonMembers(text, { rejectDuplicates = false } = {}) {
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
        spans.set(key, rejectDuplicates && spans.has(key) ? undefined : { quote, at: valueStart + span.indexOf(quote) });
        key = valueStart = undefined;
      }
    }
    if (token === '{' || token === '[') depth++;
    if (token === '}' || token === ']') depth--;
  }
  return spans;
}

function jsonCandidate(source, start) {
  const quote = source.trim();
  if (!/^[{[]/u.test(quote)) return;
  try {
    const value = JSON.parse(quote);
    if (!withinJsonDepth(quote, MAX_DIRECT_JSON_DEPTH)) return;
    return { value, quote, at: start + source.indexOf(quote) };
  } catch { return; }
}

// Bind complete JSON examples to their original source before byte-limited
// sectioning. A scalar quote alone cannot distinguish Staging from Production.
function markdownExamples(body) {
  const examples = [], titles = new Set(), ancestry = [];
  if (!body?.includes('```') && !body?.includes('~~~')) return {examples, titles};
  for (const block of markdownBlocks(body, { includeHeadings: true })) {
    if (block.level) {
      ancestry.length = block.level - 1;
      ancestry.push(block.title);
      titles.add(block.title);
    } else if (/^(?:json)?$/iu.test(block.info)) {
      const example = jsonCandidate(block.body, block.bodyStart);
      if (example) examples.push({...example, headings: ancestry.filter(Boolean)});
    }
  }
  return {examples, titles};
}

function selectExample(blocks, titles, specs, prompt, check) {
  if (!blocks.length) return;
  const relevant = blocks.filter(({value}) => specs.length
    ? !Array.isArray(value) && specs.some(({key}) => Object.hasOwn(value, key))
    : check(value));
  if (!relevant.length) return;
  const words = value => new Set(queryTerms((value ?? '').normalize('NFKC')).flatMap(t => t.split(/[_.-]+/u)));
  const fields = words(specs.map(s => [s.key, s.definition.title].filter(Boolean).join(' ')).join(' '));
  const terms = words(prompt);
  const requested = new Set([...terms].filter(t => !fields.has(t) && !/^(?:extract|find|get|return|report|show|give|please|me)$/u.test(t)));
  const names = blocks.map(b => words(b.headings.join(' ')));
  // A named neighboring section may contain no usable JSON (e.g. an unfinished
  // example). Its name still prevents borrowing an earlier section's field.
  if (blocks.length === 1) {
    if (!requested.size) return;
    const [owner] = names;
    // Strip the question frame, not the subject: "how many production
    // replicas are there?" still contains the qualifier "production".
    const quantity = /\bhow\s+(?:many|much)\b|\b(?:number|count|value)\s+of\b/giu;
    const subject = prompt.normalize('NFKC').replace(quantity, '').replace(/\b(?:are|is)\s+there\b/giu, '');
    const keys = specs.length ? fields : words(Object.keys(Array.isArray(blocks[0].value) ? {} : blocks[0].value).join(' '));
    const qualifiers = [...words(subject)].filter(token =>
      requested.has(token) && !isQuestionWord(token) && !keys.has(token) && !owner.has(token));
    // A root without projected fields may be requested by its noun ("replicas"
    // for [5]); a second ungrounded term cannot be certified as that noun.
    const rootNoun = !specs.length && ![...terms].some(token => keys.has(token)) && qualifiers.length === 1 &&
      (quantity.test(prompt) || [...requested].some(token => owner.has(token)));
    const unsupportedOwner = owner.size && qualifiers.length > 0 && !rootNoun;
    const namedNeighbor = [...titles].some(title =>
      [...words(title)].some(token => requested.has(token) && !owner.has(token)));
    // A single example under Staging is no evidence for a request about Production.
    if (unsupportedOwner || namedNeighbor) return {ambiguous:true};
    return;
  }
  const owners = new Map();
  for (const name of names) for (const token of name) owners.set(token, (owners.get(token) ?? 0) + 1);
  const matches = blocks.filter((_, i) => [...names[i]].some(token => owners.get(token) === 1 && requested.has(token)));
  if (matches.length === 1 && relevant.includes(matches[0])) return matches[0];
  // An unrelated example shouldn't create an ambiguity for a schema-only
  // request. An explicit match to the unrelated section still wins over
  // guessing a value from a different section.
  if (!requested.size && relevant.length === 1) return relevant[0];
  return {ambiguous:true, warning:'Multiple JSON examples; no unique requested section. Candidates: ' +
    blocks.slice(0, 6).map(b => (b.headings.at(-1) ?? 'unlabeled').slice(0, 100) + ' at ' + b.at).join('; ')};
}

export function localExtractor(args, body, releaseSource, wholeJson) {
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

  const { examples, titles } = wholeJson ? { examples: [], titles: new Set() } : markdownExamples(body);
  const scoped = wholeJson ? undefined : selectExample(examples, titles, specs, args.prompt, check);
  const heading = !wholeJson && !scoped && localReleaseHeading(body, args, specs, releaseSource);
  return (text, start = 0) => {
    if (scoped?.ambiguous || (scoped && (scoped.at < start || scoped.at + scoped.quote.length > start + text.length)))
      return {json:{fields:{}, evidence:[]}, matched:false, warning:scoped.warning};
    const candidates = wholeJson ? [wholeJson]
      : scoped ? [scoped] : examples.filter(e => e.at >= start && e.at + e.quote.length <= start + text.length);
    if (!wholeJson && !scoped && /^\s*[{[]/u.test(text)) {
      const raw = jsonCandidate(text, start);
      if (raw) candidates.unshift(raw);
    }
    let partialJson;
    for (const { quote, value, at } of candidates) {
      if (specs.length && value && typeof value === 'object' && !Array.isArray(value)) {
        const fields = Object.create(null), evidence = [];
        const spans = jsonMembers(quote, { rejectDuplicates: Boolean(wholeJson) });
        const location = at - start;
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
      } else if (check(value)) return {json:{fields:value, evidence:[{path:'', quote, at:at - start}]}, matched:true};
    }
    if (partialJson) return partialJson;
    if (wholeJson || args.jsonLd || scoped) return { json: { fields: Object.create(null), evidence: [] }, matched: false };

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
