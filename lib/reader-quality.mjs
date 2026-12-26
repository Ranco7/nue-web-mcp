import { Parser } from 'htmlparser2';
import { VendorError } from './util.mjs';

const history = new Map();
const ttl = 30 * 60 * 1000;
export function readerOrder(host, names) {
  const item = history.get(host);
  if (!item || item.expires <= Date.now()) return names;
  return [...names].sort(
    (a, b) => (item.scores[b] ?? 0) - (item.scores[a] ?? 0),
  );
}
export function recordReader(host, reader, ok) {
  const old = history.get(host);
  const scores = old && old.expires > Date.now() ? old.scores : {};
  scores[reader] = Math.min(
    3,
    Math.max(-3, (scores[reader] ?? 0) + (ok ? 1 : -2)),
  );
  history.delete(host);
  history.set(host, { scores, expires: Date.now() + ttl });
  if (history.size > 256) history.delete(history.keys().next().value);
}

const invisibleChars = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b\u202a-\u202e\u2066-\u2069\ufeff]/g;
const hiddenAttr = /\s(?:hidden(?=[\s=>/])|aria-hidden\s*=\s*["']?true\b)|\sstyle\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i;
const htmlTagPattern = /<\/?([a-z][\w:-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const voidHtmlTags = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

// Leave ZWJ and ZWNJ in place; they carry meaning in emoji and several scripts.
export function visibleText(value) {
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20) {
      if (c !== 10 && c !== 9 && c !== 13) return value.replace(invisibleChars, '');
    } else if (c >= 0x200b) {
      if (c === 0x200b || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff) {
        return value.replace(invisibleChars, '');
      }
    }
  }
  return value;
}
export function visibleHtml(body) {
  if (!hiddenAttr.test(body)) return body;
  const chunks = [];
  const hidden = [];
  let emitted = 0;
  htmlTagPattern.lastIndex = 0;
  let tag;
  while ((tag = htmlTagPattern.exec(body)) !== null) {
    const markup = tag[0];
    const name = tag[1].toLowerCase();
    if (markup.charCodeAt(1) === 47) { // '</'
      if (hidden.length && hidden[hidden.length - 1] === name) {
        hidden.pop();
        if (!hidden.length) emitted = tag.index + markup.length;
      }
      continue;
    }
    if (
      voidHtmlTags.has(name) ||
      markup.charCodeAt(markup.length - 2) === 47 // '/>'
    )
      continue;
    if (hidden.length) {
      if (name === hidden[hidden.length - 1]) hidden.push(name);
    } else if (markup.length >= 9 && hiddenAttr.test(markup)) {
      chunks.push(body.slice(emitted, tag.index));
      hidden.push(name);
    }
  }
  if (!hidden.length) chunks.push(body.slice(emitted));
  return chunks.join(' ');
}

const softServerErrorTitle = /^(?:error\s+)?(?:50[0234](?:\s*[-–—:|]\s*|\s+))?(?:temporary\s+server\s+error|service\s+(?:temporarily\s+)?unavailable|internal\s+server\s+error|bad\s+gateway|gateway\s+time(?:-|\s*)?out)(?:\s*\(50[0234]\))?(?:\s*[-–—|:]\s*[^-–—|:]{1,40})?$/i;
const docErrorTitleHint = /\b(?:http|rfc|mdn|wikipedia|docs?|documentation|reference|spec(?:ification)?|status(?:\s+codes?)?|glossary|guide|tutorial|how\s+to|fix|troubleshoot(?:ing)?|explain(?:ed)?|meaning|causes?|postmortem|incident|blog|forum|stack\s*overflow|github|issues?|example|demo|test)\b/i;
const softServerErrorBody = /\b(?:we(?:'|’|\s+a)re\s+sorry\b[^.\n]{0,80}\b(?:cannot|can['’]t|unable\s+to|could\s+not|couldn['’]t)\s+(?:provide|serve|process|complete|fulfill|display|load|handle)|(?:we\s+)?(?:cannot|can['’]t|are\s+(?:temporarily\s+)?unable\s+to)\s+(?:provide|serve|process|complete|fulfill|display|load)\s+(?:the\s+page\s+you\s+requested|your\s+request|this\s+page\s+right\s+now)|server\s+(?:is\s+temporarily\s+unable\s+to\s+(?:service|serve|handle|process)|encountered\s+a\s+temporary\s+error\s+and\s+could\s+not\s+complete)\s+your\s+request|(?:this\s+)?(?:service|site|server|page)\s+is\s+temporarily\s+unavailable\b[\s\S]{0,120}\bplease\s+try\s+again)\b/i;
const softServerErrorMaxWords = 80;
const softServerErrorMaxChars = 500;

// Extract non-link prose in strict O(n) time, exiting early once word or
// alphanumeric character count exceeds the cap so real articles, CJK prose,
// and hostile unclosed-link floods fail open in linear time.
function boundedNonLinkProse(text, maxWords, maxChars) {
  if (/(?:^|\n)(?:`{3,}|~{3,})/.test(text)) return undefined;
  const parts = [];
  let words = 0;
  let alnumChars = 0;
  const append = (chunk) => {
    const cleaned = chunk.replace(/https?:\/\/\S+/gi, ' ');
    for (const match of cleaned.matchAll(/[\p{L}\p{N}]+/gu)) {
      words++;
      alnumChars += match[0].length;
      if (words > maxWords || alnumChars > maxChars) return false;
    }
    parts.push(cleaned);
    return true;
  };
  let i = 0;
  let plainStart = 0;
  let parenSteps = 0;
  const n = text.length;
  while (i < n) {
    if (text.charCodeAt(i) === 91) { // '['
      let j = i + 1;
      while (j < n && text.charCodeAt(j) !== 91 && text.charCodeAt(j) !== 93) j++;
      if (j < n && text.charCodeAt(j) === 93 && text.charCodeAt(j + 1) === 40) { // ']('
        let k = j + 2;
        let depth = 1;
        while (k < n && depth > 0) {
          if (++parenSteps > n) return undefined;
          const c = text.charCodeAt(k);
          if (c <= 32) break;
          if (c === 40) depth++;
          else if (c === 41) depth--;
          k++;
        }
        if (depth === 0) {
          if (i > plainStart && !append(text.slice(plainStart, i))) return undefined;
          i = k;
          plainStart = k;
          continue;
        }
      }
      i = j > i ? j : i + 1;
      continue;
    }
    i++;
  }
  if (n > plainStart && !append(text.slice(plainStart, n))) return undefined;
  return parts.join(' ');
}

function softServerError(text, title) {
  const cleanTitle = visibleText(title ?? '').trim();
  if (!cleanTitle || !softServerErrorTitle.test(cleanTitle) || docErrorTitleHint.test(cleanTitle))
    return false;
  const prose = boundedNonLinkProse(text, softServerErrorMaxWords, softServerErrorMaxChars);
  return prose !== undefined && softServerErrorBody.test(prose);
}

export function interstitialReason(text, title = '', { allowSoftServerError = true } = {}) {
  const lead = text.trim().slice(0, 1400);
  if (
    /^(just a moment(?:\.{0,3})?|access denied|403 forbidden|security checkpoint|security verification|attention required!?\s*\|\s*cloudflare)$/i.test(
      title.trim(),
    ) ||
    /^(?:#{1,3}\s*|Title:\s*)?(?:just a moment\.{2,}|403 forbidden\b|you.ve been blocked by network security|verify (?:that )?you are human\b|checking your browser before accessing)/i.test(
      lead,
    ) ||
    /(?:^|\n)Warning: Target URL returned error (?:40[1349]|5\d\d)\b/i.test(
      lead,
    ) ||
    (allowSoftServerError && softServerError(text, title))
  )
    return 'access challenge or upstream error page';
  const lines = text.split('\n').filter((line) => line.trim());
  if (
    lines.length >= 3 &&
    lines.filter((line) =>
      /^(?:advertisement|sponsored link|广告位招租|推广链接)(?:\s|$)/i.test(
        line.trim(),
      ),
    ).length >
      lines.length / 2
  )
    return 'mostly advertising placeholders';
}

/** Text shorter than this after extraction is treated as a JS shell, not content. */
export const MIN_USEFUL_CHARS = 280;
/** Private marker for a proven standalone native `<details>` disclosure (< MIN_USEFUL_CHARS). */
export const NATIVE_DETAILS_DOCUMENT = Symbol('standalone native details disclosure');

/** Signals that a page is a client-rendered shell rather than real content. */
export const SHELL_MARKERS = [
  /you need to enable javascript/iu,
  /enable javascript to (?:run|view|continue)/iu,
  /javascript (?:is )?(?:required|disabled)/iu,
  /this (?:page|site) requires javascript/iu,
];

/**
 * Decide whether extracted text is real content or a JavaScript shell.
 *
 * @param {string} text
 * @returns {string | undefined} a reason when the text is not usable.
 */
export function shellReason(text) {
  if (text.length < MIN_USEFUL_CHARS) {
    return `only ${text.length} characters of text (looks like a JavaScript shell)`;
  }
  const head = text.slice(0, 2000);
  const marker = SHELL_MARKERS.find((pattern) => pattern.test(head));
  if (marker !== undefined) return 'page says JavaScript is required to render';
  return undefined;
}

const anubisPrecheck = /anubis_version/i;
const anubisInertTags = new Set([
  'pre', 'code', 'template', 'noscript', 'svg', 'math', 'xmp', 'iframe', 'textarea', 'title', 'style',
]);
const anubisMainJsPath = /(?:^|\/)\.within\.website\/x\/cmd\/anubis\/static\/js\/main\.mjs(?:[?#]|$)/i;
const anubisPensivePath = /(?:^|\/)\.within\.website\/x\/cmd\/anubis\/static\/img\/pensive\.webp(?:[?#]|$)/i;
const anubisDenyImgPath = /(?:^|\/)\.within\.website\/x\/cmd\/anubis\/static\/img\/(?:reject|sad)\.webp(?:[?#]|$)/i;
const isSameOriginPath = value =>
  typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\');
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function validAnubisChallengePayload(raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return false; }
  if (!isPlainObject(data) || !Object.hasOwn(data, 'rules') || !Object.hasOwn(data, 'challenge')) return false;
  const { rules, challenge } = data;
  if (!isPlainObject(rules) || !Object.hasOwn(rules, 'algorithm') ||
      typeof rules.algorithm !== 'string' || !rules.algorithm.trim()) return false;
  if (typeof challenge === 'string') return challenge.trim().length > 0;
  return isPlainObject(challenge) && Object.keys(challenge).length > 0;
}

// Detect Anubis HTTP-200 bot-challenge and access-denied interstitials strictly
// from official TecharoHQ/anubis HTML structure (v1.15-v1.29+, all challenge
// methods and locales), never from prose heuristics or script execution.
export function anubisChallengeReason(html, mediaType) {
  if (typeof html !== 'string' ||
      (mediaType && mediaType !== 'text/html' && mediaType !== 'application/xhtml+xml') ||
      !anubisPrecheck.test(html)) return undefined;
  let headState = 'before'; // 'before' | 'in' | 'after'
  let sawBody = false;
  let inertDepth = 0;
  let mainDepth = 0;
  let captureKind = null;
  let captureBuf = '';
  let captureOverflow = false;
  let hasVersion = false;
  let hasChallenge = false;
  let hasMainH1Title = false;
  let hasStatusP = false;
  let hasTestArea = false;
  let hasMainMjs = false;
  let hasPensiveImg = false;
  let hasDenyImg = false;
  let result;
  let done = false;

  const stop = () => {
    done = true;
    parser.pause();
  };

  const parser = new Parser({
    onopentag(name, attrs) {
      if (done) return;
      if (inertDepth > 0) {
        if (anubisInertTags.has(name)) inertDepth++;
        return;
      }
      if (anubisInertTags.has(name)) {
        inertDepth = 1;
        return;
      }
      if (name === 'head' && headState === 'before' && !sawBody) {
        headState = 'in';
        return;
      }
      if (name === 'body') {
        if (headState !== 'after') {
          headState = 'after';
          if (!hasVersion) { stop(); return; }
        }
        sawBody = true;
        return;
      }
      if (headState === 'in' && name === 'script' && attrs.src === undefined) {
        const id = attrs.id?.trim().toLowerCase();
        const type = attrs.type?.split(';', 1)[0].trim().toLowerCase();
        if (type === 'application/json' && (id === 'anubis_version' || id === 'anubis_challenge')) {
          captureKind = id;
          captureBuf = '';
          captureOverflow = false;
        }
        return;
      }
      if (!sawBody || !hasVersion) return;
      if (name === 'main') { mainDepth++; return; }
      if (mainDepth === 0) return;
      const id = attrs.id?.trim().toLowerCase();
      if (name === 'h1' && id === 'title') hasMainH1Title = true;
      else if (name === 'p' && id === 'status') hasStatusP = true;
      else if (name === 'div' && id === 'testarea') hasTestArea = true;
      else if (name === 'script' && isSameOriginPath(attrs.src) && anubisMainJsPath.test(attrs.src))
        hasMainMjs = true;
      else if (name === 'img' && id === 'image' && isSameOriginPath(attrs.src)) {
        if (anubisPensivePath.test(attrs.src)) hasPensiveImg = true;
        else if (anubisDenyImgPath.test(attrs.src)) hasDenyImg = true;
      }
    },
    ontext(chunk) {
      if (done || !captureKind || captureOverflow) return;
      const limit = captureKind === 'anubis_version' ? 128 : 65536;
      if (captureBuf.length + chunk.length > limit) {
        captureOverflow = true;
        captureBuf = '';
      } else {
        captureBuf += chunk;
      }
    },
    onclosetag(name, isImplied) {
      if (done) return;
      if (inertDepth > 0) {
        if (anubisInertTags.has(name)) inertDepth--;
        return;
      }
      if (captureKind && name === 'script') {
        const kind = captureKind;
        const raw = captureBuf;
        const overflow = captureOverflow;
        captureKind = null;
        captureBuf = '';
        captureOverflow = false;
        if (!isImplied && !overflow) {
          if (kind === 'anubis_version') {
            try {
              const v = JSON.parse(raw);
              if (typeof v === 'string' && v.trim().length > 0 && v.length <= 64) hasVersion = true;
            } catch {}
          } else if (kind === 'anubis_challenge' && validAnubisChallengePayload(raw)) {
            hasChallenge = true;
          }
          if (hasVersion && hasChallenge) {
            result = 'challenge';
            stop();
          }
        }
        return;
      }
      if (name === 'head' && headState === 'in') {
        headState = 'after';
        if (!hasVersion) stop();
        return;
      }
      if (name === 'main' && mainDepth > 0) mainDepth--;
    },
  }, { lowerCaseTags: true, lowerCaseAttributeNames: true });

  const chunkSize = 32768;
  const maxScan = 262144;
  for (let off = 0; off < html.length && !done; off += chunkSize) {
    parser.write(html.slice(off, off + chunkSize));
    if (!done && off + chunkSize >= maxScan) stop();
  }
  if (!done) parser.end();
  if (result) return result;
  if (hasVersion && hasMainH1Title) {
    if (hasStatusP && hasTestArea && hasMainMjs && hasPensiveImg) return 'challenge';
    if (hasDenyImg && !hasMainMjs) return 'deny';
  }
  return undefined;
}

export function anubisChallengeError(kind) {
  return new VendorError(
    kind === 'deny'
      ? 'Target returned an Anubis access-denied page'
      : 'Target returned an Anubis bot-verification challenge page',
    { vendor: 'direct', code: 'AUTH', failover: false },
  );
}

export function unreadableReason(page, raw, { partial = false } = {}) {
  if (!raw) {
    const allowSoftServerError =
      !partial &&
      page.extractor !== 'parallel' &&
      (!page.plain || page.extractor === 'firecrawl');
    const challenge = interstitialReason(page.text, page.title, { allowSoftServerError });
    if (challenge) return challenge;
  }
  if (page.plain || ((page.semantic || page[NATIVE_DETAILS_DOCUMENT]) && page.text.length < MIN_USEFUL_CHARS))
    return page.text.trim() ? undefined : 'empty response';
  return shellReason(page.text);
}
