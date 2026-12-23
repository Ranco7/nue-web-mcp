import { schemaCheck } from './local-extraction.mjs';

// The marker is internal; JSON supplied by a provider cannot set it.
export const DIRECT_JSON_POINTERS=Symbol('exact direct JSON evidence pointers');

function decimalKey(raw) {
  const match=/^([+-]?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/u.exec(raw);
  if(!match)return;
  const [,sign,whole,fraction='',power='0']=match;
  const negative=sign==='-'?'-':'';
  const exponent=Number(power);
  if(!Number.isSafeInteger(exponent)||Math.abs(exponent)>1024)return;
  const significant=(whole+fraction).replace(/^0+/u,'');
  if(!significant)return negative+'0';
  let end=significant.length;
  while(significant[end-1]==='0')end--;
  return negative+significant.slice(0,end)+'e'+(exponent-fraction.length+significant.length-end);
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

export function sameDirectJSONLiteral(quote,value) {
  let parsed;
  try{parsed=JSON.parse(quote);}catch{return false;}
  if(!Object.is(parsed,value))return false;
  if(typeof value==='number')return sameNumberLiteral(quote,value);
  return value===null||typeof value==='string'||typeof value==='boolean';
}

const pointer=k=>k.replace(/~/g,'~0').replace(/\//g,'~1');
const types=new Set(['string','boolean','number','integer','null']);
const objKeys=new Set(['type','properties','required','additionalProperties','title','description']);
const leafKeys=new Set(['type','title','description']);
const object = x=>x!==null&&typeof x==='object'&&!Array.isArray(x);

// Shadow projection profile, not a schema dialect or validator.
export function explicitJsonPlan(schema) {
  let budget=64, nested=false;
  function visit(s,depth) {
    if(!object(s)||depth>8||--budget<0)return;
    if(s.type==='object'){
      if(!Object.keys(s).every(k=>objKeys.has(k))||!object(s.properties)||
         (Object.hasOwn(s,'additionalProperties')&&typeof s.additionalProperties!=='boolean')||
         (Object.hasOwn(s,'required')&&(!Array.isArray(s.required)||new Set(s.required).size!==s.required.length||
           s.required.some(k=>typeof k!=='string'||!Object.hasOwn(s.properties,k)))))return;
      const keys=Object.keys(s.properties);
      if(!keys.length)return;
      const children=keys.map(k=>[k,visit(s.properties[k],depth+1)]);
      if(children.some(([,child])=>!child))return;
      if(depth>0)nested=true;
      return {children, childMap: new Map(children)};
    }
    if(!types.has(s.type)||!Object.keys(s).every(k=>leafKeys.has(k)))return;
    return {accepts:schemaCheck(s)};
  }
  const plan=visit(schema,0);
  return nested&&plan?.children ? plan : undefined;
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
// enforces the depth<=64 guard across the whole document, and extracts exact
// source offsets only for keys requested in `plan` without building an AST.
export function projectDirectJSON(body, plan) {
  if (body.length > 256 * 1024) return;
  let parsedRoot;
  try { parsedRoot = JSON.parse(body); } catch { return; }
  if (!object(parsedRoot)) return;
  const len = body.length;
  let i = skipWs(body, 0, len);
  if (i >= len || body.charCodeAt(i) !== 123) return; // '{'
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
      if (++depth > 64) { tooDeep = true; return; }
      i++;
      while (i < len && depth > startDepth) {
        const ch = body.charCodeAt(i);
        if (ch === 34) {
          i = scanStringEnd(body, i);
        } else if (ch === 123 || ch === 91) {
          if (++depth > 64) { tooDeep = true; return; }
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

  function scanObject(scope, path) {
    if (++depth > 64) { tooDeep = true; return undefined; }
    i++; // consume '{'
    const childMap = scope.childMap;
    const found = new Map();
    for (;;) {
      i = skipWs(body, i, len);
      if (body.charCodeAt(i) === 125) { // '}'
        i++;
        depth--;
        break;
      }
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
        found.set(key, DUPLICATE);
        skipValue();
      } else if (childPlan.accepts) {
        const valStart = i;
        const c = body.charCodeAt(i);
        if (c === 123 || c === 91) {
          skipValue();
          found.set(key, null);
        } else {
          skipValue();
          const quote = body.slice(valStart, i);
          let val, ok = false;
          if (quote.length <= 512) {
            try {
              val = JSON.parse(quote);
              ok = childPlan.accepts(val) && sameDirectJSONLiteral(quote, val);
            } catch { /* invalid */ }
          }
          found.set(key, ok ? { value: val, evidence: [{ path: path + '/' + pointer(key), quote, at: valStart }] } : null);
        }
      } else if (body.charCodeAt(i) === 123) {
        const sub = scanObject(childPlan, path + '/' + pointer(key));
        found.set(key, sub ?? null);
      } else {
        skipValue();
        found.set(key, null);
      }
      if (tooDeep) return undefined;
      i = skipWs(body, i, len);
      if (body.charCodeAt(i) === 44) i++; // ','
    }
    const fields = Object.create(null);
    const evidence = [];
    let hasFields = false;
    for (const [key] of scope.children) {
      const entry = found.get(key);
      if (!entry || entry === DUPLICATE) continue;
      fields[key] = entry.value;
      for (let e = 0; e < entry.evidence.length; e++) evidence.push(entry.evidence[e]);
      hasFields = true;
    }
    return hasFields ? { value: fields, evidence } : undefined;
  }

  const root = scanObject(plan, '');
  if (tooDeep) return;
  const fields = root?.value ?? Object.create(null);
  const evidence = root?.evidence ?? [];
  return { json: { fields, evidence, [DIRECT_JSON_POINTERS]: true }, matched: evidence.length > 0 };
}
