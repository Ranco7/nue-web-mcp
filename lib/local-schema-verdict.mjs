import { z } from 'zod';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const primitive = value => value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value);
const types = {
  object, array: Array.isArray, null: value => value === null,
  string: value => typeof value === 'string', boolean: value => typeof value === 'boolean',
  number: Number.isFinite, integer: Number.isInteger,
};
const draft2020 = 'https://json-schema.org/draft/2020-12/schema';
const draft7 = 'http://json-schema.org/draft-07/schema#';
const knownDialect = dialect => dialect === draft2020 || dialect === draft7;
const formats = new Map([['date', z.iso.date()], ['date-time', z.iso.datetime({ offset: true })]]);
const annotations = new Set(['$schema', '$id', '$comment', '$defs', 'definitions',
  'title', 'description', 'default', 'examples', 'readOnly', 'writeOnly', 'deprecated']);
const lengths = new Set(['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties']);
const limits = new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']);
const schemaMaps = new Set(['properties', 'patternProperties', 'definitions']);
const modernMaps = new Set(['$defs', 'dependentSchemas']);
const combinations = new Set(['allOf', 'anyOf', 'oneOf']);
const subschemas = new Set(['additionalProperties', 'contains', 'propertyNames', 'if', 'then', 'else', 'not']);
const modernSubschemas = new Set(['unevaluatedItems', 'unevaluatedProperties', 'contentSchema']);
const strings = new Set(['$schema', '$id', '$comment', '$ref', 'title', 'description', 'format', 'contentEncoding', 'contentMediaType']);
const modernStrings = new Set(['$anchor', '$dynamicAnchor', '$dynamicRef', '$recursiveAnchor', '$recursiveRef']);
const list = values => Array.isArray(values) && values.every(value => typeof value === 'string') &&
  new Set(values).size === values.length;
const kinds = rule => Array.isArray(rule) ? rule : [rule];
const size = value => Number.isInteger(value) && value >= 0;
const dialectFor = (schema, inherited) => Object.hasOwn(schema, '$schema') ? schema.$schema : inherited;
const childList = (rules, child) => Array.isArray(rules) && rules.length > 0 && rules.every(child);

function patternFor(value) {
  if (typeof value !== 'string') return;
  try { return new RegExp(value, 'u'); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
}

// Shape is independent of which properties/branches the returned instance uses.
// Only recurse into standard subschema slots, not examples/defaults/extensions.
// This checks known keyword shapes, not arbitrary vocabularies or reference targets.
function validShape(schema, inherited = draft2020, depth = 0) {
  if (typeof schema === 'boolean') return true;
  if (!object(schema) || depth >= 32) return false;
  const dialect = dialectFor(schema, inherited);
  if (!knownDialect(dialect)) return typeof dialect === 'string';
  const modern = dialect === draft2020;
  const child = def => validShape(def, dialect, depth + 1);
  return Object.entries(schema).every(([key, rule]) => {
    if (schemaMaps.has(key) || (modern && modernMaps.has(key)))
      return object(rule) && Object.values(rule).every(child) &&
        (key !== 'patternProperties' || Object.keys(rule).every(patternFor));
    if (combinations.has(key) || (modern && key === 'prefixItems')) return childList(rule, child);
    if (subschemas.has(key) || (modern && modernSubschemas.has(key)) || (!modern && key === 'additionalItems'))
      return child(rule);
    if (key === 'items') return !modern && Array.isArray(rule) ? childList(rule, child) : child(rule);
    if (key === 'dependencies')
      return object(rule) && Object.values(rule).every(dep => list(dep) || child(dep));
    if (modern && key === 'dependentRequired') return object(rule) && Object.values(rule).every(list);
    if (key === 'type') return list(kinds(rule)) && kinds(rule).length > 0 && kinds(rule).every(k => Object.hasOwn(types, k));
    if (key === 'required') return list(rule);
    if (key === 'pattern') return Boolean(patternFor(rule));
    if (key === 'enum') return Array.isArray(rule) && (modern || rule.length > 0);
    if (key === 'examples') return Array.isArray(rule);
    if (strings.has(key) || (modern && modernStrings.has(key))) return typeof rule === 'string';
    if (key === 'readOnly' || key === 'writeOnly' || key === 'uniqueItems' || (modern && key === 'deprecated'))
      return typeof rule === 'boolean';
    if (lengths.has(key) || (modern && (key === 'minContains' || key === 'maxContains'))) return size(rule);
    if (limits.has(key)) return Number.isFinite(rule);
    if (key === 'multipleOf') return Number.isFinite(rule) && rule > 0;
    return true;
  });
}

// A deliberately small assertion subset for the final, evidence-backed
// result. The extraction converter is not a JSON Schema verifier.
function verify(schema, value, required, inherited = draft2020) {
  if (typeof schema === 'boolean') return schema;
  const dialect = dialectFor(schema, inherited);
  // In draft-07 the reference displaces all sibling assertions, including
  // required. We do not resolve refs (including local refs) in this verifier.
  if (!knownDialect(dialect) || (dialect === draft7 && Object.hasOwn(schema, '$ref'))) return;

  let valid = value !== undefined, unverified = false;
  const apply = result => {
    if (result === undefined) unverified = true;
    else if (!result) valid = false;
  };
  const child = (def, item, sameInstance) => verify(def, item, sameInstance ? required : undefined, dialect);

  for (const [key, rule] of Object.entries(schema)) {
    if (annotations.has(key)) continue;
    if (key === 'type') {
      apply(kinds(rule).some(kind => types[kind](value)));
    } else if (key === 'required') {
      if (object(value)) {
        for (const name of rule) required?.add(name);
        apply(rule.every(name => Object.hasOwn(value, name)));
      }
    } else if (key === 'properties') {
      if (object(value)) for (const [name, def] of Object.entries(rule))
        if (Object.hasOwn(value, name)) apply(child(def, value[name]));
    } else if (key === 'additionalProperties') {
      // Extra keys can be covered by patterns that we do not evaluate.
      if (Object.hasOwn(schema, 'patternProperties')) apply(undefined);
      else if (object(value)) for (const [name, item] of Object.entries(value))
        if (!Object.hasOwn(schema.properties ?? {}, name)) apply(child(rule, item));
    } else if (key === 'allOf') {
      for (const def of rule) apply(child(def, value, true));
    } else if (key === 'items') {
      if (Array.isArray(rule) || Object.hasOwn(schema, 'prefixItems')) apply(undefined);
      else if (Array.isArray(value)) for (const item of value) apply(child(rule, item));
    } else if (key === 'enum' || key === 'const') {
      const accepted = key === 'const' ? [rule] : rule;
      apply(accepted.every(primitive) ? accepted.includes(value) : undefined);
    } else if (key === 'format') {
      const check = formats.get(rule);
      if (!check) apply(undefined);
      else if (typeof value === 'string') {
        // Keep the existing format-as-assertion contract without making a
        // verdict about special RFC 3339 cases such as leap seconds.
        const timestamp = value.toUpperCase();
        apply(value.startsWith('0000-') || (rule === 'date-time' && /T\d\d:\d\d:60/.test(timestamp))
          ? undefined : check.safeParse(timestamp).success);
      }
    } else if (key === 'pattern') {
      if (typeof value === 'string') apply(patternFor(rule).test(value));
    } else if (lengths.has(key)) {
      const length = key.endsWith('Length') && typeof value === 'string' ? [...value].length
        : key.endsWith('Items') && Array.isArray(value) ? value.length
        : key.endsWith('Properties') && object(value) ? Object.keys(value).length : undefined;
      if (length !== undefined) apply(key.startsWith('min') ? length >= rule : length <= rule);
    } else if (limits.has(key)) {
      if (Number.isFinite(value)) apply(key === 'minimum' ? value >= rule : key === 'maximum' ? value <= rule
        : key === 'exclusiveMinimum' ? value > rule : value < rule);
    } else apply(undefined);
  }
  return unverified ? undefined : valid;
}

export function verifyLocalSchema(schema, fields) {
  if (!validShape(schema)) return {};
  const required = new Set();
  const matches = verify(schema, fields, required);
  // An independently known missing requirement is a failure even if an
  // adjacent assertion was not evaluated (e.g. a draft 2020-12 reference).
  const missingRequired = object(fields) && [...required].some(key => !Object.hasOwn(fields, key));
  return { matches: missingRequired ? false : matches, required };
}
