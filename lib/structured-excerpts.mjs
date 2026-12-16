// A small, offset-preserving subset of CommonMark for top-level source excerpts.
export function fences(text) {
  const spans = [];
  let open;
  const marks = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm;
  for (const m of text.matchAll(marks)) {
    const [line, run, tail] = m;
    if (open) {
      if (run[0] === open.char && run.length >= open.width && !tail.trim()) {
        spans.push({
          start: open.start,
          end: m.index + line.length,
          body: text.slice(open.body, m.index),
        });
        open = undefined;
      }
    } else if (!(run[0] === '`' && tail.includes('`'))) {
      const newline = text.indexOf('\n', m.index + line.length);
      open = {
        start: m.index,
        char: run[0],
        width: run.length,
        body: newline < 0 ? text.length : newline + 1,
      };
    }
  }
  return spans;
}
const generic = new Set([
  'with',
  'from',
  'what',
  'find',
  'does',
  'where',
  'original',
  'using',
  'official',
  'page',
  'documentation',
  'docs',
  'the',
  'and',
  'for',
  'sur',
  'que',
  'die',
  'und',
  'von',
  'des',
  'les',
  'der',
  'use',
  'how',
  'example',
  'code',
  'python',
  'github',
]);
export function codeTerms(query) {
  return [...new Set(query.toLowerCase().match(/[a-z][a-z\d_]{1,}/g) ?? [])]
    .filter((t) => !generic.has(t))
    .slice(0, 32);
}
// Select complete examples only when the code itself supports the query.
export function bestExample(spans, terms, seen, wantsExample = false) {
  let best,
    score = 0;
  for (const span of spans) {
    if (span.end - span.start > 2800 || !span.body.trim()) continue;
    const body = span.body.toLowerCase();
    const hits = terms.filter((term) => body.includes(term));
    if (!hits.length && !wantsExample) continue;
    const key = span.body.replace(/\r\n/g, '\n').trimEnd();
    const value =
      Number(wantsExample) +
      hits.reduce((sum, t) => sum + Math.min(12, t.length), 0) +
      (body.includes('\n    ') ? 1 : 0) -
      (seen.has(key) ? 20 : 0);
    if (value > score) {
      best = { ...span, key };
      score = value;
    }
  }
  return best;
}
// Locate an excerpt selected from whitespace-normalized prose in the unmodified source text.
const isJsSpaceCode = (text, i) => {
  const c = text.charCodeAt(i);
  if (c <= 32) return c === 32 || c === 10 || c === 9 || c === 13 || c === 12 || c === 11;
  return c >= 160 && (c === 160 || /\s/u.test(text[i]));
};

export function rawAnchor(text, snippet) {
  const direct = text.indexOf(snippet);
  if (direct >= 0) return direct;
  const target = snippet.endsWith('…') ? snippet.slice(0, -1) : snippet;
  const index = text.replace(/\s+/gu, ' ').indexOf(target);
  if (index <= 0) return 0;
  let flat = 0;
  const len = text.length;
  for (let i = 0; i < len; ) {
    if (isJsSpaceCode(text, i)) {
      const start = i;
      i++;
      while (i < len && isJsSpaceCode(text, i)) i++;
      if (flat + 1 > index) return start;
      flat++;
    } else {
      const start = i;
      i++;
      while (i < len && !isJsSpaceCode(text, i)) i++;
      const width = i - start;
      if (flat + width > index) return start + (index - flat);
      flat += width;
    }
  }
  return 0;
}
export function exampleExcerpt(text, span, limit, terms, spans) {
  // A second related example often answers the other half of an API comparison.
  // Extend the same source window, never splice statements together.
  const keys = new Set([span.key]);
  const nearby = spans.filter(
    (p) =>
      p.end > span.start - limit &&
      p.start < span.end + limit &&
      p.start !== span.start &&
      terms.some((term) => p.body.toLowerCase().includes(term)),
  );
  nearby.sort(
    (a, b) =>
      Math.max(a.start - span.end, span.start - a.end) -
      Math.max(b.start - span.end, span.start - b.end),
  );
  for (const p of nearby) {
    const key = p.body.replace(/\r\n/g, '\n').trimEnd();
    const start = Math.min(p.start, span.start),
      end = Math.max(p.end, span.end);
    if (!keys.has(key) && end - start <= limit) {
      span = { ...span, start, end };
      keys.add(key);
    }
    if (keys.size >= 3) break;
  }
  // Quote only complete neighbouring prose lines, plus the exact source fence including indentation.
  const available = limit - (span.end - span.start);
  const before = text
    .slice(Math.max(0, span.start - Math.min(260, available)), span.start)
    .split(/\r?\n/);
  if (span.start > available || span.start > 260) before.shift();
  let context = before.slice(-3).join('\n');
  if (/(?:`{3,}|~{3,})/.test(context)) context = '';
  // Use offsets into the source even for CRLF. Never manufacture an example or its delimiters.
  const start =
    context && text.slice(span.start - context.length, span.start) === context
      ? span.start - context.length
      : span.start;
  let end = span.end;
  const window = text.slice(end, start + limit);
  const following = /^(?:\r?\n){1,2}[^\r\n]+/u.exec(window)?.[0] ?? '';
  if (
    following &&
    !/`{3,}|~{3,}/u.test(following) &&
    (end + following.length === text.length ||
      /[\r\n]/u.test(text[end + following.length] ?? '') ||
      /[.!?。！？]$/u.test(following))
  )
    end += following.length;
  return text.slice(start, end);
}

const nonAsciiRx = /[^\x00-\x7f\u00a0-\u00a9\u00ab-\u00b1\u00b4\u00b6-\u00b8\u00bb\u00bf\u00d7\u00f7\u2000-\u206f]/;
const asciiGramUnits = /[a-z0-9_]+/g;
const gramUnits = /[\p{Script=Han}]|[\p{L}\p{N}_]+/gu;
const compactText = (s) => s.toLowerCase().replace(/\s+/gu, ' ').trim();
const cookieBoilerplate = /accept (?:all )?cookies|cookie (?:policy|preferences)|subscribe to (?:our|the) newsletter|隐私政策|接受所有 Cookie/iu;

function grams(s) {
  const units = nonAsciiRx.test(s) ? s.match(gramUnits) : s.match(asciiGramUnits);
  const set = new Set();
  if (!units || units.length < 4) return set;
  for (let i = 0, end = units.length - 3; i < end; i++) {
    set.add(units[i] + ' ' + units[i + 1] + ' ' + units[i + 2] + ' ' + units[i + 3]);
  }
  return set;
}

function makeSeenEntry(raw) {
  return { text: compactText(raw), grams: null };
}

function isRedundantEntry(candidate, seenEntries) {
  if (!candidate) return true;
  let a;
  for (let i = 0; i < seenEntries.length; i++) {
    const entry = seenEntries[i];
    const b = entry.text;
    if (
      b.includes(candidate) ||
      (candidate.includes(b) && b.length >= candidate.length * 0.8)
    )
      return true;
    if (a === undefined) a = grams(candidate);
    if (a.size < 6) continue;
    const other = (entry.grams ??= grams(b));
    const threshold = a.size * 0.8;
    if (other.size < threshold) continue;
    let shared = 0;
    let remaining = a.size;
    for (const token of a) {
      if (other.has(token)) {
        if (++shared >= threshold) return true;
      } else if (shared + (--remaining) < threshold) {
        break;
      }
    }
  }
  return false;
}

export function makeRedundantMatcher(previous) {
  const seenEntries = previous.map(makeSeenEntry);
  return (text) => isRedundantEntry(compactText(text), seenEntries);
}

export function redundant(text, previous) {
  const candidate = compactText(text);
  if (!candidate) return true;
  let a;
  for (let i = 0; i < previous.length; i++) {
    const b = compactText(previous[i]);
    if (
      b.includes(candidate) ||
      (candidate.includes(b) && b.length >= candidate.length * 0.8)
    )
      return true;
    if (a === undefined) a = grams(candidate);
    if (a.size < 6) continue;
    const other = grams(b);
    const threshold = a.size * 0.8;
    if (other.size < threshold) continue;
    let shared = 0;
    let remaining = a.size;
    for (const token of a) {
      if (other.has(token)) {
        if (++shared >= threshold) return true;
      } else if (shared + (--remaining) < threshold) {
        break;
      }
    }
  }
  return false;
}
// Candidates are already in one document-identity cluster. Each excerpt keeps its own citation.
const cjkScriptRx = /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]/u;
const evidenceWordRx = /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]+|[\p{L}\p{N}_]+/gu;
const evidenceTermsCache = new Map();

function evidenceTerms(text, cacheable = false) {
  if (cacheable) {
    const hit = evidenceTermsCache.get(text);
    if (hit) return hit;
  }
  const lower = text.toLowerCase();
  let result;
  if (!nonAsciiRx.test(lower)) {
    const words = lower.match(asciiGramUnits);
    if (!words) {
      result = [];
    } else {
      const seen = new Set();
      result = [];
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (w.length > 1 && !generic.has(w) && !seen.has(w)) {
          seen.add(w);
          result.push(w);
          if (result.length === 64) break;
        }
      }
    }
  } else {
    const words = lower.match(evidenceWordRx) ?? [];
    const seen = new Set();
    result = [];
    for (let i = 0; i < words.length && result.length < 64; i++) {
      const word = words[i];
      if (!cjkScriptRx.test(word)) {
        if (word.length > 1 && !generic.has(word) && !seen.has(word)) {
          seen.add(word);
          result.push(word);
        }
      } else {
        const chars = Array.from(word);
        for (let j = 1; j < chars.length && result.length < 64; j++) {
          const bg = chars[j - 1] + chars[j];
          if (!generic.has(bg) && !seen.has(bg)) {
            seen.add(bg);
            result.push(bg);
          }
        }
      }
    }
  }
  if (cacheable) {
    if (evidenceTermsCache.size >= 16) evidenceTermsCache.delete(evidenceTermsCache.keys().next().value);
    evidenceTermsCache.set(text, result);
  }
  return result;
}

export function complementaryEvidence(candidates, primary, query) {
  const selected = [],
    seenProviders = new Set([primary.key]),
    seenEntries = [makeSeenEntry(primary.text)];
  const terms = evidenceTerms(query, true), anchors = evidenceTerms(primary.text).filter(t => t.length > 3);
  for (const { key, url, text } of candidates) {
    if (seenProviders.has(key) || !text) continue;
    const scope = text.slice(0, 24000);
    const hasFence = scope.includes('```') || scope.includes('~~~');
    const example = hasFence ? bestExample(fences(scope), terms, new Set()) : undefined;
    const parts = scope.split(/(?:\r?\n){2,}/u);
    const excerpts = [];
    if (example && example.end - example.start <= 600)
      excerpts.push(scope.slice(example.start, example.end));
    for (let i = 0; i < parts.length && excerpts.length < 48; i++) {
      const p = parts[i];
      if (hasFence && (p.includes('```') || p.includes('~~~'))) continue;
      excerpts.push(p.slice(0, 600).replace(/[\uD800-\uDBFF]$/u, '').trimEnd());
    }
    const scored = [];
    for (let i = 0; i < excerpts.length; i++) {
      const quote = excerpts[i];
      if (quote.trim().length < 28 || cookieBoilerplate.test(quote)) continue;
      const lower = quote.toLowerCase();
      let hits = 0;
      for (let t = 0; t < terms.length; t++) if (lower.includes(terms[t])) hits++;
      if (!hits) {
        let anchorHits = 0;
        for (let a = 0; a < anchors.length; a++) {
          if (lower.includes(anchors[a]) && ++anchorHits >= 2) break;
        }
        if (anchorHits < 2) continue;
      }
      scored.push({ quote, value: hits + Math.min(200, quote.length) / 1000, index: i });
    }
    scored.sort((a, b) => b.value - a.value || a.index - b.index);
    let best;
    for (let i = 0; i < scored.length; i++) {
      const candidate = compactText(scored[i].quote);
      if (!isRedundantEntry(candidate, seenEntries)) {
        best = scored[i].quote;
        seenEntries.push({ text: candidate, grams: null });
        break;
      }
    }
    if (!best) continue;
    selected.push({ provider: key, url, text: best });
    seenProviders.add(key);
    if (selected.length === 2) break;
  }
  return selected;
}

// Add whole source examples without joining nonadjacent code statements into one fence.
export function supplementExamples(raw, primary, anchor, terms, limit, seen, spans = fences(raw)) {
  const omission = '\n\n[…]\n\n';
  if (!terms.length || primary.length + omission.length + 8 >= limit) return primary;
  const start = raw.lastIndexOf(primary, anchor.start);
  if (start < 0 || start + primary.length < anchor.end) return primary;
  const end = start + primary.length;
  const excerpts = [{ start, text: primary }];
  const candidates = [];
  for (const span of spans) {
    if (span.start < end && span.end > start) continue;
    const text = raw.slice(span.start, span.end);
    const key = span.body.replace(/\r\n/g, '\n').trimEnd();
    if (text.length + primary.length + omission.length > limit || seen.has(key) || primary.includes(text)) continue;
    const code = span.body.toLowerCase();
    const hits = terms.filter(t => code.includes(t));
    if (hits.length) candidates.push({start:span.start,text,key,score:hits.reduce((n,t)=>n+Math.min(12,t.length),0)});
  }
  candidates.sort((a,b)=>b.score-a.score || Math.abs(a.start-start)-Math.abs(b.start-start));
  let remaining = limit - primary.length;
  for (const candidate of candidates) {
    if (seen.has(candidate.key) || candidate.text.length + omission.length > remaining) continue;
    excerpts.push(candidate);
    seen.add(candidate.key);
    remaining -= candidate.text.length + omission.length;
    if (excerpts.length === 3) break;
  }
  return excerpts.sort((a,b)=>a.start-b.start).map(e=>e.text).join(omission);
}
