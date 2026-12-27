import { verifyLocalSchema } from './local-schema-verdict.mjs';

// Internal markers; JSON supplied by a provider cannot set them.
export const DIRECT_JSON_POINTERS = Symbol('exact direct JSON evidence pointers');
export const DIRECT_JSON_REJECTED = Symbol('rejected direct JSON evidence paths');

export const MAX_DIRECT_JSON_BYTES = 256 * 1024;
export const MAX_DIRECT_JSON_DEPTH = 64;
const MAX_REJECTED_QUOTE_CHARS = 4096;
const MAX_REJECTED_PATHS = 64;
const MAX_EVIDENCE_ENTRIES = 512;

function decimalKey(raw) {
  const match = /^([+-]?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/u.exec(raw);
  if (!match) return;
  const [, sign, whole, fraction = '', power = '0'] = match;
  const negative = sign === '-' ? '-' : '';
  const exponent = Number(power);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1024) return;
  const significant = (whole + fraction).replace(/^0+/u, '');
  if (!significant) return negative + '0';
  let end = significant.length;
  while (significant[end - 1] === '0') end--;
  return negative + significant.slice(0, end) + 'e' + (exponent - fraction.length + significant.length - end);
}

// A numeric source spelling must survive the JSON number that callers receive.
export function sameNumberLiteral(raw, value) {
  if (!Number.isFinite(value) || Object.is(value, -0) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value))) return false;
  const wire = String(value);
  if (raw === wire) return true;
  const exact = decimalKey(raw);
  return exact !== undefined && exact === decimalKey(wire);
}

export function sameDirectJSONLiteral(quote, value) {
  let parsed;
  try { parsed = JSON.parse(quote); } catch { return false; }
  if (!Object.is(parsed, value)) return false;
  if (typeof value === 'number') return sameNumberLiteral(quote, value);
  return value === null || typeof value === 'string' || typeof value === 'boolean';
}

export function withinJsonDepth(text, maxDepth = MAX_DIRECT_JSON_DEPTH) {
  let depth = 0;
  for (const [token] of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[\[\]{}]/gu)) {
    if (token === '{' || token === '[') {
      if (++depth > maxDepth) return false;
    } else if (token === '}' || token === ']') {
      depth--;
    }
  }
  return true;
}

export function valueKey(value) {
  if (Array.isArray(value)) return '[' + value.map(valueKey).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map(k => JSON.stringify(k) + ':' + valueKey(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

// Verify bounded nesting, unique sibling keys inside every object (including
// escaped keys), and exact original spelling of every number before allowing a
// compound JSON literal to certify its parsed value.
export function matchesCompoundLiteral(quote, value) {
  let parsed;
  try { parsed = JSON.parse(quote); } catch { return false; }
  const stack = [];
  const tokens = /"(?:\\[\s\S]|[^"\\])*"|[\[\]{}:,]|[-\d][\d.eE+-]*/gu;
  for (const [token] of quote.matchAll(tokens)) {
    const ch = token.charCodeAt(0);
    if (ch === 123) { // '{'
      if (stack.length >= MAX_DIRECT_JSON_DEPTH) return false;
      stack.push({ obj: true, keys: new Set(), expectKey: true });
    } else if (ch === 91) { // '['
      if (stack.length >= MAX_DIRECT_JSON_DEPTH) return false;
      stack.push({ obj: false });
    } else if (ch === 125 || ch === 93) { // '}' or ']'
      stack.pop();
    } else if (ch === 44) { // ','
      const top = stack.at(-1);
      if (top?.obj) top.expectKey = true;
    } else if (ch === 58) { // ':'
      const top = stack.at(-1);
      if (top?.obj) top.expectKey = false;
    } else if (ch === 34) { // '"'
      const top = stack.at(-1);
      if (top?.obj && top.expectKey) {
        const key = token.includes('\\') ? JSON.parse(token) : token.slice(1, -1);
        if (top.keys.has(key)) return false;
        top.keys.add(key);
        top.expectKey = false;
      }
    } else if (!sameNumberLiteral(token, Number(token))) {
      return false;
    }
  }
  return valueKey(parsed) === valueKey(value);
}

const pointer = k => k.replace(/~/g, '~0').replace(/\//g, '~1');
const primitiveTypes = {
  string: v => typeof v === 'string',
  boolean: v => typeof v === 'boolean',
  number: v => typeof v === 'number' && Number.isFinite(v),
  integer: v => Number.isInteger(v),
  null: v => v === null,
};
const objKeys = new Set(['type', 'properties', 'required', 'additionalProperties', 'title', 'description']);
const openCompoundKeys = new Set(['type', 'title', 'description']);
const arrayKeys = new Set(['type', 'items', 'minItems', 'maxItems', 'title', 'description']);
const leafKeys = new Set([
  'type', 'title', 'description', 'enum', 'const', 'format', 'pattern',
  'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
]);
const knownFormats = new Set(['date', 'date-time']);
const knownDialects = new Set([
  'https://json-schema.org/draft/2020-12/schema',
  'http://json-schema.org/draft-07/schema#',
]);
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const primitive = v => v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v);
const nonNegInt = v => Number.isInteger(v) && v >= 0;

function validAnnotations(s) {
  return (!Object.hasOwn(s, 'title') || typeof s.title === 'string') &&
    (!Object.hasOwn(s, 'description') || typeof s.description === 'string');
}

function primitiveTypeList(type) {
  const list = Array.isArray(type) ? type : [type];
  if (!list.length || new Set(list).size !== list.length ||
      !list.every(k => typeof k === 'string' && Object.hasOwn(primitiveTypes, k))) return;
  return list;
}

function validLeafSchema(s) {
  if (!primitiveTypeList(s.type) || !Object.keys(s).every(k => leafKeys.has(k)) || !validAnnotations(s)) return false;
  if (Object.hasOwn(s, 'enum') && (!Array.isArray(s.enum) || !s.enum.length || !s.enum.every(primitive))) return false;
  if (Object.hasOwn(s, 'const') && !primitive(s.const)) return false;
  if (Object.hasOwn(s, 'format') && typeof s.format !== 'string') return false;
  if (Object.hasOwn(s, 'pattern')) {
    if (typeof s.pattern !== 'string') return false;
    try { new RegExp(s.pattern, 'u'); } catch { return false; }
  }
  for (const k of ['minLength', 'maxLength'])
    if (Object.hasOwn(s, k) && !nonNegInt(s[k])) return false;
  for (const k of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'])
    if (Object.hasOwn(s, k) && !Number.isFinite(s[k])) return false;
  return true;
}

function makeLeafAccepts(s) {
  const checks = primitiveTypeList(s.type).map(k => primitiveTypes[k]);
  const typeCheck = checks.length === 1 ? checks[0] : value => checks.some(fn => fn(value));
  // Enforce every verifiable assertion even if an unknown format (e.g. "uri")
  // is present; the final verifyLocalSchema(args.schema, fields) still sees the
  // original format and marks the extraction unverified/partial honestly.
  const checkSchema = Object.hasOwn(s, 'format') && !knownFormats.has(s.format)
    ? (({ format: _ignored, ...rest }) => rest)(s)
    : s;
  const hasExtra = Object.keys(checkSchema).some(k => k !== 'type' && k !== 'title' && k !== 'description');
  if (!hasExtra) return typeCheck;
  return value => typeCheck(value) && verifyLocalSchema(checkSchema, value).matches !== false;
}

// Explicit projection profile for complete direct JSON documents: projects
// declared nested objects and typed arrays with leaf RFC-6901 evidence while
// retaining open `{ type: 'object' }` / `{ type: 'array' }` compounds whole.
export function explicitJsonPlan(schema) {
  let budget = 64, nested = false;
  function visit(s, depth) {
    if (!object(s) || depth > 8 || --budget < 0 || !validAnnotations(s)) return;
    if (s.type === 'object') {
      if (!Object.hasOwn(s, 'properties')) {
        if (depth === 0 || !Object.keys(s).every(k => openCompoundKeys.has(k))) return;
        return { kind: 'compound', expect: 'object' };
      }
      if (!Object.keys(s).every(k => objKeys.has(k) || (depth === 0 && k === '$schema' && knownDialects.has(s.$schema))) ||
          !object(s.properties) ||
          (Object.hasOwn(s, 'additionalProperties') && typeof s.additionalProperties !== 'boolean') ||
          (Object.hasOwn(s, 'required') && (!Array.isArray(s.required) || new Set(s.required).size !== s.required.length ||
            s.required.some(k => typeof k !== 'string' || !Object.hasOwn(s.properties, k))))) return;
      const keys = Object.keys(s.properties);
      if (!keys.length) return;
      const children = keys.map(k => [k, visit(s.properties[k], depth + 1)]);
      if (children.some(([, child]) => !child)) return;
      if (depth > 0) nested = true;
      return {
        kind: 'object',
        children,
        childMap: new Map(children),
        requiredSet: new Set(s.required ?? []),
        strict: s.additionalProperties === false,
      };
    }
    if (s.type === 'array') {
      if (depth === 0) return;
      if (!Object.hasOwn(s, 'items')) {
        if (!Object.keys(s).every(k => openCompoundKeys.has(k))) return;
        return { kind: 'compound', expect: 'array' };
      }
      if (!Object.keys(s).every(k => arrayKeys.has(k)) || !object(s.items) ||
          (Object.hasOwn(s, 'minItems') && !nonNegInt(s.minItems)) ||
          (Object.hasOwn(s, 'maxItems') && !nonNegInt(s.maxItems))) return;
      const itemPlan = visit(s.items, depth + 1);
      if (!itemPlan) return;
      nested = true;
      return { kind: 'array', items: itemPlan };
    }
    if (!validLeafSchema(s)) return;
    return { kind: 'leaf', accepts: makeLeafAccepts(s) };
  }
  const plan = visit(schema, 0);
  return nested && plan?.kind === 'object' ? plan : undefined;
}

// Validate a candidate compound fallback value against every type, leaf
// constraint, and `additionalProperties: false` rule in `node`, leaving
// `required` and `minItems`/`maxItems` to the final `verifyLocalSchema` pass.
function matchesPlanSchema(node, value) {
  if (node.kind === 'leaf') return node.accepts(value);
  if (node.kind === 'compound') return node.expect === 'object' ? object(value) : Array.isArray(value);
  if (node.kind === 'array') {
    return Array.isArray(value) && value.every(item => matchesPlanSchema(node.items, item));
  }
  if (!object(value)) return false;
  for (const [k, child] of node.children) {
    if (Object.hasOwn(value, k) && !matchesPlanSchema(child, value[k])) return false;
  }
  if (node.strict) {
    for (const k of Object.keys(value)) if (!node.childMap.has(k)) return false;
  }
  return true;
}

const DUPLICATE = Symbol('duplicate json key');

function scanStringEnd(body, quoteIndex) {
  let pos = quoteIndex + 1;
  for (;;) {
    const end = body.indexOf('"', pos);
    if (end < 0) return -1;
    let bs = 0;
    for (let k = end - 1; k > quoteIndex && body.charCodeAt(k) === 92; k--) bs++;
    if ((bs & 1) === 0) return end + 1;
    pos = end + 1;
  }
}

function skipWs(body, i, len) {
  while (i < len) {
    const c = body.charCodeAt(i);
    if (c !== 32 && c !== 10 && c !== 13 && c !== 9) break;
    i++;
  }
  return i;
}

// Single-pass strict JSON projector: validates syntax with native JSON.parse,
// enforces the depth<=64 guard across the whole document (including skipped
// branches), and extracts exact source offsets only for schema-selected paths.
export function projectDirectJSON(body, plan) {
  if (body.length > MAX_DIRECT_JSON_BYTES) return;
  const len = body.length;
  let i = skipWs(body, 0, len);
  let end = len;
  while (end > i) {
    const c = body.charCodeAt(end - 1);
    if (c !== 32 && c !== 10 && c !== 13 && c !== 9) break;
    end--;
  }
  if (i >= end || body.charCodeAt(i) !== 123 || body.charCodeAt(end - 1) !== 125) return; // '{' ... '}'
  let parsedRoot;
  try { parsedRoot = JSON.parse(body); } catch { return; }
  if (!object(parsedRoot)) return;
  let depth = 0;
  let tooDeep = false;

  function skipValue() {
    i = skipWs(body, i, len);
    const c = body.charCodeAt(i);
    if (c === 34) { // '"'
      i = scanStringEnd(body, i);
      return;
    }
    if (c === 123 || c === 91) { // '{' or '['
      const startDepth = depth;
      if (++depth > MAX_DIRECT_JSON_DEPTH) { tooDeep = true; return; }
      i++;
      while (i < len && depth > startDepth) {
        const ch = body.charCodeAt(i);
        if (ch === 34) {
          i = scanStringEnd(body, i);
        } else if (ch === 123 || ch === 91) {
          if (++depth > MAX_DIRECT_JSON_DEPTH) { tooDeep = true; return; }
          i++;
        } else if (ch === 125 || ch === 93) {
          depth--;
          i++;
        } else {
          i++;
        }
      }
      return;
    }
    while (i < len) {
      const ch = body.charCodeAt(i);
      if (ch === 44 || ch === 125 || ch === 93 || ch === 32 || ch === 10 || ch === 13 || ch === 9) break;
      i++;
    }
  }

  function makeRejected(path, start, end) {
    if (end - start <= MAX_REJECTED_QUOTE_CHARS && end > start)
      return { path, quote: body.slice(start, end), at: start };
    return { path };
  }

  function tryCompoundFallback(nodePlan, path, start, end, evidenceBudget) {
    if (evidenceBudget < 1) return;
    const quote = body.slice(start, end);
    let val;
    try { val = JSON.parse(quote); } catch { return; }
    if (!matchesCompoundLiteral(quote, val) || !matchesPlanSchema(nodePlan, val)) return;
    return { ok: true, value: val, evidence: [{ path, quote, at: start }], rejected: [] };
  }

  function scanCompound(nodePlan, path, evidenceBudget) {
    const valStart = i;
    const c = body.charCodeAt(i);
    const want = nodePlan.expect === 'object' ? 123 : 91;
    skipValue();
    if (tooDeep) return { ok: false, rejected: [] };
    if (c !== want) return { ok: false, rejected: [makeRejected(path, valStart, i)] };
    return tryCompoundFallback(nodePlan, path, valStart, i, evidenceBudget) ??
      { ok: false, rejected: [makeRejected(path, valStart, i)] };
  }

  function scanLeaf(nodePlan, path, evidenceBudget) {
    const valStart = i;
    const c = body.charCodeAt(i);
    skipValue();
    if (tooDeep) return { ok: false, rejected: [] };
    if (c === 123 || c === 91 || evidenceBudget < 1) return { ok: false, rejected: [makeRejected(path, valStart, i)] };
    const quote = body.slice(valStart, i);
    try {
      const val = JSON.parse(quote);
      if (nodePlan.accepts(val) && sameDirectJSONLiteral(quote, val))
        return { ok: true, value: val, evidence: [{ path, quote, at: valStart }], rejected: [] };
    } catch { /* invalid */ }
    return { ok: false, rejected: [makeRejected(path, valStart, i)] };
  }

  function scanArray(nodePlan, path, evidenceBudget, arrayCtx) {
    const arrStart = i;
    if (body.charCodeAt(i) !== 91) { // '['
      skipValue();
      return { ok: false, rejected: tooDeep ? [] : [makeRejected(path, arrStart, i)] };
    }
    if (++depth > MAX_DIRECT_JSON_DEPTH) { tooDeep = true; return { ok: false, rejected: [] }; }
    i++; // consume '['
    const values = [];
    const evidence = [];
    let hardFailed = false;
    let fallback = false;
    let index = 0;
    for (;;) {
      i = skipWs(body, i, len);
      if (body.charCodeAt(i) === 93) { // ']'
        i++;
        depth--;
        break;
      }
      if (hardFailed || fallback) {
        skipValue();
      } else if (evidence.length >= evidenceBudget) {
        fallback = true;
        skipValue();
      } else {
        const itemPath = path + '/' + index;
        const res = scanNode(nodePlan.items, itemPath, evidenceBudget, 1, false);
        if (tooDeep) return { ok: false, rejected: [] };
        // Hard element errors (wrong type, duplicate key, lossy number) reject
        // the array atomically. Valid sparse zero-selected objects or leaf
        // evidence amplification caps switch to verified whole-array compound
        // fallback so indices and `#141` completeness are preserved.
        if (res.sparseFallback) {
          fallback = true;
        } else if (!res.ok || res.rejected.length > 0) {
          hardFailed = true;
        } else if (evidence.length + res.evidence.length > evidenceBudget) {
          fallback = true;
        } else {
          values.push(res.value);
          for (let e = 0; e < res.evidence.length; e++) evidence.push(res.evidence[e]);
        }
      }
      if (tooDeep) return { ok: false, rejected: [] };
      index++;
      i = skipWs(body, i, len);
      if (body.charCodeAt(i) === 44) i++; // ','
    }
    if (hardFailed) return { ok: false, rejected: [makeRejected(path, arrStart, i)] };
    if (fallback) {
      if (arrayCtx) return { ok: false, sparseFallback: true, rejected: [] };
      return tryCompoundFallback(nodePlan, path, arrStart, i, evidenceBudget) ??
        { ok: false, rejected: [makeRejected(path, arrStart, i)] };
    }
    if (values.length === 0) {
      if (evidenceBudget < 1) return { ok: false, rejected: [makeRejected(path, arrStart, i)] };
      return { ok: true, value: [], evidence: [{ path, quote: body.slice(arrStart, i), at: arrStart }], rejected: [] };
    }
    return { ok: true, value: values, evidence, rejected: [] };
  }

  function scanObject(scope, path, evidenceBudget, arrayCtx, isRequired) {
    const objStart = i;
    if (body.charCodeAt(i) !== 123) { // '{'
      skipValue();
      return { ok: false, rejected: tooDeep ? [] : [makeRejected(path, objStart, i)] };
    }
    if (++depth > MAX_DIRECT_JSON_DEPTH) { tooDeep = true; return { ok: false, rejected: [] }; }
    i++; // consume '{'
    const childMap = scope.childMap;
    const childArrayCtx = arrayCtx && !scope.strict ? 2 : 0;
    const found = new Map();
    let totalKeys = 0;
    for (;;) {
      i = skipWs(body, i, len);
      if (body.charCodeAt(i) === 125) { // '}'
        i++;
        depth--;
        break;
      }
      totalKeys++;
      const keyStart = i;
      const keyEnd = scanStringEnd(body, keyStart);
      i = skipWs(body, keyEnd, len);
      i++; // consume ':'
      i = skipWs(body, i, len);
      const rawKey = body.slice(keyStart + 1, keyEnd - 1);
      const key = rawKey.includes('\\') ? JSON.parse(body.slice(keyStart, keyEnd)) : rawKey;
      const childPlan = childMap.get(key);
      if (!childPlan) {
        skipValue();
      } else if (found.has(key)) {
        const dupStart = i;
        skipValue();
        found.set(key, { dup: DUPLICATE, path: path + '/' + pointer(key), start: dupStart, end: i });
      } else {
        const valStart = i;
        const res = scanNode(childPlan, path + '/' + pointer(key), evidenceBudget, childArrayCtx, scope.requiredSet.has(key));
        if (tooDeep) return { ok: false, rejected: [] };
        res.start = valStart;
        res.end = i;
        found.set(key, res);
      }
      if (tooDeep) return { ok: false, rejected: [] };
      i = skipWs(body, i, len);
      if (body.charCodeAt(i) === 44) i++; // ','
    }
    const fields = Object.create(null);
    const evidence = [];
    const rejected = [];
    let hasFields = false;
    let hasSparseFallback = false;
    let remaining = evidenceBudget;
    let pendingOk = 0;
    for (const [key] of scope.children) {
      const entry = found.get(key);
      if (entry && entry.dup !== DUPLICATE && entry.ok) pendingOk++;
    }
    for (const [key, childPlan] of scope.children) {
      const entry = found.get(key);
      if (!entry) continue;
      if (entry.dup === DUPLICATE) {
        if (rejected.length < MAX_REJECTED_PATHS) rejected.push(makeRejected(entry.path, entry.start, entry.end));
        continue;
      }
      for (let r = 0; r < entry.rejected.length && rejected.length < MAX_REJECTED_PATHS; r++)
        rejected.push(entry.rejected[r]);
      if (entry.sparseFallback) {
        hasSparseFallback = true;
        continue;
      }
      if (!entry.ok) continue;
      pendingOk--;
      const maxForThis = remaining - pendingOk;
      let chosen = entry;
      if (chosen.evidence.length > maxForThis) {
        const childPath = path + '/' + pointer(key);
        const fb = maxForThis >= 1 && (childPlan.kind === 'array' || childPlan.kind === 'object')
          ? tryCompoundFallback(childPlan, childPath, entry.start, entry.end, maxForThis)
          : undefined;
        if (!fb) {
          if (rejected.length < MAX_REJECTED_PATHS)
            rejected.push(makeRejected(childPath, entry.start, entry.end));
          continue;
        }
        chosen = fb;
      }
      remaining -= chosen.evidence.length;
      fields[key] = chosen.value;
      for (let e = 0; e < chosen.evidence.length; e++) evidence.push(chosen.evidence[e]);
      hasFields = true;
    }
    if (hasSparseFallback && rejected.length === 0) {
      return { ok: false, sparseFallback: true, rejected: [] };
    }
    if (!hasFields && path !== '' && totalKeys === 0 && rejected.length === 0 && evidenceBudget >= 1) {
      return { ok: true, value: Object.create(null), evidence: [{ path, quote: body.slice(objStart, i), at: objStart }], rejected: [] };
    }
    if (!hasFields && totalKeys > 0 && rejected.length === 0) {
      if (arrayCtx === 1 || (arrayCtx === 2 && isRequired && !scope.strict)) {
        return { ok: false, sparseFallback: true, rejected: [] };
      }
      if (path !== '' && isRequired && !scope.strict) {
        return tryCompoundFallback(scope, path, objStart, i, evidenceBudget) ??
          { ok: false, rejected: [makeRejected(path, objStart, i)] };
      }
      if (path !== '' && isRequired && scope.strict) {
        return { ok: false, rejected: [makeRejected(path, objStart, i)] };
      }
    }
    if (arrayCtx === 1 && !hasFields) {
      return { ok: false, rejected: rejected.length ? rejected : [makeRejected(path, objStart, i)] };
    }
    return hasFields
      ? { ok: true, value: fields, evidence, rejected }
      : { ok: false, rejected };
  }

  function scanNode(nodePlan, path, evidenceBudget, arrayCtx, isRequired) {
    if (nodePlan.kind === 'leaf') return scanLeaf(nodePlan, path, evidenceBudget);
    if (nodePlan.kind === 'compound') return scanCompound(nodePlan, path, evidenceBudget);
    if (nodePlan.kind === 'array') return scanArray(nodePlan, path, evidenceBudget, arrayCtx);
    return scanObject(nodePlan, path, evidenceBudget, arrayCtx, isRequired);
  }

  const root = scanObject(plan, '', MAX_EVIDENCE_ENTRIES, 0, false);
  if (tooDeep) return;
  const fields = root.ok ? root.value : Object.create(null);
  const evidence = root.ok ? root.evidence : [];
  const rejected = root.rejected;
  return {
    json: {
      fields,
      evidence,
      [DIRECT_JSON_POINTERS]: true,
      ...(rejected.length ? { [DIRECT_JSON_REJECTED]: rejected } : {}),
    },
    matched: evidence.length > 0,
  };
}
