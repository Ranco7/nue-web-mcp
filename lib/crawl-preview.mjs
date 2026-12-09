import { DomHandler, Parser } from 'htmlparser2';

const tag = n => n?.type === 'tag';
const classes = (node, token) => (node.attribs?.class ?? '').split(/\s+/u).includes(token);
const excluded = /^(?:template|noscript|iframe|svg|math|textarea)$/u;
const interactiveLabel = /^(?:a|button|select|template|noscript|iframe|svg|math)$/u;
// Match the extractor's existing floor for selecting independent main prose.
const MIN_BODY_TEXT = 280;
// The header and its nearest independent content are enough for this
// proof. Do not allocate a second DOM for a whole large manual.
const BANNER_SCAN_CHARS = 32 * 1024;
class CrawlMenuDom extends DomHandler {
  explicitlyClosed = new WeakSet();
  onclosetag(name, implied) {
    const node = this.tagStack.at(-1);
    if (!implied && node?.name === name) this.explicitlyClosed.add(node);
    super.onclosetag();
  }
}
const alert = n => /^(?:alert|alertdialog)(?:\s|$)/iu.test(n.attribs.role?.trim() ?? '') ||
  n.attribs['aria-live']?.trim().toLowerCase() === 'assertive';
const hidden = n => Object.hasOwn(n.attribs, 'hidden') || Object.hasOwn(n.attribs, 'inert') ||
  n.attribs['aria-hidden'] === 'true';

function* elements(root) {
  const pending = [...(root.children ?? [])].reverse();
  while (pending.length) {
    const node = pending.pop();
    if (!tag(node) || hidden(node) || excluded.test(node.name)) continue;
    yield node;
    if (node.name === 'pre') continue;
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
  }
}

function hasTextOutsideControls(root, minimum = 1) {
  const pending = [...(root.children ?? [])];
  let length = 0;
  while (pending.length) {
    const node = pending.pop();
    if (node.type === 'text' && /[\p{L}\p{N}]/u.test(node.data)) {
      length += node.data.replace(/\s+/gu, ' ').trim().length;
      if (length >= minimum) return true;
    }
    if (tag(node) && !hidden(node) && !interactiveLabel.test(node.name))
      for (const child of node.children) pending.push(child);
  }
  return false;
}

function closedSpan(node, closed) {
  const start = node.startIndex, end = node.endIndex + 1;
  if (!closed.has(node) || !Number.isInteger(start) || !Number.isInteger(end) || end <= start) return;
  return { start, end };
}

function linkTargets(list, base) {
  const items = list.children.filter(node => tag(node) && node.name === 'li');
  if (items.length < 3) return [];
  const hints = [];
  for (const item of items) {
    const anchor = item.children.find(node => tag(node) && node.name === 'a');
    const href = anchor?.attribs.href;
    if (href === undefined || hasTextOutsideControls(item)) return [];
    if (!URL.canParse(href, base)) continue;
    const url = new URL(href, base);
    if (url.origin === base.origin && !url.username && !url.password) {
      url.hash = '';
      hints.push(url.href);
    }
  }
  return [...new Set(hints)];
}

function leadingMenus(container, nodes, closed, base) {
  const first = container.children.find(n => tag(n) && !hidden(n) && !excluded.test(n.name));
  if (!first || first.name !== 'div' || !classes(first, 'nosearch')) return;
  const span = closedSpan(first, closed);
  if (!span) return;
  const logo = first.children.find(tag);
  if (logo?.name !== 'a' || !logo.attribs.href ||
      !logo.children.some(n => tag(n) && n.name === 'img')) return;
  const contents = [...elements(first)];
  if (alert(first) || contents.some(n => alert(n) ||
      /^(?:main|article|section|p|h[1-6]|table|pre|blockquote|dl)$/u.test(n.name))) return;
  const lists = contents.filter(n => /^(?:ul|ol)$/u.test(n.name));
  if (lists.length !== 2) return;
  const [desktop, mobile] = lists.map(n => linkTargets(n, base));
  if (desktop.length < 3 || mobile.length < 3) return;
  const responsiveLinks = new Set(mobile);
  if (desktop.filter(link => responsiveLinks.has(link)).length < 2) return;
  if (!nodes.some(n => n.startIndex >= span.end &&
    /^(?:h[1-6]|p|pre|dd)$/u.test(n.name) && hasTextOutsideControls(n))) return;
  const remaining = container.children.filter(n => n.startIndex >= span.end);
  if (!hasTextOutsideControls({ children: remaining }, MIN_BODY_TEXT)) return;
  const deferred = lists.map(node => closedSpan(node, closed));
  if (deferred.every(menu => menu && menu.start >= span.start && menu.end <= span.end)) return deferred;
}

// Defer only the two explicitly closed, corroborating responsive lists.
// The banner and any individual notice stay in their original position.
// Apply this within the existing selected preview, never to the source
// representation or to the HTML from which the crawl frontier is derived.
export function deferLeadingCrawlMenus(html, baseUrl) {
  const prefix = html.slice(0, BANNER_SCAN_CHARS);
  if (!/\bnosearch\b/iu.test(prefix) || !URL.canParse(baseUrl)) return html;
  const handler = new CrawlMenuDom(undefined, { withStartIndices: true, withEndIndices: true });
  new Parser(handler).end(prefix);
  const doc = handler.root, nodes = [...elements(doc)];
  const container = nodes.find(n => n.name === 'body') ?? doc;
  const spans = leadingMenus(container, nodes, handler.explicitlyClosed, new URL(baseUrl)) ?? [];
  if (!spans.length) return html;
  spans.sort((a,b) => a.start - b.start);
  const kept = [], deferred = [];
  let cursor = 0;
  for (const { start, end } of spans) {
    if (start < cursor) return html;
    kept.push(html.slice(cursor, start));
    deferred.push(html.slice(start, end));
    cursor = end;
  }
  return kept.join(' ') + ' ' + html.slice(cursor) + '\n' + deferred.join('\n');
}
