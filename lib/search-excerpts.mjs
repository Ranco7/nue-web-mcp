import { queryTerms } from './query-terms.mjs';
import { findEvidencePassages, quotedEvidenceQuery } from './passages.mjs';
import {
  bestExample,
  codeTerms,
  exampleExcerpt,
  fences,
  supplementExamples,
  rawAnchor,
  redundant,
  makeRedundantMatcher,
} from './structured-excerpts.mjs';
// Keep retained evidence private to the local renderer, including through row spreads during ranking.
export const upstreamExcerpt = Symbol('upstream search excerpt');
// Set only when the primary snippet borrows from a known non-alias document.
export const snippetOrigin = Symbol('provider and document of borrowed search snippet');
export function borrowedSnippetSource(row) {
  return row[snippetOrigin] && row.snippet?.trim() ? row[snippetOrigin] : undefined;
}
// An automatically cleaned citation may differ even when no long excerpt was kept.
export const upstreamSearchUrls = Symbol('upstream search URLs');
export function savedSearchLocations(row) {
  const locations = row[upstreamSearchUrls];
  if (!locations) return {};
  const [original,...aliases] = locations;
  const extra = aliases.filter(url => url !== row.url && !row.alternateUrls?.includes(url));
  return { ...(original !== row.url && { sourceUrl: original }),
    ...(extra.length > 0 && { alternateUrls: [...(row.alternateUrls ?? []), ...extra] }) };
}
const retainedLimit = 24000;
const baseLimit = 800;
export const excerptCeiling = 2800;

function sliceText(text, start, end) {
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(text[start] ?? '')) start++;
  if (/[\uD800-\uDBFF]/u.test(text[end - 1] ?? '')) end--;
  return text.slice(start, end);
}

export function retainExcerpt(text, url) {
  return {
    url,
    text: sliceText(text, 0, Math.min(text.length, retainedLimit)),
    truncated: text.length > retainedLimit,
  };
}

// Reserve the existing 800-unit allowance for every result. Distribute only unused space.
export function excerptLimits(sizes) {
  const ceilings = sizes.map((size) => Math.min(excerptCeiling, size));
  const limits = ceilings.map((size) => Math.min(baseLimit, size));
  let spare =
    sizes.length * baseLimit - limits.reduce((sum, size) => sum + size, 0);
  while (spare > 0) {
    const weights = limits.map((size, i) =>
      size < ceilings[i] ? 1 / Math.sqrt(i + 1) : 0,
    );
    const weight = weights.reduce((a, b) => a + b, 0);
    if (!weight) break;
    const before = spare;
    for (let i = 0; i < limits.length; i++) {
      const extra = Math.min(
        ceilings[i] - limits[i],
        Math.floor((before * weights[i]) / weight),
      );
      limits[i] += extra;
      spare -= extra;
    }
    if (spare === before) break;
  }
  return limits;
}

const proseCodeRx = /~~~|```|^(?: {4}|\t)\S/mu;
const proseSentenceRx = /(?:[!?。！？]|\.(?=\s)|\n{2,}|\s\.\.\.\s)/gu;

function hasAsciiDigit(text, start, end) {
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c >= 48 && c <= 57) return true;
  }
  return false;
}

export function proseExcerpt(raw, terms, limit, prior) {
  if (raw.length <= limit || proseCodeRx.test(raw)) return prior;
  const spans = [];
  let left = 0;
  function capture(end) {
    let s = left, e = end;
    while (s < e) {
      const c = raw.charCodeAt(s);
      if (c === 32 || c === 10 || c === 9 || c === 13 || c === 12 || c === 11) s++;
      else if (c >= 160 && /\s/u.test(raw[s])) s++;
      else break;
    }
    while (e > s) {
      const c = raw.charCodeAt(e - 1);
      if (c === 32 || c === 10 || c === 9 || c === 13 || c === 12 || c === 11) e--;
      else if (c >= 160 && /\s/u.test(raw[e - 1])) e--;
      else break;
    }
    const len = e - s;
    if (len >= 20 && len <= limit) {
      spans.push({ start: s, end: e, text: raw.slice(s, e), score: 0 });
    }
    left = end;
  }
  proseSentenceRx.lastIndex = 0;
  let match;
  while ((match = proseSentenceRx.exec(raw)) !== null) {
    capture(match.index + match[0].length);
  }
  capture(raw.length);
  if (spans.length < 2) return prior;
  if (!terms.length) return prior;
  const rawLower = raw.toLowerCase();
  const sameLen = rawLower.length === raw.length;
  if (sameLen) {
    const activeTerms = [], activeLens = [], nextPos = [];
    for (let t = 0; t < terms.length; t++) {
      const term = terms[t];
      const at = rawLower.indexOf(term);
      if (at !== -1) {
        activeTerms.push(term);
        activeLens.push(term.length);
        nextPos.push(at);
      }
    }
    const nTerms = activeTerms.length;
    for (let i = 0; i < spans.length; i++) {
      const span = spans[i];
      const sStart = span.start, sEnd = span.end;
      let coverage = 0;
      for (let t = 0; t < nTerms; t++) {
        let at = nextPos[t];
        if (at === -1) continue;
        if (at < sStart) {
          at = rawLower.indexOf(activeTerms[t], sStart);
          nextPos[t] = at;
          if (at === -1) continue;
        }
        if (at + activeLens[t] <= sEnd) coverage++;
      }
      span.score =
        2 * coverage + 3 / Math.sqrt(1 + i) + (hasAsciiDigit(raw, sStart, sEnd) ? 0.3 : 0);
    }
  } else {
    for (let i = 0; i < spans.length; i++) {
      const span = spans[i];
      const text = span.text.toLowerCase();
      let coverage = 0;
      for (let t = 0; t < terms.length; t++) if (text.includes(terms[t])) coverage++;
      span.score =
        2 * coverage + 3 / Math.sqrt(1 + i) + (/\d/.test(text) ? 0.3 : 0);
    }
  }
  const selected = [];
  let size = 0;
  for (const span of spans.sort(
    (a, b) => b.score - a.score || a.start - b.start,
  )) {
    if (
      size + span.text.length + (size ? 5 : 0) > limit ||
      selected.some((x) => x.text.includes(span.text))
    )
      continue;
    selected.push(span);
    size += span.text.length + (size ? 5 : 0);
  }
  if (size < Math.min(prior.length * 0.7, limit * 0.7)) return prior;
  selected.sort((a, b) => a.start - b.start);
  let result = selected[0].text;
  for (let i = 1; i < selected.length; i++) {
    const last = selected[i - 1],
      next = selected[i];
    const gap = raw.slice(last.start + last.text.length, next.start);
    result += (!gap.trim() && gap.length <= 5 ? gap : ' […] ') + next.text;
  }
  return result;
}
export function rankedLimits(sizes) {
  const weights = [1280, 1040, 720, 520, 440].slice(0, sizes.length);
  const total = weights.reduce((a, b) => a + b, 0);
  const target = weights.map((w) =>
    Math.floor((sizes.length * 800 * w) / total),
  );
  if (sizes.length === 1) return [Math.min(sizes[0], excerptCeiling)];
  const allocation = sizes.map((s, i) => Math.min(s, target[i]));
  let spare = sizes.length * 800 - allocation.reduce((a, b) => a + b, 0);
  for (let i = 0; i < allocation.length && spare > 0; i++) {
    const add = Math.min(excerptCeiling - allocation[i], sizes[i] - allocation[i], spare);
    allocation[i] += add;
    spare -= add;
  }
  return allocation;
}

// A wholly quoted query asks for particular words. Lead with their literal
// source context so a compact display cannot prefer a scattered word match.
// Defer fenced examples to the structured renderer; never cut their fences.
function quotedProseWindow(raw, query, literal, limit, ordinary) {
  if (!literal || literal.length > limit || !raw.includes(literal) ||
      /^ {0,3}(?:`{3,}|~{3,})/mu.test(raw)) return;
  const context = 96;
  // The normal renderer may already lead with these words and useful context.
  if (ordinary.includes(literal) && findEvidencePassages(ordinary, query)[0]?.end <= context) return;
  const hit = findEvidencePassages(raw, query)[0];
  if (!hit) return; // e.g. a Markdown link destination, not visible prose
  // Keep the nearby sentence, not an entire page worth of unrelated text.
  const flank = Math.min(context, Math.floor((limit - literal.length) / 2));
  const before = raw.slice(Math.max(0, hit.start - flank), hit.start);
  const lead = before.split(/(?:[.!?]\s+|[。！？]\s*|\n+)/u).at(-1);
  const after = raw.slice(hit.end, hit.end + flank);
  const stop = /[.!?](?=\s|$)|[。！？]|\n/u.exec(after);
  const end = /[。！？]$/u.test(literal) || (/[.!?]$/u.test(literal) && /^\s/u.test(after))
    ? hit.end : hit.end + (stop ? stop.index + Number(stop[0] !== '\n') : after.length);
  return sliceText(raw, hit.start - lead.length, end);
}

export function expandSnippets(rows, query = '', automatic = true) {
  const literal = automatic ? quotedEvidenceQuery(query) : undefined;
  const proseTerms = automatic
    ? queryTerms(query.slice(0, 1200))
        .filter((t) => t.length > 1)
        .slice(0, 40)
    : [];
  const terms = codeTerms(query),
    seen = new Set();
  const wantsExample =
    /code example|example code|show.*code|代码|示例|コード例|exemple de code/i.test(
      query,
    );
  for (let start = 0; start < rows.length; start += 5) {
    const group = rows.slice(start, start + 5);
    const sizes = group.map(
      (row) => (row[upstreamExcerpt]?.text ?? row.snippet ?? '').length,
    );
    const prose =
      proseTerms.length > 0 &&
      !group.some((r) => /~~~|```/u.test(r[upstreamExcerpt]?.text ?? ''));
    const limits =
      prose && (group.length === 5 || start === 0)
        ? rankedLimits(sizes)
        : excerptLimits(sizes);
    // The first five rows share 4,000 units even if a supplier returns fewer documents.
    let spare =
      (start === 0 ? 5 : group.length) * 800 -
      limits.reduce((a, b) => a + b, 0);
    for (const [i, row] of group.entries()) {
      // A truthy retained excerpt on the preferred row will replace the
      // borrowed text. The synthetic excerpt created below instead uses that
      // same borrowed text; it keeps the origin even if it is shortened.
      if (row[snippetOrigin] && row[upstreamExcerpt]?.text) delete row[snippetOrigin];
      if (
        prose &&
        !row[upstreamExcerpt] &&
        (row.snippet?.length ?? 0) > limits[i]
      )
        row[upstreamExcerpt] = retainExcerpt(row.snippet, row.url);
      const raw = row[upstreamExcerpt]?.text;
      if (!raw) continue;
      const spans = prose ? [] : fences(raw);
      const span = bestExample(spans, terms, seen, wantsExample);
      if (raw.length <= limits[i]) {
        row.snippet = raw;
        if (span) seen.add(span.key);
        continue;
      }
      // A complete early example can borrow unused capacity, then a bounded share from later rows.
      if (span && i < 2) {
        const needed = span.end - span.start - limits[i] - spare;
        const donors = limits
          .slice(i + 1)
          .reduce(
            (sum, n, k) =>
              sum +
              (group[i + 1 + k][upstreamExcerpt] ? Math.max(0, n - 400) : 0),
            0,
          );
        if (needed > 0 && needed <= donors) {
          let left = needed;
          for (let j = limits.length - 1; j > i && left > 0; j--) {
            if (!group[j][upstreamExcerpt]) continue;
            const amount = Math.min(left, Math.max(0, limits[j] - 400));
            limits[j] -= amount;
            spare += amount;
            left -= amount;
          }
        }
      }
      if (span && span.end - span.start <= limits[i] + spare) {
        const additional = Math.max(0, span.end - span.start - limits[i]);
        limits[i] += additional;
        spare -= additional;
        row.snippet = exampleExcerpt(raw, span, limits[i], terms, spans);
        seen.add(span.key);
        row.snippet = supplementExamples(
          raw,
          row.snippet,
          span,
          terms,
          Math.min(excerptCeiling, limits[i] + spare),
          seen,
          spans,
        );
        spare += limits[i] - row.snippet.length;
        continue;
      }
      const anchor = rawAnchor(raw, row.snippet ?? '');
      const left = Math.min(anchor, Math.max(0, raw.length - limits[i]));
      const window = sliceText(
        raw,
        left,
        Math.min(raw.length, left + limits[i]),
      );
      row.snippet = prose
        ? proseExcerpt(raw, proseTerms, limits[i], window)
        : window;
      if (literal)
        row.snippet = quotedProseWindow(raw, query, literal, limits[i], row.snippet) ?? row.snippet;
    }
  }
  for (const row of rows) {
    if (!row.evidence) continue;
    const isRedundant = makeRedundantMatcher([row.snippet ?? '']);
    row.evidence = row.evidence.filter((e) => !isRedundant(e.text));
    if (!row.evidence.length) delete row.evidence;
  }
  return rows;
}
export function searchPreview(rows) {
  const results = rows.map(({ id, title, url, snippet = '', publishedAt }) => ({
    id,
    title,
    url,
    snippet,
    publishedAt,
  }));
  if (
    !rows.some(
      (row, i) =>
        row[upstreamExcerpt] &&
        (row[upstreamExcerpt].text !== results[i].snippet ||
          row[upstreamExcerpt].truncated),
    )
  )
    return { results };
  const expanded = results.map((row, i) => {
    const source = rows[i][upstreamExcerpt];
    const locations = savedSearchLocations(rows[i]);
    if (!source) return { ...row, ...locations };
    return {
      ...row, ...locations,
      snippet: source.text,
      ...(source.url !== row.url ? { sourceUrl: source.url } : {}),
      ...(source.truncated ? { excerptTruncated: true } : {}),
    };
  });
  return { results, expanded };
}
