import { RESEARCH_SECTION_PROOF, verifiedResearchPassage } from './research-evidence.mjs';

const controls = ['threadId', 'status', 'phase', 'partial', 'resumable', 'nextAction', 'pendingRetries', 'adjustments'];
const location = ['url', 'requestedUrl', 'fragmentStatus', 'finalUrl', 'passageScope', 'query'];
const sourceFields = [...location, 'reader', 'contentKind', 'truncated'];

function selectFields(source, keys) {
  const selected = {};
  for (const key of keys) if (source[key] !== undefined) selected[key] = source[key];
  return selected;
}

function evidenceRecord(record, row, units, fields, questions) {
  const basis = selectFields(record, fields);
  // Identical finalUrl adds no provenance; a distinct address must survive.
  if (basis.finalUrl === basis.url) delete basis.finalUrl;
  const question = questions.get(record.query);
  const passages = [];
  for (const passage of record.passages ?? []) {
    const unit = {
      row, question, mask: question === undefined ? 0 : 1 << question, passage,
      exact: Number(passage.queryMatch === 'exact'),
      verified: Number(verifiedResearchPassage(record[RESEARCH_SECTION_PROOF], passage)),
      order: units.length,
    };
    units.push(unit);
    passages.push(unit);
  }
  return { basis, passages };
}

function subsetForRow(entry, admitted) {
  const passages = entry.main.passages.filter(unit => admitted.has(unit)).map(unit => unit.passage);
  const relatedPassages = [];
  for (const group of entry.related) {
    const chosen = group.passages.filter(unit => admitted.has(unit)).map(unit => unit.passage);
    if (chosen.length) relatedPassages.push({ ...group.basis, passages: chosen });
  }
  // A related quote has its own citation. Its parent is just the enclosing
  // source; an absent primary passage must not imply this job found none.
  return {
    ...(passages.length ? { ...entry.main.basis, passages } : { url: entry.main.basis.url }),
    ...(relatedPassages.length && { relatedPassages }),
  };
}

const encoder = new TextEncoder();
function jsonWidth(value) {
  const raw = JSON.stringify(value);
  return { chars: raw.length, bytes: encoder.encode(raw).length };
}

// On a nonempty object, an extra field is its one-key JSON object minus
// two braces plus a comma. Row replacement similarly changes only that
// serialized row (and, on insertion, the array delimiter).
function fieldWidth(key, value) {
  const { chars, bytes } = jsonWidth({ [key]: value });
  return { chars: chars - 1, bytes: bytes - 1 };
}

// This seed does not use the caller's budget. At the supported 1000/1000
// floor, a JSON byte bound also bounds UTF-16 length. Actual reads always
// check both limits. Four questions bound the number of coverage masks.
const coverageFloor = 1000;
const arraySeparator = { chars: 1, bytes: 1 };
const passagesFieldBytes = fieldWidth('passages', []).bytes;
const relatedFieldBytes = fieldWidth('relatedPassages', []).bytes;

function rowChoices(entry, room) {
  const candidates = [];
  function add(record, main) {
    // A record addresses one query; a floor choice never uses two passages
    // from it. Serialize each basis and passage just once for this search.
    if (!record.passages[0]?.mask) return;
    const base = jsonWidth(record.basis).bytes + passagesFieldBytes;
    for (const unit of record.passages)
      candidates.push({ unit, main, bytes: base + jsonWidth(unit.passage).bytes });
  }
  add(entry.main, true);
  for (const group of entry.related) add(group, false);
  const choices = new Map();
  const selected = new Set();
  function visit(from, mask, exact, verified, mainBytes, relatedBytes) {
    for (let i = from; i < candidates.length; i++) {
      const { unit, main, bytes } = candidates[i];
      if (mask & unit.mask) continue;
      // The first related group opens its array; later groups add a comma.
      // Replacing the URL-only shell with a main proof charges the row once.
      const primary = main ? bytes : mainBytes;
      const related = main ? relatedBytes : (relatedBytes ? relatedBytes + 1 : relatedFieldBytes) + bytes;
      const cost = primary + related + 1;
      if (cost > room) continue;
      const nextMask = mask | unit.mask, nextExact = exact + unit.exact, nextVerified = verified + unit.verified;
      const key = nextMask + '/' + nextExact + '/' + nextVerified;
      selected.add(unit);
      if (!choices.has(key) || cost < choices.get(key).cost)
        choices.set(key, { mask: nextMask, exact: nextExact, verified: nextVerified, cost, units: [...selected] });
      visit(i + 1, nextMask, nextExact, nextVerified, primary, related);
      selected.delete(unit);
    }
  }
  visit(0, 0, 0, 0, jsonWidth({ url: entry.main.basis.url }).bytes, 0);
  return choices.values();
}

function coverageSeed(entries, room) {
  const empty = { mask: 0, exact: 0, verified: 0, cost: 0, units: [] };
  let best = empty;
  if (room <= 0) return best.units;
  let states = new Map([['0/0/0', empty]]);
  for (const entry of entries) {
    const next = new Map(states);
    for (const row of rowChoices(entry, room)) for (const state of states.values()) {
      const cost = state.cost + row.cost;
      if ((state.mask & row.mask) || cost > room) continue;
      const mask = state.mask | row.mask, exact = state.exact + row.exact, verified = state.verified + row.verified;
      const key = mask + '/' + exact + '/' + verified;
      if (!next.has(key) || cost < next.get(key).cost)
        next.set(key, { mask, exact, verified, cost, units: [...state.units, ...row.units] });
    }
    states = next;
  }
  for (const state of states.values()) {
    if ((state.units.length - best.units.length || state.exact - best.exact ||
        state.verified - best.verified || best.cost - state.cost) > 0) best = state;
  }
  return best.units;
}

function proofOrder(a, b) {
  return b.exact - a.exact || b.verified - a.verified || a.order - b.order;
}

function expansionOrder(a, b) {
  return a.extraBytes - b.extraBytes || a.extraChars - b.extraChars ||
    b.unit.exact - a.unit.exact || b.unit.verified - a.unit.verified ||
    a.unit.question - b.unit.question || a.unit.order - b.unit.order;
}

export function researchPreview(full, continuation, { maxChars, maxBytes }) {
  const view = { ...selectFields(full, controls), continuation };
  let { chars, bytes } = jsonWidth(view);
  if (chars > maxChars || bytes > maxBytes)
    throw Error('BUDGET_TOO_SMALL: increase the output budget to include document identifiers');
  function reserve(extraChars, extraBytes) {
    if (chars + extraChars > maxChars || bytes + extraBytes > maxBytes) return false;
    chars += extraChars;
    bytes += extraBytes;
    return true;
  }
  function addWholeField(target, source, key) {
    if (source[key] === undefined) return;
    const amount = fieldWidth(key, source[key]);
    if (reserve(amount.chars, amount.bytes)) target[key] = source[key];
  }

  const units = [];
  const questions = new Map(full.queries.map((query, index) => [query, index]));
  const entries = full.sources.map((source, row) => ({
    main: evidenceRecord(source, row, units, sourceFields, questions),
    related: (source.relatedPassages ?? []).map(group => evidenceRecord(group, row, units, location, questions)),
  }));

  const admitted = new Set();
  const rows = Array(entries.length);
  const widths = Array(entries.length);
  const sourcesField = fieldWidth('sources', []);
  let rowCount = 0, covered = 0;
  function offer(unit) {
    const previous = widths[unit.row];
    admitted.add(unit);
    const row = subsetForRow(entries[unit.row], admitted);
    const width = jsonWidth(row);
    admitted.delete(unit);
    const delimiter = previous ? null : rowCount ? arraySeparator : sourcesField;
    return { unit, row, width,
      extraChars: width.chars - (previous?.chars ?? 0) + (delimiter?.chars ?? 0),
      extraBytes: width.bytes - (previous?.bytes ?? 0) + (delimiter?.bytes ?? 0) };
  }
  function admit({ unit, row, width, extraChars, extraBytes }) {
    if (!reserve(extraChars, extraBytes)) return false;
    if (!widths[unit.row]) rowCount++;
    rows[unit.row] = row;
    widths[unit.row] = width;
    admitted.add(unit);
    covered |= unit.mask;
    return true;
  }
  function* evidenceOrder() {
    for (const unit of coverageSeed(entries, coverageFloor - bytes - sourcesField.bytes + 1))
      yield offer(unit);

    // Add distinct questions before repeats. Rank by the actual marginal
    // JSON cost in this already fixed prefix, never by the remaining budget.
    for (;;) {
      let best;
      for (const unit of units) if (unit.mask && !(unit.mask & covered)) {
        const candidate = offer(unit);
        if (!best || expansionOrder(candidate, best) < 0) best = candidate;
      }
      if (!best) break;
      yield best;
    }
    for (const unit of units.filter(unit => !admitted.has(unit)).sort(proofOrder))
      yield offer(unit);
  }

  // An expanded budget can only extend the prefix of this same snapshot.
  // Skipping a blocked unit here could evict a previous proof on the next call.
  for (const candidate of evidenceOrder()) if (!admit(candidate)) break;

  // These are totals for the whole job, not counts of previewed passages.
  // Optional fields use slack, and never affect the evidence order.
  addWholeField(view, full, 'coverage');
  for (const key of ['queries', 'used', 'budget', 'pageProgress', 'remainingPages', 'nextQuery', 'errors', 'updatedAt'])
    addWholeField(view, full, key);
  for (const key of ['title', 'publishedAt', 'queries', 'preview'])
    for (const [index, row] of rows.entries()) if (row) addWholeField(row, full.sources[index], key);
  if (rowCount) view.sources = rows.filter(Boolean);
  return view;
}
