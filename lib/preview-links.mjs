// Count '(' after code restoration: visibility filtering, CRLF folding and
// trimming do not change its ordinal. Retain no source text or URL.
export const PREVIEW_LINKS = Symbol('rendered preview destinations');
export const CLIPPED_LINK = Symbol('end of searchable preview');

export function previewLinkTrace(limit) {
  const generated = new Set();
  let ordinal = 0;
  return {
    restore(raw) {
      if (ordinal < limit) {
        for (const [token] of raw.matchAll(/[(\0]/gu)) {
          if (token === '\0') generated.add(ordinal);
          if (++ordinal === limit) break;
        }
      }
      return raw.replaceAll('\0', '(');
    },
    clippedStart(prefix) {
      const start = prefix.lastIndexOf('](');
      if (start < 0 || prefix.indexOf(')', start + 2) >= 0) return;
      const before = prefix.slice(0, start).match(/\(/gu)?.length ?? 0;
      if (generated.has(before)) return start;
    },
  };
}

// At most one suffix per original row, in the existing snapshot's metadata.
// Neither the returned cursor nor the saved JSON pays for internal offsets.
export function previewLinkEnds(rows) {
  if (rows.some(row => row[CLIPPED_LINK] !== undefined))
    return rows.map(row => row[CLIPPED_LINK]).join(',');
}

// Mark the temporary parsed view before selecting rows by URL. Never shorten
// the text that defines source coordinates and the excerpt packing cost.
// Old snapshots have no proof; do not guess from trailing Markdown syntax.
export function markPreviewLinkEnds(rows, linkEnds) {
  const ends = linkEnds.split(',');
  if (ends.length !== rows.length) return;
  for (const [i, row] of rows.entries()) {
    const at = Number(ends[i]);
    if (/^[0-9]{1,5}$/u.test(ends[i]) && row.reader === 'direct' && row.truncated &&
        typeof row.text === 'string' && row.nextOffset === row.text.length && row.text.startsWith('](', at) &&
        row.text.indexOf(')', at + 2) < 0)
      row[CLIPPED_LINK] = at;
  }
}
