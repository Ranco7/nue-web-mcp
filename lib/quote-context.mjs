import { resultSize } from './output-measure.mjs';

const radius = 96;
export const DEFERRED_QUOTE_NEIGHBORS = Symbol('literal source neighbors awaiting the final view');

export function fitDeferredQuoteNeighbors(view, candidates, args) {
  if (!candidates?.length) return;
  // Only enrich exact hits kept verbatim. Equal text or offsets in a different
  // row or in a projected passage do not establish the same source.
  const visible = new Set(view.results.flatMap(row => row.passages ?? []));
  const neighbors = candidates.filter(({ hit }) => visible.has(hit));
  if (neighbors.length) fitQuoteNeighbors(view, neighbors, args, []);
}

// Retain only the literal neighbors from the same source/fragment. "before"
// ends exactly at the hit's start; "after" begins exactly at its end.
export function quoteNeighbors(text, hits, base = 0) {
  return hits.map(hit => {
    const start = hit.start - base, end = hit.end - base;
    return { hit, left: text.slice(Math.max(0, start - radius), start), right: text.slice(end, end + radius) };
  });
}

export function fitQuoteNeighbors(value, neighbors, args, adjustments) {
  // Measure the original fields, including the clamp report added by the
  // dispatcher. Context must not cause previously deliverable hits to be
  // compacted, archived or dropped. Give every hit the same radius.
  const measured = adjustments.length ? { ...value, adjustments } : value;
  const apply = n => {
    for (const { hit, left, right } of neighbors) {
      const before = (n ? left.slice(-n) : '').replace(/^[\uDC00-\uDFFF]/u, '');
      const after = right.slice(0, n).replace(/[\uD800-\uDBFF]$/u, '');
      if (before.trim()) hit.before = before;
      else delete hit.before;
      if (after.trim()) hit.after = after;
      else delete hit.after;
    }
  };
  apply(radius);
  if (resultSize(measured, args)) return;
  apply(0);
  // A clipped preview already has a fixed archive. Try full context once
  // in the final slack, without repeatedly measuring a tight preview.
  if (value.continuation || value.responseTruncated || !resultSize(measured, args)) return;
  // Each added field is a contiguous extension; both serialized character and
  // UTF-8 costs are monotone (including JSON escapes and Unicode boundaries).
  let low = 0, high = radius - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    apply(mid);
    if (resultSize(measured, args)) low = mid;
    else high = mid - 1;
  }
  apply(low);
}
