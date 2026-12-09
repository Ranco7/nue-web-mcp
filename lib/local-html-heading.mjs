import { parseDocument } from 'htmlparser2';
import { witnessHtmlHeading } from './html-extraction.mjs';
import { oneLine } from './util.mjs';

const heading = /^h([1-6])$/u;
const containers = new Set(['article', 'div', 'header', 'main', 'section']);
const safeRoles = new Set(['', 'article', 'document', 'heading', 'main', 'region']);
const htmlLimit = 512 * 1024;

// The structural reader accepts a narrow subset. In particular, avoid
// raw-text/foreign parsing modes not needed for a primary release heading.
const uncertainMode = /<(?:iframe|noembed|noframes|noscript|plaintext|svg|math)(?=[\s/>])/iu;

// Inspect only literal inline hiding declarations. Keep CSS token boundaries:
// a comment may separate a name from ':' or a property from its value, but
// it must not join two identifiers. Strings and grouped values may contain
// semicolons without starting a declaration. This is not a CSS cascade.
const inlineCssPart = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*'?|\\[\s\S]|[{}()\[\];]/gu;
const literalHidden = /(?:^|;)\s*(?:display\s*:\s*none|(?:content-)?visibility\s*:\s*hidden)\s*(?:!\s*important\s*)?(?:;|$)/iu;

function hasInlineHide(style) {
  if (!style) return false;
  let nesting = 0;
  const declarations = style.replace(inlineCssPart, part => {
    if (part.startsWith('/*')) return ' ';
    if (part[0] === '"' || part[0] === "'" || part[0] === '\\') return '\0';
    if ('([{'.includes(part)) nesting++;
    else if (')]}'.includes(part)) nesting = Math.max(0, nesting - 1);
    else if (part === ';' && nesting) return '\0';
    return part;
  });
  return literalHidden.test(declarations);
}

function excluded(node) {
  const attrs = node.attribs ?? {};
  return ['hidden', 'inert', 'popover'].some(name => Object.hasOwn(attrs, name)) ||
    attrs['aria-hidden']?.trim().toLowerCase() === 'true' ||
    !safeRoles.has((attrs.role ?? '').trim().toLowerCase()) ||
    hasInlineHide(attrs.style);
}

// Only walk ordinary publication containers. A heading under an aside, list,
// quotation, table, example, template or dialog cannot be a page-level record.
function* primaryNodes(root) {
  const stack = [root.children[Symbol.iterator]()];
  while (stack.length) {
    const step = stack.at(-1).next();
    if (step.done) { stack.pop(); continue; }
    const node = step.value;
    if (node.type !== 'tag' || excluded(node)) continue;
    yield node;
    if (containers.has(node.name)) stack.push(node.children[Symbol.iterator]());
  }
}

function plainText(node) {
  if (!node || node.children.some(child => child.type !== 'text')) return;
  return oneLine(node.children.map(child => child.data).join(''));
}

function soleChild(node, name) {
  const nodes = node.children.filter(child => child.type === 'tag' && child.name === name);
  return nodes.length === 1 ? nodes[0] : undefined;
}

export function publisherHtmlHeading(source, readText, parseRelease) {
  const { html, url } = source;
  if (!html || html.length > htmlLimit || !/<h[1-6](?=[\s>])/iu.test(html) || uncertainMode.test(html)) return;
  const doc = parseDocument(html, { withStartIndices: true, withEndIndices: true });
  const root = soleChild(doc, 'html') ?? doc;
  const body = soleChild(root, 'body') ?? root;
  if (excluded(root) || excluded(body)) return;
  const mains = [];
  for (const node of primaryNodes(body)) {
    if (node.name !== 'main') continue;
    if (mains.length) return;
    mains.push(node);
  }
  let selected;
  for (const node of primaryNodes(mains[0] ?? body)) {
    const rank = heading.exec(node.name)?.[1];
    if (!rank) continue;
    const level = Number(rank);
    const text = plainText(node);
    const parsed = parseRelease(text);
    if (selected) {
      if (level <= selected.level || parsed) return;
      continue;
    }
    if (!parsed || !new RegExp('</h' + rank + '\\s*>$', 'iu').test(html.slice(node.startIndex, node.endIndex + 1))) return;
    // A standalone body heading without an explicit publication landmark
    // needs independent confirmation from the document's actual title.
    let article;
    for (let p = node.parent; p && p !== body && !article; p = p.parent) article = p.name === 'article';
    if (!mains.length && !article && plainText(soleChild(soleChild(root, 'head') ?? root, 'title')) !== text) return;
    selected = { level, parsed, text, sourceStart: node.startIndex, sourceId: node.attribs?.id };
  }
  if (!selected) return;
  const quote = '#'.repeat(selected.level) + ' ' + selected.text;
  const at = witnessHtmlHeading(html, url, readText, selected.sourceStart, quote, selected.sourceId);
  if (at !== undefined) return { quote, at, parsed: selected.parsed };
}
