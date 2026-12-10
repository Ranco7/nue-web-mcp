import { searchableEvidence } from './passages.mjs';

// A source has its acquired coordinates. Related groups can come from a
// different acquisition and only retain whether their recorded quotes were
// verified there. Keep both forms private to this response.
export const RESEARCH_SECTION_PROOF = Symbol('research_section_proof');

export function verifiedResearchPassage(proof, passage) {
  return proof === true || (proof?.kind === 'fragment' &&
    passage.start >= proof.start && passage.end <= proof.end);
}

const horizontal = c => c === ' ' || c === '\t';
const newline = c => c === '\n' || c === '\r';
const escapedPunctuation = (text, i) => text[i] === '\\' && i + 1 < text.length &&
  /[!-/:-@\[-`{-~]/u.test(text[i + 1]);
const escapes = (text, i) => {
  let begin = i;
  while (begin && text[begin - 1] === '\\') begin--;
  return (i - begin) % 2 === 1;
};

function destinationEnd(text, opening, rightClipped) {
  const end = text.length;
  const rest = () => rightClipped ? end : -1;
  let i = opening + 1;
  const spaces = () => { while (horizontal(text[i])) i++; };
  spaces();
  if (text[i] === '<') {
    let closed = false;
    for (i++; i < end; i++) {
      if (escapedPunctuation(text, i)) { i++; continue; }
      if (text[i] === '>') { i++; closed = true; break; }
      if (newline(text[i]) || text[i] === '<') return -1;
    }
    if (!closed) return rest();
  } else {
    let depth = 0;
    for (; i < end; i++) {
      const c = text[i];
      if (escapedPunctuation(text, i)) { i++; continue; }
      if (c === ')') {
        if (!depth) return i + 1;
        depth--;
      } else if (c === '(') {
        if (++depth > 32) return -1;
      } else if (horizontal(c)) {
        if (depth) return -1;
        break;
      } else if (newline(c) || c === '<' || c === '>' || c === '`') return -1;
    }
  }

  const afterTarget = i;
  spaces();
  if (text[i] === ')') return i + 1;
  if (i === end) return rest();
  if (i === afterTarget || !['"', "'", '('].includes(text[i])) return -1;
  const close = text[i++] === '(' ? ')' : text[i - 1];
  for (; i < end; i++) {
    if (escapedPunctuation(text, i)) { i++; continue; }
    if (newline(text[i])) return -1;
    if (text[i] !== close) continue;
    i++;
    spaces();
    if (text[i] === ')') return i + 1;
    return i === end ? rest() : -1;
  }
  return rest();
}

function proseForEvidence(text, rightClipped) {
  if (!text.includes('](')) return text;
  const tokens = [...text.matchAll(/`+|\r?\n[ \t]*\r?\n|[\[\]]/gu)];
  const nextTick = new Map(), close = [];
  for (let i = tokens.length - 1; i >= 0; i--) {
    const { 0: token, index } = tokens[i];
    if (token[0] === '`') {
      // Outside code a backslash escapes one tick, not any following ticks.
      const opener = token.length - Number(escapes(text, index));
      if (opener) close[i] = nextTick.get(opener);
      nextTick.set(token.length, i);
    } else if (newline(token[0])) nextTick.clear();
  }

  let start = 0, labels = 0;
  const parts = [];
  for (let i = 0; i < tokens.length; i++) {
    const { 0: token, index } = tokens[i];
    if (index < start) continue;
    if (close[i] !== undefined) { i = close[i]; continue; }
    if (newline(token[0])) { labels = 0; continue; }
    if (escapes(text, index)) continue;
    if (token === '[') { labels++; continue; }
    if (token !== ']' || labels === 0) continue;
    labels--;
    if (text[index + 1] !== '(') continue;
    const end = destinationEnd(text, index + 1, rightClipped);
    if (end < 0) continue;
    parts.push(text.slice(start, index), ' '.repeat(end - index));
    start = end;
  }
  return parts.length ? parts.join('') + text.slice(start) : text;
}

// An indented block cannot interrupt a paragraph. At the top level, four
// columns (including a tab) after a blank line start visible code.
function proseWithIndentedCode(text, rightClipped, list) {
  const parts = [];
  let start = 0, codeStart, afterBlank = true;
  for (const { 0: line, index } of text.matchAll(/^[^\n]*/gmu)) {
    if (/^[ \t]*$/u.test(line)) { afterBlank = true; continue; }
    const indented = /^(?: {4}| {0,3}\t)/u.test(line);
    if (codeStart !== undefined) {
      if (indented) { afterBlank = false; continue; }
      parts.push(text.slice(codeStart, index));
      start = index;
      codeStart = undefined;
    }
    // Only preceding list items can own a continuation. Leave a possible
    // list at a clear top-level block, not at an ambiguous lazy continuation.
    if (/^ {0,3}(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/u.test(line)) list.active = true;
    else if (afterBlank && /^[^ \t]/u.test(line)) list.active = false;
    if (indented && afterBlank && !list.active) {
      parts.push(proseForEvidence(text.slice(start, index), false));
      codeStart = index;
    }
    afterBlank = false;
  }
  parts.push(codeStart === undefined
    ? proseForEvidence(text.slice(start), rightClipped) : text.slice(codeStart));
  return parts.join('');
}

// Preserve code and literals. Only interpret relative targets when the reader
// knows this is Markdown; unknown representations keep legacy interpretation.
export function visibleResearchText(text, format, rightClipped) {
  if (format === 'literal') return text;
  if (format !== 'markdown') return searchableEvidence(text);
  if (!text.includes('](')) return text;
  const list = { active: false };
  const parts = [];
  let start = 0, fence;
  for (const m of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gmu)) {
    const [, run, info] = m;
    if (!fence && !(run[0] === '`' && info.includes('`'))) {
      parts.push(proseWithIndentedCode(text.slice(start, m.index), false, list));
      // An unindented fence is an explicit top-level block. For indented
      // fences retain possible list ownership across the fenced segment.
      if (m[0][0] === run[0]) list.active = false;
      start = m.index;
      fence = run;
    } else if (fence && fence[0] === run[0] && run.length >= fence.length && !info.trim()) {
      const end = m.index + m[0].length;
      parts.push(text.slice(start, end));
      start = end;
      fence = undefined;
    }
  }
  parts.push(fence ? text.slice(start) : proseWithIndentedCode(text.slice(start), rightClipped, list));
  return parts.join('');
}
