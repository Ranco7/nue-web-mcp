// Lookup only the payload already loaded by readOutput. Cache lifetime, source
// identity validation and offset continuation remain with the archive owner.
import { resultSize, scalarBoundary } from './output-measure.mjs';
import { compactDirectObservation } from './direct-representation.mjs';
import { compactFragmentRequest, requestedReadUrl, sectionFragment, unscopedDocumentUrl } from './page-url.mjs';
import { CLIPPED_LINK, markPreviewLinkEnds } from './preview-links.mjs';
import { searchableEvidence } from './passages.mjs';

function findView(raw, args, adjustments) {
  const output = { id: args.id, offset: 0, text: '', totalChars: raw.length, matches: [], moreMatches: false,
    ...(adjustments?.length ? { adjustments } : {}) };
  if (!resultSize(output, args)) throw Error('BUDGET_TOO_SMALL: increase the output budget to find evidence');
  return output;
}

function findMatchIdentity({ url, fragmentStatus, requestedUrl }) {
  return { url, ...(fragmentStatus && { fragmentStatus, requestedUrl }) };
}

function findMatchWindow(identity, { p, hit, after }, distance) {
  const lo = scalarBoundary(p.text, Math.max(0, hit - distance));
  const hi = scalarBoundary(p.text, Math.min(p.text.length, after + distance));
  return { ...identity, start: p.start + lo, end: p.start + hi, text: p.text.slice(lo, hi),
    matchStart: p.start + hit, matchEnd: p.start + after };
}

function fitFindMatch(output, args, match, index = output.matches.length) {
  const full = findMatchIdentity(match);
  const compact = compactFragmentRequest(full);
  const previous = output.matches[index];
  for (const identity of compact === full ? [full] : [full, compact]) {
    for (const distance of [180, 95, 45, 15, 0]) {
      output.matches[index] = findMatchWindow(identity, match, distance);
      if (resultSize(output, args)) return true;
    }
  }
  if (previous) output.matches[index] = previous;
  else output.matches.pop();
  return false;
}

function fitFindSet(output, args, selected) {
  const exact = selected.map(match => findMatchWindow(findMatchIdentity(match), match, 0));
  const compact = exact.map(compactFragmentRequest);
  if (compact.every((match, i) => match === exact[i])) return false;
  // An earlier full address or context can crowd out another literal hit.
  // Reserve every selected hit first, and then spend any remaining budget on
  // full addresses and nearby text. Never mutate the accepted set on failure.
  const trial = { ...output, matches: exact };
  if (!resultSize(trial, args)) {
    trial.matches = compact;
    if (!resultSize(trial, args)) return false;
  }
  for (let i = 0; i < selected.length; i++) fitFindMatch(trial, args, selected[i], i);
  output.matches.splice(0, output.matches.length, ...trial.matches);
  return true;
}

export function findInPlainSource(raw, sourceUrl, args, adjustments) {
  const literal = args.find.trim();
  if (literal.length < 2) throw Error('BAD_REQUEST: find must contain at least two visible characters');
  const output = findView(raw, args, adjustments);
  const p = { start: 0, text: raw };
  let from = 0, found = 0;
  for (;;) {
    const hit = raw.indexOf(literal, from);
    if (hit < 0) break;
    const after = hit + literal.length;
    from = after;
    // Do not report a query that matches only half of an astral character.
    if (scalarBoundary(raw, hit) !== hit || scalarBoundary(raw, after) !== after) continue;
    if (++found > 8) { output.moreMatches = true; break; }
    if (!fitFindMatch(output, args, { url: sourceUrl, p, hit, after })) output.moreMatches = true;
  }
  return output;
}

// Only compare spellings of a supported section ID. In particular, do not
// canonicalize the document path, query, origin, browser directives, or routes.
const sectionSpelling = /^(?:[\p{L}\p{M}\p{N}_.:-]|%[\da-f]{2})+$/iu;
function archivedSectionSpelling(url) {
  const hash = url.indexOf('#');
  if (hash < 0 || !sectionSpelling.test(url.slice(hash + 1))) return;
  const id = sectionFragment(url);
  if (id === undefined) return;
  return { document: url.slice(0, hash), id };
}

function matchArchivedSectionSpelling(rows, sourceUrl) {
  const selected = archivedSectionSpelling(sourceUrl);
  if (!selected) return [];
  const candidates = rows.filter(row => {
    // An older compact row can represent its input as the same document
    // plus a literal unresolved/unscoped fragment. Count it for ambiguity,
    // but never give that unverified row new evidence lookup behavior.
    const recorded = row.requestedUrl ?? (row.unresolvedFragment || row.unscopedFragment
      ? row.url + (row.unresolvedFragment || row.unscopedFragment) : row.url);
    const other = archivedSectionSpelling(recorded);
    return other?.document === selected.document && other.id === selected.id;
  });
  // An absent/failed/unresolved row still makes the spelling ambiguous.
  if (candidates.length > 1)
    throw Error('BAD_REQUEST: this section spelling belongs to several saved inputs; pass one exact requestedUrl');
  const row = candidates[0];
  if (row?.reader === 'direct' && row.passageScope?.kind === 'fragment' &&
      !row.partialSource && !row.fragmentStatus && !row.unresolvedFragment && !row.unscopedFragment)
    return candidates;
  return [];
}

export function findInReadSnapshot(raw, args, adjustments, linkEnds) {
  const value = JSON.parse(raw);
  if (linkEnds) markPreviewLinkEnds(value.results, linkEnds);
  let scoped = value.results;
  if (args.sourceUrl !== undefined) {
    scoped = value.results.filter(row => requestedReadUrl(row) === args.sourceUrl);
    if (!scoped.length) {
      // A displayed fallback URL is also unambiguous if only one input used
      // it. Never silently combine two independently read representations.
      scoped = value.results.filter(row => (row.requestedUrl || row.unresolvedFragment || row.unscopedFragment) && row.url === args.sourceUrl);
      if (scoped.length > 1)
        throw Error('BAD_REQUEST: this document URL belongs to several saved inputs; pass one exact requestedUrl');
      if (!scoped.length) scoped = matchArchivedSectionSpelling(value.results, args.sourceUrl);
      if (!scoped.length)
        throw Error('BAD_REQUEST: sourceUrl must exactly match a requested URL in the saved result');
    }
  }
  const literal = args.find.trim();
  if (literal.length < 2) throw Error('BAD_REQUEST: find must contain at least two visible characters');
  const escaped = literal.split(/\s+/u)
    .map(x=>x.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('\\s+');
  const occurrences = new RegExp(escaped,'giu');
  const literalMatch = new RegExp('^'+escaped+'$','iu');
  const output = findView(raw, args, adjustments);
  if (args.sourceUrl !== undefined && scoped.every(row => row.partialSource)) {
    const hint = scoped.some(row => row.text?.length)
      ? 'use findArchive to locate its saved text'
      : 'no fragment text was retained in this saved result';
    const subject = scoped.every(row => compactDirectObservation(row.partialSource) === 'HTTP 206')
      ? 'an HTTP 206 fragment' : 'the observed response';
    throw Error(`BAD_REQUEST: ${subject} has no verified source coordinates; ` + hint);
  }
  const { matches } = output, seen = new Set(), candidates = [];
  let moreMatches = false;
  for (const row of scoped) {
    if (row.partialSource) continue; // The observed body is not a publisher prefix.
    const rowHits=[];
    const evidenceEnd = row[CLIPPED_LINK] ?? Infinity;
    const requested = requestedReadUrl(row);
    // URL-only saved prefixes and older first-window snapshots were also
    // document reads. A find must not manufacture a section citation.
    const documentUrl = row.passageScope?.kind !== 'fragment' && unscopedDocumentUrl(requested, row.finalUrl, row.reader);
    const url = row.requestedUrl || row.unresolvedFragment || row.unscopedFragment ? row.url : documentUrl || row.url;
    const fragmentStatus = row.fragmentStatus ?? (row.unresolvedFragment ? 'unresolved'
      : row.unscopedFragment ? 'not_scoped'
      : documentUrl ? (row.passageScope?.kind === 'first_window' ? 'unresolved' : 'not_scoped') : undefined);
    // A URL-only batch stores the reader's prefix from offset 0 instead of passages.
    // Search only what was actually saved, never URLs, metadata or unread source text.
    const spans = row.passages ?? (typeof row.text === 'string'
      ? [{ start: 0, end: row.text.length, text: row.text }] : []);
    for (const p of spans) {
      if (typeof p.text!=='string' || !Number.isSafeInteger(p.start) || p.start<0 ||
          p.end-p.start!==p.text.length) continue;
      occurrences.lastIndex = 0;
      if (!occurrences.test(p.text)) continue;
      occurrences.lastIndex = 0;
      const visible = searchableEvidence(p.text);
      let m;
      while ((m = occurrences.exec(visible)) !== null) {
        const hit = m.index, after = hit+m[0].length;
        // A term in a Markdown destination or joined across it is not readable evidence.
        if (!literalMatch.test(p.text.slice(hit,after))) continue;
        const key = requested+'|'+(p.start+hit)+'|'+(p.start+after);
        if (seen.has(key)) continue;
        seen.add(key);
        rowHits.push({url,p,hit,after,fragmentStatus,requestedUrl:requested,inDestination:after>evidenceEnd});
        if(rowHits.length>=9){moreMatches=true;break;}
      }
      if(rowHits.length>=9)break;
    }
    if(rowHits.length)candidates.push(rowHits);
  }
  // Give matching sources a turn before spending output on the same source.
  const selected = [], visible = linkEnds ? [] : undefined;
  for (let i=0; i<9; i++)for (const list of candidates) {
    const m=list[i];
    if(!m)continue;
    if (visible && !m.inDestination) visible.push(m);
    if(matches.length>=8){moreMatches=true;continue;}
    if (fitFindMatch(output, args, m) || fitFindSet(output, args, [...selected, m])) selected.push(m);
    else moreMatches = true;
  }
  if (visible) {
    // Preserve the original source windows verbatim: re-fitting one can
    // remove a qualifier (e.g. "not") or crowd out another source.
    const keep = new Set(selected.filter(m => !m.inDestination));
    if (keep.size !== selected.length) {
      output.matches = matches.filter((_, i) => keep.has(selected[i]));
      let at = 0;
      for (const m of visible) {
        if (output.matches.length === 8) break;
        if (keep.has(m)) { at++; continue; }
        // Backfill in round-robin order only if the standalone quote fits
        // intact. No accepted quote, old or new, is traded for a bare hit.
        const single = { ...output, matches: [] };
        if (!fitFindMatch(single, args, m)) continue;
        output.matches.splice(at, 0, single.matches[0]);
        if (resultSize(output, args)) at++;
        else output.matches.splice(at, 1);
      }
    }
    // A clipped destination is the suffix: it cannot hide a later real hit.
    moreMatches = visible.length > output.matches.length;
  }
  output.moreMatches=moreMatches;
  return output;
}

// Search the offset-readable payload, not source passages, rendered HTML, or
// a decoded/re-serialized copy. This deliberately never prepares a citation.
export const archiveLiteralLimit = 160;
export function findInArchive(raw, args, adjustments) {
  const literal = args.findArchive;
  if (typeof literal !== 'string' || !literal.trim() || literal.length > archiveLiteralLimit || !literal.isWellFormed())
    throw Error('BAD_REQUEST: findArchive must be a nonblank literal up to 160 UTF-16 code units with complete Unicode characters');
  const page = (offset, end, archiveMatch) => ({
    id: args.id, offset, text: raw.slice(offset, end), totalChars: raw.length, archiveMatch,
    ...(adjustments?.length ? { adjustments } : {}),
  });
  const start = raw.indexOf(literal);
  if (start < 0) {
    const miss = page(0, 0, null);
    if (resultSize(miss, args)) return miss;
  } else {
    const end = start + literal.length;
    const archiveMatch = { start, end };
    for (const radius of [120, 64, 24, 0]) {
      const lo = scalarBoundary(raw, Math.max(0, start - radius));
      const hi = scalarBoundary(raw, Math.min(raw.length, end + radius));
      const view = page(lo, hi, archiveMatch);
      if (resultSize(view, args)) return view;
    }
  }
  throw Error('BUDGET_TOO_SMALL: increase the output budget to include the archive lookup');
}
