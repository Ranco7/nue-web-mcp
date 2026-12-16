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

export function interstitialReason(text, title = '') {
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
    )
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
const MIN_USEFUL_CHARS = 280;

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

export function unreadableReason(page, raw) {
  if (!raw) {
    const challenge = interstitialReason(page.text, page.title);
    if (challenge) return challenge;
  }
  if (page.plain || (page.semantic && page.text.length < MIN_USEFUL_CHARS))
    return page.text.trim() ? undefined : 'empty response';
  return shellReason(page.text);
}
