import { Parser } from 'htmlparser2';
import { visibleText } from './reader-quality.mjs';

const mathPrecheck = /<math(?=[\s>])/iu;
const annotationPrecheck = /<annotation(?:-xml)?(?=[\s/>])/iu;
const semanticsPrecheck = /<semantics(?=[\s>])/iu;
const selfClosingEnd = /(?:^<[a-z][\w:-]*|[\s"'])\/\s*>$/iu;
const inlineBoundaryTag = /^<\/?(?:abbr|b|bdi|bdo|cite|data|dfn|em|font|i|kbd|label|mark|q|s|samp|small|span|strong|time|u|var)(?=[\s/>])/iu;
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noscript']);

const CONTAINERS = new Set(['math', 'mrow', 'mstyle', 'mpadded', 'semantics']);
const TOKENS = new Set(['mi', 'mn', 'mo', 'mtext', 'ms']);
const IGNORED = new Set(['mphantom', 'annotation', 'annotation-xml']);
const LAYOUT = new Set(['mfrac', 'msup', 'msub', 'msubsup', 'munder', 'mover', 'munderover', 'msqrt', 'mroot', 'mfenced']);

const MAX_MATH_ELEMENTS = 1024;
const MAX_MATH_SOURCE = 32768;
const MAX_MATH_DEPTH = 32;
const MAX_MATH_NODES = 1024;
const MAX_MATH_OUTPUT = 4096;

// Single-token atoms that need no extra parentheses as fraction/script bases.
const FRAC_ATOM = /^(?:[\p{L}\p{N}.]+|∞)$/u;
const SCRIPT_ATOM = /^(?:[\p{L}\p{N}.]+|[\)\]\}\|⟩‖⌉⌋]|(?![+\-−*/=<>])[\p{Sm}])$/u;
const LIMIT_OPERATOR = /^(?:lim(?:\s*(?:inf|sup))?|var(?:lim(?:inf|sup)|(?:inj|proj)lim)|(?:inj|proj)\s*lim|arg\s*(?:max|min)|max|min|sup|inf|det|gcd|Pr|[∑∏∐∫-∳⋀-⋃⨀-⨆⨌-⨜])$/u;
const ACCENT_MARK = /^[¯‾_ˆ^~˜˙¨ˇ˘→←↔⏞⏟\u0300-\u036f]$/u;
const OPEN_DELIM = /^[(\[{]$/u;
const EDGE_LEFT = /[\p{L}\p{N})}]$/u;
const EDGE_RIGHT = /^[\p{L}\p{N}(]/u;
const STARTS_ALNUM = /^[\p{L}\p{N}]/u;
const ZERO_WIDTH = /[\u200b\ufeff]/gu;
const POSITIVE_SPACE = /^(?:\+?(?:0*[1-9]\d*(?:\.\d+)?|0*\.0*[1-9]\d*)(?:[a-z]+|%)?|(?:very)*thinmathspace|mediummathspace|(?:very)*thickmathspace)$/iu;
const ZERO_THICKNESS = /^0+(?:\.0+)?(?:px|em|ex|pt|pc|in|cm|mm|rem|%)?$/u;
const SENTINEL_OR_LINEBREAK = /[\uE000\uE001\uE087\uE088\0\r\n\u2028\u2029]/u;

const isAsciiLetter = c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isTagNameChar = c => isAsciiLetter(c) || (c >= 48 && c <= 57) || c === 45 || c === 58 || c === 95;
const isHtmlSpace = c => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

// Strict O(n) quote-aware tag end scan bounded by limit; never backtracks.
function scanTagEnd(html, start, limit = html.length) {
  let quote = 0;
  let afterEq = false;
  const stop = Math.min(html.length, limit);
  for (let i = start + 1; i < stop; i++) {
    const c = html.charCodeAt(i);
    if (quote) {
      if (c === quote) quote = 0;
    } else if (c === 62) {
      return i;
    } else if ((c === 34 || c === 39) && afterEq) {
      quote = c;
      afterEq = false;
    } else if (c === 61) {
      afterEq = true;
    } else if (!isHtmlSpace(c)) {
      afterEq = false;
    }
  }
  return -1;
}

// Read tag metadata at `<` without regex backtracking.
function readTag(html, lt, limit = html.length, plainGt = false) {
  let i = lt + 1;
  const stop = Math.min(html.length, limit);
  if (i >= stop) return null;
  const first = html.charCodeAt(i);
  if (first === 33) {
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      return { comment: true, end: end < 0 || end + 2 >= stop ? stop - 1 : end + 2 };
    }
    const end = plainGt ? html.indexOf('>', lt + 1) : scanTagEnd(html, lt, stop);
    return end < 0 || end >= stop ? { unclosed: true } : { other: true, end };
  }
  const closing = first === 47;
  if (closing) i++;
  if (i >= stop || !isAsciiLetter(html.charCodeAt(i))) return null;
  const nameStart = i;
  while (i < stop && isTagNameChar(html.charCodeAt(i))) i++;
  if (i < stop) {
    const next = html.charCodeAt(i);
    if (next !== 62 && next !== 47 && !isHtmlSpace(next)) return null;
  }
  const name = html.slice(nameStart, i).toLowerCase();
  const isAnnotOpen = !closing && (name === 'annotation' || name === 'annotation-xml');
  const tagLimit = isAnnotOpen ? Math.min(stop, lt + 512) : stop;
  let end = plainGt ? html.indexOf('>', i) : scanTagEnd(html, lt, tagLimit);
  if (end >= stop) end = -1;
  if (isAnnotOpen) {
    const gt = html.indexOf('>', i);
    if (gt >= 0 && gt < stop && (end < 0 || (end > gt && html.slice(gt + 1, end).toLowerCase().includes('</' + name)))) {
      end = gt;
    }
  }
  if (end < 0) return { unclosed: true };
  const selfClosing = !closing && selfClosingEnd.test(html.slice(lt, end + 1));
  return { name, closing, selfClosing, end };
}

// Find closing tag for raw-text elements (<script>, <title>, etc.) linearly.
function findRawClose(html, from, tagName) {
  const len = tagName.length;
  let pos = from;
  while (pos < html.length) {
    const lt = html.indexOf('</', pos);
    if (lt < 0) return -1;
    const after = lt + 2 + len;
    if (after <= html.length && html.slice(lt + 2, after).toLowerCase() === tagName) {
      let j = after;
      while (j < html.length && isHtmlSpace(html.charCodeAt(j))) j++;
      if (j < html.length && html.charCodeAt(j) === 62) return j;
    }
    pos = lt + 2;
  }
  return -1;
}

// Find matching balanced </annotation> or </annotation-xml> strictly in O(limit - from).
function findAnnotationClose(html, from, tagName, limit) {
  const stop = Math.min(html.length, limit);
  let pos = from;
  let depth = 1;
  let plainGt = false;
  while (pos < stop) {
    const lt = html.indexOf('<', pos);
    if (lt < 0 || lt >= stop) return -1;
    if (tagName === 'annotation') {
      const closing = html.charCodeAt(lt + 1) === 47;
      const start = lt + (closing ? 2 : 1);
      if (html.slice(start, start + 10).toLowerCase() === 'annotation') {
        const next = html.charCodeAt(start + 10);
        if (next === 62 || next === 47 || isHtmlSpace(next)) {
          const gt = html.indexOf('>', start + 10);
          if (gt >= 0 && gt < stop) {
            if (closing) {
              if (--depth === 0) return gt;
            } else if (!selfClosingEnd.test(html.slice(lt, gt + 1))) {
              depth++;
            }
            pos = gt + 1;
            continue;
          }
        }
      }
      pos = lt + 1;
      continue;
    }
    const tag = readTag(html, lt, stop, plainGt);
    if (!tag) { pos = lt + 1; continue; }
    if (tag.unclosed) {
      plainGt = true;
      const gt = html.indexOf('>', lt + 1);
      if (gt < 0 || gt >= stop) return -1;
      pos = gt + 1;
      continue;
    }
    if (tag.name === tagName) {
      if (tag.closing) {
        if (--depth === 0) return tag.end;
      } else if (!tag.selfClosing) {
        depth++;
      }
    }
    pos = tag.end + 1;
  }
  return -1;
}

function hasLeadingAnnotationInSemantics(raw) {
  if (!semanticsPrecheck.test(raw) || !annotationPrecheck.test(raw)) return false;
  let pos = 0;
  while (pos < raw.length) {
    const lt = raw.indexOf('<', pos);
    if (lt < 0) return false;
    const tag = readTag(raw, lt);
    if (!tag) { pos = lt + 1; continue; }
    if (tag.unclosed) return false;
    pos = tag.end + 1;
    if (tag.closing || tag.selfClosing || tag.name !== 'semantics') continue;
    let i = pos;
    while (i < raw.length) {
      while (i < raw.length && isHtmlSpace(raw.charCodeAt(i))) i++;
      if (raw.startsWith('<!--', i)) {
        const end = raw.indexOf('-->', i + 4);
        if (end < 0) return false;
        i = end + 3;
        continue;
      }
      if (raw.charCodeAt(i) !== 60) break;
      const next = readTag(raw, i);
      if (next && !next.closing && (next.name === 'annotation' || next.name === 'annotation-xml')) return true;
      break;
    }
  }
  return false;
}

// Linearly remove <annotation> and <annotation-xml> elements inside a single <math> span.
function stripAnnotations(raw) {
  if (!annotationPrecheck.test(raw)) return raw;
  const out = [];
  let cursor = 0, pos = 0, plainGt = false;
  while (pos < raw.length) {
    const lt = raw.indexOf('<', pos);
    if (lt < 0) break;
    const tag = readTag(raw, lt, raw.length, plainGt);
    if (!tag) { pos = lt + 1; continue; }
    if (tag.unclosed) {
      plainGt = true;
      const gt = raw.indexOf('>', lt + 1);
      if (gt < 0) break;
      pos = gt + 1;
      continue;
    }
    if (tag.comment || tag.other || tag.closing ||
        (tag.name !== 'annotation' && tag.name !== 'annotation-xml')) {
      pos = tag.end + 1;
      continue;
    }
    out.push(raw.slice(cursor, lt));
    if (tag.selfClosing) { cursor = pos = tag.end + 1; continue; }
    const closeEnd = findAnnotationClose(raw, tag.end + 1, tag.name, raw.length);
    if (closeEnd >= 0) {
      cursor = pos = closeEnd + 1;
    } else {
      const mathClose = raw.search(/<\/math\s*>$/iu);
      cursor = mathClose >= lt ? mathClose : raw.length;
      break;
    }
  }
  if (cursor === 0) return raw;
  out.push(raw.slice(cursor));
  return out.join('');
}

function hasObstructedAttr(attrs, decode) {
  return Object.hasOwn(attrs, 'hidden') ||
    Object.hasOwn(attrs, 'inert') ||
    Object.hasOwn(attrs, 'popover') ||
    Object.hasOwn(attrs, 'style') ||
    (Object.hasOwn(attrs, 'aria-hidden') && decode(attrs['aria-hidden']).trim().toLowerCase() === 'true');
}

function balancedBraces(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 123) depth++;
    else if (code === 125 && --depth < 0) return false;
  }
  return depth === 0;
}

function isSingleParenGroup(text) {
  if (text.length < 2 || text[0] !== '(' || text[text.length - 1] !== ')') return false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 40) depth++;
    else if (code === 41) {
      depth--;
      if (depth === 0 && i !== text.length - 1) return false;
    }
  }
  return depth === 0;
}

function noFractionLine(attrs, decode) {
  const raw = decode(attrs.linethickness ?? '').trim().toLowerCase();
  return Boolean(raw) && ZERO_THICKNESS.test(raw);
}

function operand(part, atom = FRAC_ATOM) {
  const text = part.text.trim();
  if (part.token && OPEN_DELIM.test(text)) return null;
  if (part.token && atom.test(text)) return text;
  if (isSingleParenGroup(text)) return text;
  return `(${text})`;
}

function makePart(text, extra = {}) {
  return { text, token: false, frac: false, limit: false, fn: false, phantom: false, inv: 0, leadInv: 0, trailInv: 0, ...extra };
}

function isLimitScript(node, basePart, decode) {
  if (!basePart.token || !LIMIT_OPERATOR.test(basePart.text.trim())) return false;
  const isTrue = v => decode(v ?? '').trim().toLowerCase() === 'true';
  if (isTrue(node.attrs.accent) || isTrue(node.attrs.accentunder)) return false;
  return node.children.slice(1).every(ch => !isTrue(ch.attrs.accent) && !isTrue(ch.attrs.accentunder));
}

function joinParts(parts) {
  const nonEmpty = [];
  let hadPhantomGap = false;
  let pendingInv = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.text) {
      if (pendingInv && !p.text.trim()) continue;
      nonEmpty.push({ ...p, afterPhantom: hadPhantomGap, afterInv: pendingInv || p.leadInv });
      hadPhantomGap = false;
      pendingInv = p.trailInv;
    } else {
      if (p.phantom) hadPhantomGap = true;
      if (p.inv) pendingInv = p.inv;
    }
  }
  if (!nonEmpty.length) return makePart('', { phantom: hadPhantomGap, inv: pendingInv });
  let out = '';
  for (let i = 0; i < nonEmpty.length; i++) {
    const part = nonEmpty[i];
    if (i > 0) {
      const prev = nonEmpty[i - 1];
      const inv = part.afterInv;
      if (inv === 0x2064) {
        out += '+';
      } else if (inv === 0x2063) {
        out += ',';
      } else if (inv === 0x2062 && EDGE_LEFT.test(out) && /^\d/u.test(part.text)) {
        out += '×';
      } else {
        const delim = !part.frac && OPEN_DELIM.test(part.text[0]);
        const needSpace =
          (inv === 0x2061 && !delim) ||
          (inv === 0x2062 && !delim) ||
          (prev.limit && EDGE_RIGHT.test(part.text)) ||
          (prev.frac && EDGE_RIGHT.test(part.text)) ||
          ((part.frac || part.fn) && EDGE_LEFT.test(out) && STARTS_ALNUM.test(part.text)) ||
          (part.afterPhantom && EDGE_LEFT.test(out) && STARTS_ALNUM.test(part.text)) ||
          (!(prev.token && part.token) && /[}\d]$/u.test(out) && /^\d/u.test(part.text));
        if (needSpace && !/\s$/u.test(out) && !/^\s/u.test(part.text)) out += ' ';
      }
    }
    out += part.text;
  }
  const sole = nonEmpty.length === 1 ? nonEmpty[0] : null;
  return makePart(out, {
    token: Boolean(sole?.token),
    frac: Boolean(sole?.frac),
    limit: Boolean(sole?.limit),
    fn: Boolean(sole?.fn),
    leadInv: nonEmpty[0].afterInv,
    trailInv: pendingInv,
  });
}

function renderNode(node, decode) {
  const { name, attrs, children, text } = node;
  if (node.phantom) return makePart('', { phantom: true });
  if (TOKENS.has(name)) {
    const cleaned = visibleText(decode(text)).replace(ZERO_WIDTH, '').replace(/\s+/gu, ' ');
    let value = name === 'mtext' ? cleaned : cleaned.trim();
    if (name === 'mo' && value.length === 1) {
      const code = value.charCodeAt(0);
      if (code >= 0x2061 && code <= 0x2064) return makePart('', { inv: code });
    }
    if (name === 'ms' && value) {
      const lq = visibleText(decode(attrs.lquote ?? '"'));
      const rq = visibleText(decode(attrs.rquote ?? '"'));
      value = `${lq}${value}${rq}`;
    }
    return makePart(value, { token: value.length > 0 });
  }
  if (name === 'mspace') {
    const width = decode(attrs.width ?? '').trim();
    return makePart(POSITIVE_SPACE.test(width) ? ' ' : '');
  }
  if (name === 'semantics') {
    if (!children.length) return null;
    return renderNode(children[0], decode);
  }

  const parts = [];
  for (let i = 0; i < children.length; i++) {
    const rendered = renderNode(children[i], decode);
    if (!rendered) return null;
    parts.push(rendered);
  }

  if (name === 'mfrac') {
    if (parts.length !== 2 || !parts[0].text.trim() || !parts[1].text.trim()) return null;
    const num = operand(parts[0], FRAC_ATOM);
    const den = operand(parts[1], FRAC_ATOM);
    if (!num || !den) return null;
    return makePart(noFractionLine(attrs, decode) ? `${num} atop ${den}` : `${num}/${den}`, { frac: true });
  }
  if (name === 'msup' || name === 'mover' || name === 'msub' || name === 'munder') {
    if (parts.length !== 2) return null;
    const base = parts[0].text.trim();
    const script = parts[1].text.trim();
    if (!base || !script || !balancedBraces(script)) return null;
    const isLimit = name === 'mover' || name === 'munder';
    if (isLimit && (!isLimitScript(node, parts[0], decode) || ACCENT_MARK.test(script))) return null;
    const lhs = isLimit ? base : operand(parts[0], SCRIPT_ATOM);
    if (!lhs) return null;
    const op = (name === 'msup' || name === 'mover') ? '^' : '_';
    return makePart(`${lhs}${op}{${script}}`, { limit: isLimit });
  }
  if (name === 'msubsup' || name === 'munderover') {
    if (parts.length !== 3) return null;
    const base = parts[0].text.trim();
    const sub = parts[1].text.trim();
    const exp = parts[2].text.trim();
    if (!base || !sub || !exp || !balancedBraces(sub) || !balancedBraces(exp)) return null;
    const isLimit = name === 'munderover';
    if (isLimit && (!isLimitScript(node, parts[0], decode) || ACCENT_MARK.test(sub) || ACCENT_MARK.test(exp))) return null;
    const lhs = isLimit ? base : operand(parts[0], SCRIPT_ATOM);
    if (!lhs) return null;
    return makePart(`${lhs}_{${sub}}^{${exp}}`, { limit: isLimit });
  }
  if (name === 'msqrt') {
    if (!parts.length) return null;
    const inner = joinParts(parts).text.trim();
    if (!inner) return null;
    return makePart(`sqrt(${inner})`, { fn: true });
  }
  if (name === 'mroot') {
    if (parts.length !== 2) return null;
    const rad = parts[0].text.trim();
    const idx = parts[1].text.trim();
    if (!rad || !idx) return null;
    return makePart(`root(${idx}, ${rad})`, { fn: true });
  }
  if (name === 'mfenced') {
    const open = visibleText(decode(attrs.open ?? '('));
    const close = visibleText(decode(attrs.close ?? ')'));
    const seps = [...visibleText(decode(attrs.separators ?? ',')).replace(/\s+/gu, '')];
    let body = '';
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].phantom || parts[i].inv) return null;
      if (i > 0 && seps.length) body += seps[Math.min(i - 1, seps.length - 1)];
      body += parts[i].text;
    }
    return makePart(`${open}${body}${close}`);
  }
  return joinParts(parts);
}

function escapeHtml(text) {
  return text.replace(/[&<>]/gu, ch => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'));
}

function edgeChar(html, pos, direction) {
  if (direction < 0) {
    let i = pos - 1;
    while (i >= 0 && html.charCodeAt(i) === 62) {
      const open = html.lastIndexOf('<', i);
      if (open < 0) break;
      const tag = html.slice(open, i + 1);
      if (inlineBoundaryTag.test(tag)) {
        i = open - 1;
        continue;
      }
      return '';
    }
    if (i < 0) return '';
    const c = html.charCodeAt(i);
    if (c >= 0xdc00 && c <= 0xdfff && i > 0) {
      const hi = html.charCodeAt(i - 1);
      if (hi >= 0xd800 && hi <= 0xdbff) return html.slice(i - 1, i + 1);
    }
    return html[i];
  }
  let i = pos;
  while (i < html.length && html.charCodeAt(i) === 60) {
    const close = html.indexOf('>', i);
    if (close < 0) break;
    const tag = html.slice(i, close + 1);
    if (inlineBoundaryTag.test(tag)) {
      i = close + 1;
      continue;
    }
    return '';
  }
  if (i >= html.length) return '';
  const c = html.charCodeAt(i);
  if (c >= 0xd800 && c <= 0xdbff && i + 1 < html.length) {
    const lo = html.charCodeAt(i + 1);
    if (lo >= 0xdc00 && lo <= 0xdfff) return html.slice(i, i + 2);
  }
  return html[i];
}

function onlyInlineWrapperGap(gap) {
  if (!gap) return true;
  let pos = 0;
  while (pos < gap.length) {
    if (gap.charCodeAt(pos) !== 60) return false;
    const end = scanTagEnd(gap, pos);
    if (end < 0) return false;
    if (!inlineBoundaryTag.test(gap.slice(pos, end + 1))) return false;
    pos = end + 1;
  }
  return true;
}

/**
 * Replace bounded, valid Presentation MathML `<math>...</math>` spans with
 * HTML-escaped linear text during the single HTML render pass. Unknown,
 * complex (e.g. `<mtable>`), hidden, nested, or malformed MathML falls back
 * without claiming parsed structure while still stripping `<annotation>` copies.
 */
export function linearizeMathMl(body, decode = s => s) {
  if (!mathPrecheck.test(body)) return body;

  let stack = [];
  let root = null;
  let invalid = false;
  let nodeCount = 0;
  let ignoredDepth = 0;
  let ignoredRootStart = -1;

  const parser = new Parser({
    onopentag(rawName, attrs, implied) {
      if (invalid) return;
      const name = rawName.toLowerCase();
      if (implied) { invalid = true; return; }
      if (ignoredDepth > 0) {
        ignoredDepth++;
        if (ignoredDepth > MAX_MATH_DEPTH) invalid = true;
        return;
      }
      if (IGNORED.has(name)) {
        const parent = stack[stack.length - 1];
        if (name === 'mphantom') {
          if (hasObstructedAttr(attrs, decode)) { invalid = true; return; }
          if (parent && parent.name !== 'semantics') {
            parent.children.push({ name: 'mrow', attrs: {}, children: [], text: '', phantom: true });
          }
        } else if (parent?.name === 'semantics' && parent.children.length === 0) {
          invalid = true;
          return;
        }
        ignoredDepth = 1;
        ignoredRootStart = parser.startIndex;
        return;
      }
      if (hasObstructedAttr(attrs, decode)) { invalid = true; return; }
      if (name === 'math' && stack.length > 0) { invalid = true; return; }
      const isContainer = CONTAINERS.has(name);
      const isToken = TOKENS.has(name);
      const isLayout = LAYOUT.has(name);
      const isSpace = name === 'mspace';
      if (!isContainer && !isToken && !isLayout && !isSpace) { invalid = true; return; }
      const parent = stack[stack.length - 1];
      if (parent && (TOKENS.has(parent.name) || parent.name === 'mspace')) { invalid = true; return; }
      if (++nodeCount > MAX_MATH_NODES || stack.length >= MAX_MATH_DEPTH) { invalid = true; return; }
      const node = { name, attrs, children: [], text: '', openStart: parser.startIndex, phantom: false };
      if (parent) parent.children.push(node);
      else root = node;
      stack.push(node);
    },
    ontext(chunk) {
      if (invalid || ignoredDepth > 0 || !stack.length) return;
      const top = stack[stack.length - 1];
      if (TOKENS.has(top.name)) {
        top.text += chunk;
      } else if (/\S/u.test(chunk)) {
        // Direct non-whitespace text outside token elements is malformed MathML.
        invalid = true;
      }
    },
    onclosetag(rawName, implied) {
      if (invalid) return;
      if (ignoredDepth > 0) {
        if (ignoredDepth === 1 && implied && parser.startIndex !== ignoredRootStart) {
          invalid = true;
          return;
        }
        ignoredDepth--;
        return;
      }
      const popped = stack.pop();
      if (!popped || popped.name !== rawName.toLowerCase()) { invalid = true; return; }
      if (implied && parser.startIndex !== popped.openStart) invalid = true;
    },
  }, { decodeEntities: false, recognizeSelfClosing: true });

  const parseOne = (raw) => {
    if (raw.length > MAX_MATH_SOURCE || hasLeadingAnnotationInSemantics(raw)) return null;
    const clean = stripAnnotations(raw);
    stack = [];
    root = null;
    invalid = false;
    nodeCount = 0;
    ignoredDepth = 0;
    ignoredRootStart = -1;
    parser.reset();
    parser.end(clean);
    if (invalid || ignoredDepth !== 0 || stack.length !== 0 || !root || root.name !== 'math') return null;
    const rendered = renderNode(root, decode);
    if (!rendered) return null;
    const text = rendered.text.trim();
    if (!text || text.length > MAX_MATH_OUTPUT || SENTINEL_OR_LINEBREAK.test(text)) return null;
    return text;
  };

  const out = [];
  let cursor = 0;
  let pos = 0;
  let codeDepth = 0;
  let mathDepth = 0;
  let mathStart = -1;
  let nestedMath = false;
  let mathCount = 0;
  let changed = false;
  let lastLinearEnd = -1;
  let lastLinear = '';
  let noAnnotUntil = -1;
  let noAnnotXmlUntil = -1;

  while (pos < body.length) {
    const lt = body.indexOf('<', pos);
    if (lt < 0) break;
    const tag = readTag(body, lt);
    if (!tag) { pos = lt + 1; continue; }
    if (tag.unclosed) break;
    if (tag.comment || tag.other) { pos = tag.end + 1; continue; }

    const { name, closing, selfClosing, end } = tag;
    if (mathDepth === 0 && !closing && !selfClosing && RAW_TEXT_TAGS.has(name)) {
      const closeEnd = findRawClose(body, end + 1, name);
      if (closeEnd < 0) break;
      pos = closeEnd + 1;
      continue;
    }

    if (mathDepth > 0 && !closing && !selfClosing && (name === 'annotation' || name === 'annotation-xml')) {
      const limit = mathStart + MAX_MATH_SOURCE;
      const skip = name === 'annotation' ? pos < noAnnotUntil : pos < noAnnotXmlUntil;
      if (!skip) {
        const closeEnd = findAnnotationClose(body, end + 1, name, limit);
        if (closeEnd >= 0) {
          pos = closeEnd + 1;
          continue;
        }
        if (name === 'annotation') noAnnotUntil = limit;
        else noAnnotXmlUntil = limit;
      }
    }

    pos = end + 1;
    if (selfClosing) continue;

    if (name === 'code') {
      if (mathDepth === 0) codeDepth = closing ? Math.max(0, codeDepth - 1) : codeDepth + 1;
      continue;
    }
    if (codeDepth > 0 || name !== 'math') continue;

    if (!closing) {
      if (mathDepth === 0) {
        mathStart = lt;
        nestedMath = false;
      } else {
        nestedMath = true;
      }
      mathDepth++;
    } else if (mathDepth > 0) {
      mathDepth--;
      if (mathDepth === 0) {
        const mathEnd = end + 1;
        const raw = body.slice(mathStart, mathEnd);
        mathCount++;
        const linear = (!nestedMath && mathCount <= MAX_MATH_ELEMENTS) ? parseOne(raw) : null;
        if (linear !== null) {
          let escaped = escapeHtml(linear);
          const before = edgeChar(body, mathStart, -1);
          const after = edgeChar(body, mathEnd, 1);
          const adjacentPrev = lastLinearEnd >= 0 &&
            onlyInlineWrapperGap(body.slice(lastLinearEnd, mathStart)) &&
            EDGE_LEFT.test(lastLinear);
          if ((EDGE_LEFT.test(before) || adjacentPrev) && EDGE_RIGHT.test(linear)) escaped = ' ' + escaped;
          if (EDGE_LEFT.test(linear) && EDGE_RIGHT.test(after)) escaped += ' ';
          out.push(body.slice(cursor, mathStart), escaped);
          cursor = mathEnd;
          lastLinearEnd = mathEnd;
          lastLinear = linear;
          changed = true;
        } else {
          const fallback = stripAnnotations(raw);
          if (fallback !== raw) {
            out.push(body.slice(cursor, mathStart), fallback);
            cursor = mathEnd;
            changed = true;
          }
          lastLinearEnd = -1;
          lastLinear = '';
        }
        mathStart = -1;
      }
    }
  }

  if (!changed) return body;
  out.push(body.slice(cursor));
  return out.join('');
}
