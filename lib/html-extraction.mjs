import { PREVIEW_LINKS, previewLinkTrace } from './preview-links.mjs';
import { DecodingMode, EntityDecoder, fromCodePoint, htmlDecodeTree } from 'entities/decode';
import { DomUtils, parseDocument, Parser } from 'htmlparser2';
import { oneLine } from './util.mjs';
import { MIN_USEFUL_CHARS, NATIVE_DETAILS_DOCUMENT, visibleHtml, visibleText } from './reader-quality.mjs';
import { deferLeadingCrawlMenus } from './crawl-preview.mjs';
import { hasSectionBoundaryText } from './passages.mjs';
import { linearizeMathMl } from './mathml.mjs';

const isAsciiLetter = c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isTagNameChar = c => isAsciiLetter(c) || (c >= 48 && c <= 57) || c === 45 || c === 58 || c === 95;
const isHtmlSpace = c => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

function startTagAttrPos(html, lt) {
  const len = html.length;
  let i = lt + 1;
  if (i >= len || !isAsciiLetter(html.charCodeAt(i))) return -1;
  i++;
  while (i < len && isTagNameChar(html.charCodeAt(i))) i++;
  return i < len && isHtmlSpace(html.charCodeAt(i)) ? i : -1;
}

const createTagBudget = html => ({
  nextEq: -2,
  failedScanBudget: html.length * 2,
  unclosedDoubleAt: html.length,
  unclosedSingleAt: html.length,
});

// Strict O(n) HTML5 quote-aware tag-end scan with no length cap on valid quoted
// attributes. Quotes open only immediately after `=` (+ optional whitespace).
// Reaching EOF inside `"`/`'` proves that quoteStart is the last occurrence of
// that quote in `html`, so any later quote of the same kind at >= quoteStart is
// unclosed; failedScanBudget bounds all other wasted post-nextGt scanning.
function scanTagEnd(html, attrStart, nextGt, budget) {
  const len = html.length;
  let quote = 0;
  let quoteStart = -1;
  let afterEq = false;
  for (let i = attrStart; i < len; i++) {
    if (i > nextGt && i - nextGt > budget.failedScanBudget) {
      budget.failedScanBudget = 0;
      return -1;
    }
    const c = html.charCodeAt(i);
    if (quote) {
      if (c === quote) quote = 0;
    } else if (c === 62) {
      return i;
    } else if ((c === 34 || c === 39) && afterEq) {
      if (i >= (c === 34 ? budget.unclosedDoubleAt : budget.unclosedSingleAt)) {
        if (i > nextGt) budget.failedScanBudget = Math.max(0, budget.failedScanBudget - (i - nextGt));
        return -1;
      }
      quote = c;
      quoteStart = i;
      afterEq = false;
    } else if (c === 61) {
      afterEq = true;
    } else if (!isHtmlSpace(c)) {
      afterEq = false;
    }
  }
  if (quote === 34 && quoteStart < budget.unclosedDoubleAt) {
    budget.unclosedDoubleAt = quoteStart;
  } else if (quote === 39 && quoteStart < budget.unclosedSingleAt) {
    budget.unclosedSingleAt = quoteStart;
  } else if (len > nextGt) {
    budget.failedScanBudget = Math.max(0, budget.failedScanBudget - (len - nextGt));
  }
  return -1;
}

// Locate the closing `>` of a tag opened at `lt`, respecting HTML5 quoted
// attributes in strict O(n) time via monotonic `nextEq` and EOF quote proofs.
function findOpenTagEnd(html, lt, budget, knownGt = -1) {
  const nextGt = knownGt > lt ? knownGt : html.indexOf('>', lt + 1);
  if (nextGt < 0) return -1;
  const attrPos = startTagAttrPos(html, lt);
  if (attrPos > 0 && attrPos < nextGt) {
    if (budget.nextEq === -2 || (budget.nextEq >= 0 && budget.nextEq < attrPos)) {
      budget.nextEq = html.indexOf('=', attrPos);
    }
    if (budget.nextEq > 0 && budget.nextEq < nextGt) {
      const scanned = scanTagEnd(html, attrPos, nextGt, budget);
      if (scanned >= 0) return scanned;
    }
  }
  return nextGt;
}

// Strictly O(n) quote-aware replacement for `/<[^>]+>/gu`.
function stripHtmlTags(html) {
  let lt = html.indexOf('<');
  if (lt < 0) return html;
  let nextGt = html.indexOf('>', lt + 1);
  if (nextGt < 0) return html;
  let out = '';
  let cursor = 0;
  const budget = createTagBudget(html);
  while (lt >= 0) {
    if (nextGt <= lt) {
      nextGt = html.indexOf('>', lt + 1);
      if (nextGt < 0) break;
    }
    if (nextGt === lt + 1) {
      lt = html.indexOf('<', lt + 1);
      continue;
    }
    const end = findOpenTagEnd(html, lt, budget, nextGt);
    out += html.slice(cursor, lt);
    cursor = end + 1;
    lt = html.indexOf('<', cursor);
  }
  return cursor === 0 ? html : out + html.slice(cursor);
}

function replaceOpenTags(html, openRe, replacer) {
  openRe.lastIndex = 0;
  let m = openRe.exec(html);
  if (!m) return html;
  let out = '';
  let cursor = 0;
  const budget = createTagBudget(html);
  while (m) {
    const end = findOpenTagEnd(html, m.index, budget);
    if (end < 0) break;
    out += html.slice(cursor, m.index) + replacer(html.slice(m.index, end + 1), m);
    cursor = end + 1;
    openRe.lastIndex = cursor;
    m = openRe.exec(html);
  }
  return cursor === 0 ? html : out + html.slice(cursor);
}

function replaceElements(html, openRe, replacer) {
  openRe.lastIndex = 0;
  let m = openRe.exec(html);
  if (!m) return html;
  let out = '';
  let cursor = 0;
  const budget = createTagBudget(html);
  const closeCache = new Map();
  const missingClose = new Set();
  while (m) {
    const end = findOpenTagEnd(html, m.index, budget);
    if (end < 0) break;
    const tagName = m[1].toLowerCase();
    if (missingClose.has(tagName)) {
      openRe.lastIndex = end + 1;
      m = openRe.exec(html);
      continue;
    }
    let closeRe = closeCache.get(tagName);
    if (!closeRe) {
      closeRe = new RegExp(`</${tagName}\\s*>`, 'giu');
      closeCache.set(tagName, closeRe);
    }
    closeRe.lastIndex = end + 1;
    const cm = closeRe.exec(html);
    if (!cm) {
      missingClose.add(tagName);
      openRe.lastIndex = end + 1;
      m = openRe.exec(html);
      continue;
    }
    const closeEnd = cm.index + cm[0].length;
    out += html.slice(cursor, m.index) + replacer(html.slice(m.index, closeEnd), html.slice(end + 1, cm.index), m.index);
    cursor = closeEnd;
    openRe.lastIndex = cursor;
    m = openRe.exec(html);
  }
  return cursor === 0 ? html : out + html.slice(cursor);
}

function firstHrefAttr(attrs) {
  const re = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu;
  let am;
  while ((am = re.exec(attrs)) !== null) {
    if (am[1].toLowerCase() === 'href') return am[2] ?? am[3] ?? am[4];
  }
  return undefined;
}

function replaceAnchors(body, formatLink) {
  const openRe = /<a(?=[\s>])/giu;
  const closeRe = /<\/a\s*>/giu;
  let m = openRe.exec(body);
  if (!m) return body;
  let out = '';
  let cursor = 0;
  const budget = createTagBudget(body);
  let closeMatch = null;
  while (m) {
    const start = m.index;
    const openEnd = findOpenTagEnd(body, start, budget);
    if (openEnd < 0) break;
    if (!closeMatch || closeMatch.index <= openEnd) {
      closeRe.lastIndex = openEnd + 1;
      closeMatch = closeRe.exec(body);
      if (!closeMatch) break;
    }
    openRe.lastIndex = openEnd + 1;
    const nested = openRe.exec(body);
    if (nested && nested.index < closeMatch.index) {
      m = nested;
      continue;
    }
    const attrPos = startTagAttrPos(body, start);
    const href = attrPos > 0 && attrPos < openEnd ? firstHrefAttr(body.slice(attrPos, openEnd)) : undefined;
    if (href === undefined) {
      m = nested;
      continue;
    }
    const closeEnd = closeMatch.index + closeMatch[0].length;
    out += body.slice(cursor, start) + formatLink(href, body.slice(openEnd + 1, closeMatch.index));
    cursor = closeEnd;
    if (nested && nested.index >= cursor) {
      m = nested;
    } else {
      openRe.lastIndex = cursor;
      m = openRe.exec(body);
    }
  }
  return cursor === 0 ? body : out + body.slice(cursor);
}

function hasTableHiddenAttr(body, cellOnly = false) {
  if (!/(?:\shidden\b|\saria-hidden\s*=|\sstyle\s*=)/i.test(body)) return false;
  const openRe = cellOnly ? /<t[dh](?=[\s>])/giu : /<(?:table|t[dh]|tr|thead|tbody|tfoot|col|colgroup)(?=[\s>])/giu;
  const budget = createTagBudget(body);
  let m;
  while ((m = openRe.exec(body)) !== null) {
    const end = findOpenTagEnd(body, m.index, budget);
    if (end < 0) break;
    if (/(?:\shidden\b|\saria-hidden\s*=|\sstyle\s*=)/i.test(body.slice(m.index, end + 1))) return true;
    openRe.lastIndex = end + 1;
  }
  return false;
}

function hasPreShiki(html) {
  if (!/shiki/i.test(html)) return false;
  const openRe = /<pre(?=[\s>])/giu;
  const budget = createTagBudget(html);
  let m;
  while ((m = openRe.exec(html)) !== null) {
    const end = findOpenTagEnd(html, m.index, budget);
    if (end < 0) break;
    if (/\bshiki\b/i.test(html.slice(m.index, end + 1))) return true;
    openRe.lastIndex = end + 1;
  }
  return false;
}

// Site headers are chrome, but publishers also use <article><header> for
// the actual heading and date. Such a header may also include hundreds of
// tags and navigation links. Restore only its visible headings and times.
const nonProse = 'script|style|noscript|template|svg|canvas|iframe|object|embed|nav|footer|form';
const dropChromeOpen = new RegExp(String.raw`<(${nonProse}|header)(?=[\s>])`, 'giu');
const dropHeaderNoiseOpen = new RegExp(String.raw`<(${nonProse})(?=[\s>])`, 'giu');
const dropSpace = () => ' ';
// Treat quoted attributes and raw examples as single tokens.
const tags = /<(title|textarea|xmp|pre)(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>|<(\/?)([a-z][\w:-]*)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/giu;

function articleHeadingAndTime(header) {
  const input = visibleHtml(header);
  const pieces = [];
  let start, selected;
  for (const m of input.matchAll(tags)) {
    const name = m[3]?.toLowerCase();
    if (!selected && !m[2] && /^(?:h[1-6]|time)$/u.test(name)) {
      selected = name;
      start = m.index;
    } else if (selected && m[2] && name === selected) {
      pieces.push(input.slice(start, m.index + m[0].length));
      selected = undefined;
    }
  }
  return pieces.length ? '\n' + pieces.join('\n') + '\n' : ' ';
}

function removeChrome(body) {
  const article = body.search(/<article(?=[\s>])/iu);
  if (article < 0 || !/<header(?=[\s>])/iu.test(body.slice(article))) return replaceElements(body, dropChromeOpen, dropSpace);
  body = replaceElements(body, dropHeaderNoiseOpen, dropSpace);
  const chunks = [];
  let depth = 0, header = -1, cursor = 0;
  for (const m of body.matchAll(tags)) {
    const name = m[3]?.toLowerCase();
    if (name === 'header') {
      if (!m[2] && header < 0) header = m.index;
      else if (m[2] && header >= 0) {
        const end = m.index + m[0].length;
        chunks.push(body.slice(cursor, header), depth ? articleHeadingAndTime(body.slice(header, end)) : ' ');
        cursor = end;
        header = -1;
      }
    } else if (name === 'article' && header < 0) {
      depth = m[2] ? Math.max(0, depth - 1) : depth + 1;
    }
  }
  return chunks.length ? chunks.join('') + body.slice(cursor) : body;
}

// HTML allows cells, rows and section end tags to be omitted. Normalize the
// missing boundaries before strip-tags turns a compact table into a single
// string (e.g. 0Success1Unformatted2Error). Preserve explicitly closed rows.
function closeImplicitTableTags(html) {
  if (!/<table(?=[\s/>])/iu.test(html)) return html;
  const stack = [];
  const tags = /<(\/?)([a-z][\w:-]*)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/giu;
  const flush = (state, row = true) => {
    let insert = state.cell ? '</' + state.cell + '>' : '';
    state.cell = undefined;
    if (row && state.row) {
      insert += '</tr>';
      state.row = false;
    }
    return insert;
  };
  return html.replace(tags, (markup, slash, source) => {
    const tag = source.toLowerCase();
    if (!slash && tag === 'table') {
      stack.push({});
      return markup;
    }
    const state = stack.at(-1);
    if (!state) return markup;
    if (tag === 'table') {
      stack.pop();
      return flush(state) + markup;
    }
    if (/^(?:thead|tbody|tfoot)$/.test(tag)) return flush(state) + markup;
    if (tag === 'tr') {
      const before = flush(state, !slash);
      state.row = !slash;
      return before + markup;
    }
    if (tag !== 'td' && tag !== 'th') return markup;
    if (slash) {
      if (state.cell === tag) state.cell = undefined;
      return markup;
    }
    const before = flush(state, false);
    state.cell = tag;
    return before + markup;
  });
}

// Only resolve explicit scopes for a bounded, rectangular slot model.
// Unsupported spans or conflicting scopes leave the original row intact.
function scopedTableLabels(rows, groups) {
  const maxColumns = 64;
  const extent = (value) => value === undefined ? 1 :
    (/^[1-9][0-9]?$/u.test(value) && Number(value) <= maxColumns ? Number(value) : 0);
  const slots = rows.map(() => []);
  const headers = [];
  if (rows.length > 128) return;
  for (let y = 0; y < rows.length; y++) {
    let x = 0;
    for (const cell of rows[y].cells) {
      while (slots[y][x]) x++;
      const width = extent(cell.props.get('colspan'));
      const height = extent(cell.props.get('rowspan'));
      if (!width || !height || x + width > maxColumns || y + height > rows.length ||
          rows[y + height - 1].group !== rows[y].group) return;
      for (let j = y; j < y + height; j++) for (let i = x; i < x + width; i++) {
        if (slots[j][i]) return;
        slots[j][i] = true;
      }
      cell.slot = { x, y, width, height, group: rows[y].group };
      x += width;
      if (cell.header && cell.text) headers.push(cell);
    }
  }
  const width = slots[0]?.length;
  if (!width || slots.some(row => row.length !== width || row.includes(undefined))) return;
  // Refrain from scope inference when declared columns disagree with cells.
  if (groups.length && groups.at(-1).end !== width) return;
  const labels = new Map();
  for (const row of rows) for (const cell of row.cells) {
    if (cell.header || !cell.text || cell.props.has('headers')) continue;
    const { x, y, width: n, group } = cell.slot;
    if (n !== 1 || cell.slot.height !== 1) continue;
    const matches = new Map();
    for (const h of headers) {
      const scope = h.props.get('scope')?.toLowerCase();
      const a = h.slot;
      const under = a.y + a.height <= y;
      const fits = a.x <= x && x < a.x + a.width;
      const sameColGroup = scope === 'colgroup' && groups.some(g =>
        g.group && g.begin <= a.x && a.x + a.width <= g.end &&
        g.begin <= x && x < g.end && a.x <= x);
      const belongs = scope === 'row' ? a.y === y && a.height === 1 && a.x + a.width <= x :
        scope === 'rowgroup' ? group !== 0 && a.group === group && a.y <= y && a.x + a.width <= x :
        scope === 'col' ? under && fits :
        sameColGroup && under;
      if (!belongs) continue;
      const match = matches.get(scope) ?? [];
      match.push(h.text);
      matches.set(scope, match);
    }
    if ([...matches.values()].some(v => v.length !== 1)) continue;
    // An unscoped nonempty th may carry additional meaning we cannot infer.
    // Use scoped annotations only for a fully explicit header model.
    if (headers.some(h => !/^(?:row|rowgroup|col|colgroup)$/iu.test(h.props.get('scope') ?? ''))) continue;
    const parts = ['rowgroup','row','colgroup','col'].flatMap(scope => matches.get(scope) ?? []);
    if (parts.length >= 2) labels.set(cell, parts);
  }
  return labels;
}


// These image-only cells are actual values on Factorio's historical progress
// matrix. The publisher's three assets and cell classes agree, and the page
// itself explains the newly-finished mark: https://www.factorio.com/blog/post/fff-282
// Never infer a status from an arbitrary class, image URL or glyph.
const factorioProgressIcons = new Map([
  ['fff-277-finished-2.png', ['finished', 'finished']],
  ['fff-282-newly-finished.png', ['finished', 'newly finished']],
  ['fff-277-not-finished-2.png', ['not_finished', 'not finished']],
]);
const factorioAssetBase = 'https://cdn.factorio.com/assets/img/blog/';

function hiddenOrPresentational(props) {
  return props.has('hidden') ||
    props.get('aria-hidden')?.trim().toLowerCase() === 'true' ||
    /(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/iu.test(props.get('style') ?? '') ||
    /^(?:none|presentation)(?:\s|$)/iu.test(props.get('role')?.trim() ?? '');
}

// Only standalone images in cells of a data table supply values. Layout
// tables, images next to text, and graphics elsewhere remain unchanged.
function tableImageText(open, body, attributes, allowFactorioIcons) {
  const headingMarkup = /<th(?=[\s>])/iu.test(body);
  if ((!headingMarkup && !allowFactorioIcons) || !/<img(?=[\s/>])/iu.test(body) ||
      /<table(?=[\s>])/iu.test(body)) return body;
  const tableProps = attributes(open.slice(6, -1));
  if (hiddenOrPresentational(tableProps)) return body;
  const factorio = allowFactorioIcons &&
    tableProps.get('class')?.split(/\s+/u).includes('finished_gui_table');
  if (!factorio && !headingMarkup) return body;

  const images = [];
  let cell, image, headerStart, hasHeading = false;
  for (const tag of body.matchAll(tags)) {
    const [, , slash, rawName] = tag;
    const name = rawName?.toLowerCase();
    if (!hasHeading && name === 'th') {
      if (!slash) headerStart = tag.index + tag[0].length;
      else if (headerStart !== undefined) {
        hasHeading = Boolean(oneLine(decodeEntities(stripHtmlTags(body.slice(headerStart, tag.index)))));
        headerStart = undefined;
      }
    } else if (name === 'td' || name === 'tr') {
      headerStart = undefined;
    }

    if (!slash && name === 'td') {
      cell = tag;
      image = undefined;
    } else if (cell && !slash && name === 'img' && !image &&
      !body.slice(cell.index + cell[0].length, tag.index).trim()) {
      image = tag;
    } else {
      if (cell && image && slash && name === 'td' &&
          !body.slice(image.index + image[0].length, tag.index).trim())
        images.push([cell, image]);
      cell = image = undefined;
    }
  }
  if (!hasHeading && !factorio) return body;
  const chunks = [];
  let start = 0;
  for (const [cell, image] of images) {
    const props = attributes(image[0].slice(4, -1));
    const cellProps = attributes(cell[0].slice(3, -1));
    if (hiddenOrPresentational(props) || hiddenOrPresentational(cellProps)) continue;
    // An empty alt marks a decorative image and suppresses a tooltip. Keep
    // an explicit ARIA name when the author supplied one.
    const name = value => oneLine(visibleText(decodeEntities(value ?? '')));
    let label = name(props.get('aria-label')) || name(props.get('alt') ?? props.get('title'));
    if (!label && factorio && !props.has('alt')) {
      const src = props.get('src');
      const status = src?.startsWith(factorioAssetBase) &&
        factorioProgressIcons.get(src.slice(factorioAssetBase.length));
      const classes = cellProps.get('class')?.split(/\s+/u);
      if (status && classes?.includes(status[0]) &&
          !classes.includes(status[0] === 'finished' ? 'not_finished' : 'finished'))
        label = status[1];
    }
    if (!label) continue;
    // Keep the label as a text node through tag stripping. A literal pipe
    // inside a label must not become an additional Markdown table cell.
    const escaped = label.replace(/[&<>|]/gu, ch =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '|': '\\|' })[ch]);
    chunks.push(body.slice(start, image.index), escaped);
    start = image.index + image[0].length;
  }
  return chunks.length ? chunks.join('') + body.slice(start) : body;
}

const tableTagAttrs = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/gu;
function parseTableAttributes(raw) {
  const values = new Map();
  tableTagAttrs.lastIndex = 0;
  let m;
  while ((m = tableTagAttrs.exec(raw)) !== null) {
    const name = m[1].toLowerCase();
    if (!values.has(name)) values.set(name, m[2] ?? m[3] ?? m[4] ?? '');
  }
  return values;
}

// Annotate explicit table-local headers and supported scoped tables. Keep
// the original row and decline associations for ambiguous structures.
function annotateTableHeaders(html, allowScoped, pageUrl) {
  if (!/<table(?=[\s>])/iu.test(html)) return html;
  const allowFactorioIcons = /^https?:\/\/(?:www\.)?factorio\.com\/blog\/post\/fff-282\/?(?:[?#]|$)/u.test(pageUrl);
  const attributes = parseTableAttributes;
  const compact = raw => stripHtmlTags(raw.replace(/<\/(?:p|div)>\s*$/iu, '')
    .replace(/<\/(?:p|div)>|<br\s*\/?>/giu, '; ')).replace(/\s+/gu, ' ').trim();
  return html.replace(/(<table(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)(<\/table\s*>)/giu,
    (whole, open, body, close) => {
      const withImages = tableImageText(open, body, attributes, allowFactorioIcons);
      const rendered = withImages === body ? whole : open + withImages + close;
      body = withImages;
      const explicit = /\bheaders\s*=/iu.test(body);
      const scoped = allowScoped && /\bscope\s*=\s*["']?(?:colgroup|rowgroup)(?=[\s"'/>])/iu.test(body);
      if (body.length > 65000 || !explicit && !scoped ||
          /<(?:table|ol|ul)(?=[\s>])|\uE000/iu.test(body)) return rendered;
      const tableTags = /<\/?[a-z][\w:-]*(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/giu;
      let tm;
      while ((tm = tableTags.exec(body)) !== null) {
        if (/["'][^"']*<[\/a-z]/iu.test(tm[0])) return rendered;
      }
      const ids = new Map();
      const rows = [];
      let group = 0, nextGroup = 1;
      const rowTokens = /<(thead|tbody|tfoot)(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>|<\/(thead|tbody|tfoot)\s*>|<tr(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/tr\s*>/giu;
      for (const m of body.matchAll(rowTokens)) {
        if (m[1] || m[2]) {
          group = m[1] ? nextGroup++ : 0;
          continue;
        }
        const cells = [];
        for (const [, tag, attrs, inner] of m[3].matchAll(/<(th|td)(?=[\s>])((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/\1\s*>/giu)) {
          const props = attributes(attrs);
          const text = compact(inner);
          const header = tag.toLowerCase() === 'th';
          const id = decodeEntities(props.get('id') ?? '');
          if (id) ids.set(id, ids.has(id) || !header ? null : text);
          cells.push({ text, props, header });
        }
        rows.push({ start: m.index, end: m.index + m[0].length, cells, group });
      }
      const groups = [];
      let declared = 0, validColumns = true;
      if (scoped) {
        // Read simple declared column groups only. An unsupported nested col
        // declaration is not permission to guess a group from colspan.
        const prefix = body.slice(0, rows[0]?.start);
        const columns = /<colgroup(?=[\s>])((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/colgroup\s*>|<col(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/giu;
        for (const [, groupAttrs, inner, colAttrs] of prefix.matchAll(columns)) {
          const raw = attributes(groupAttrs ?? colAttrs).get('span') ?? '1';
          if (!/^[1-9][0-9]?$/u.test(raw) || declared + Number(raw) > 64 || inner?.trim()) {
            validColumns = false;
            break;
          }
          groups.push({ group: groupAttrs !== undefined, begin: declared, end: declared + Number(raw) });
          declared += Number(raw);
        }
        if ((prefix.match(/<colgroup(?=[\s>])/giu)?.length ?? 0) !== groups.filter(g => g.group).length)
          validColumns = false;
        const hasColScopes = rows.some(r => r.cells.some(c => c.props.get('scope')?.toLowerCase() === 'colgroup'));
        if (hasColScopes && !groups.some(g => g.group)) validColumns = false;
      }
      const scopeLabels = scoped && validColumns ? scopedTableLabels(rows, groups) : undefined;
      let cursor = 0;
      let out = '';
      let added = 0;
      for (const { end, cells } of rows) {
        const annotations = [];
        for (const cell of cells) {
          const { text, props, header } = cell;
          if (header || !text || text.length > 160) continue;
          let labels;
          if (props.has('headers')) {
            const keys = decodeEntities(props.get('headers')).split(/[\t\n\f\r ]+/u).filter(Boolean);
            if (!keys.length || keys.length > 8 || new Set(keys).size !== keys.length) continue;
            labels = keys.map(k => ids.get(k));
          } else {
            labels = scopeLabels?.get(cell);
          }
          if (!labels || labels.some(label => !label || label.length > 100)) continue;
          const line = labels.join(' / ') + ': ' + text;
          if (added + line.length > 6000) break;
          annotations.push(line);
          added += line.length;
        }
        if (annotations.length) {
          out += body.slice(cursor, end) + '\n' + annotations.join('\n') + '\n';
          cursor = end;
        }
      }
      return cursor ? open + out + body.slice(cursor) + close : rendered;
    });
}

const linkSkipRawTags = new Set(['script', 'style', 'textarea', 'title', 'template']);

/** Yield hyperlink targets in document order, including navigation links. */
export function* htmlLinkTargets(html, base) {
  const tokenRe = /<!--|<([a-z][\w:-]*)(?=[\s/>])/giu;
  const budget = createTagBudget(html);
  const closeCache = new Map();
  const missingClose = new Set();
  let missingCommentEnd = false;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    if (m[0] === '<!--') {
      if (!missingCommentEnd) {
        const end = html.indexOf('-->', m.index + 4);
        if (end >= 0) tokenRe.lastIndex = end + 3;
        else missingCommentEnd = true;
      }
      continue;
    }
    const end = findOpenTagEnd(html, m.index, budget);
    if (end < 0) break;
    const tag = m[1].toLowerCase();
    if (linkSkipRawTags.has(tag)) {
      if (!missingClose.has(tag)) {
        let closeRe = closeCache.get(tag);
        if (!closeRe) {
          closeRe = new RegExp(`</${tag}\\s*>`, 'giu');
          closeCache.set(tag, closeRe);
        }
        closeRe.lastIndex = end + 1;
        const cm = closeRe.exec(html);
        if (cm) {
          tokenRe.lastIndex = cm.index + cm[0].length;
          continue;
        }
        missingClose.add(tag);
      }
      tokenRe.lastIndex = end + 1;
      continue;
    }
    if (tag === 'a') {
      const attrPos = startTagAttrPos(html, m.index);
      if (attrPos > 0 && attrPos < end) {
        const href = firstHrefAttr(html.slice(attrPos, end));
        if (href) {
          const decoded = decodeEntities(href);
          if (!base) yield decoded;
          else if (URL.canParse(decoded, base)) yield new URL(decoded, base).href;
        }
      }
    }
    tokenRe.lastIndex = end + 1;
  }
}

const elementMarkup = /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noscript)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)|<(\/?)([a-z][\w:-]*)(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/giu;
const attributeTokens = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;

export function normalizeCrawlLabel(text) {
  return oneLine(text).normalize('NFC').toLowerCase();
}

// The shared renderer already handles quoted inline styles. A valid bare
// style attribute must not supply ranking evidence merely for lacking quotes.
function hasBareHiddenCrawlStyle(name, attributes) {
  if (/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/u.test(name) ||
      !/(?:^|\s)style\s*=/iu.test(attributes)) return false;
  for (const [, key, , , bare] of attributes.matchAll(attributeTokens)) {
    if (key.toLowerCase() !== 'style') continue;
    return bare !== undefined &&
      /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!\s*important\s*)?(?:;|$)/iu.test(decodeEntities(bare));
  }
  return false;
}

// Labels are evidence for already admitted crawl URLs only. Keep the normal
// hyperlink iterator (including navigation links and its order) independent.
export function crawlLinkLabelEvidence(html, base, targets, literal) {
  const evidence = new Map();
  const visible = visibleHtml(html);
  let cursor = 0, anchor, inert, inertDepth = 0;
  function append(start, end) {
    if (!anchor?.href || anchor.label === undefined) return;
    // Longer tokens are not a complete match for the tool's bounded query.
    if (anchor.label.length + end - start > 4000) anchor.label = undefined;
    else anchor.label += decodeEntities(visible.slice(start, end));
  }
  function record(complete) {
    if (!anchor?.href) return;
    const exact = complete && anchor.label !== undefined && normalizeCrawlLabel(visibleText(anchor.label)) === literal;
    evidence.set(anchor.href, exact && evidence.get(anchor.href) !== false);
  }
  for (const tag of visible.matchAll(elementMarkup)) {
    if (!inert) append(cursor, tag.index);
    cursor = tag.index + tag[0].length;
    const name = tag[3]?.toLowerCase(), closing = tag[2] === '/';
    if (inert) {
      if (name === inert) {
        inertDepth += closing ? -1 : 1;
        if (!inertDepth) inert = undefined;
      }
      continue;
    }
    if (name && !closing && (/^(?:template|pre|svg|math)$/u.test(name) ||
        hasBareHiddenCrawlStyle(name, tag[4]))) {
      inert = name;
      inertDepth = 1;
      if (anchor?.label !== undefined) anchor.label += ' ';
    } else if (name === 'a') {
      if (closing) {
        record(true);
        anchor = undefined;
        continue;
      }
      // A later opening tag cannot prove that the earlier anchor was complete.
      const nested = Boolean(anchor);
      if (nested) record(false);
      const href = htmlLinkTargets(tag[0], base).next().value;
      const url = href && new URL(href);
      if (url) url.hash = '';
      anchor = { href: url && targets.has(url.href) ? url.href : undefined, label: nested ? undefined : '' };
    } else if (anchor?.label !== undefined && name && /^(?:br|div|p|li|dd|dt|h[1-6]|section|article)$/u.test(name)) {
      anchor.label += ' ';
    }
  }
  record(false);
  return evidence;
}

function* elementAttributes(html, name) {
  let templates = 0;
  for (const [, , slash, tag, raw] of html.matchAll(elementMarkup)) {
    const tagName = tag?.toLowerCase();
    if (tagName === 'template') templates = slash ? Math.max(0, templates - 1) : templates + 1;
    if (slash || templates || tagName !== name) continue;
    const props = new Map();
    for (const [, key, double, single, bare] of raw.matchAll(attributeTokens)) {
      const attr = key.toLowerCase();
      if (!props.has(attr)) props.set(attr, decodeEntities(double ?? single ?? bare ?? ''));
    }
    yield props;
  }
}

export function documentBase(html, pageUrl) {
  if (!/<base[\s/>]/i.test(html)) return pageUrl;
  for (const attrs of elementAttributes(html, 'base')) {
    if (!attrs.has('href')) continue;
    const href = attrs.get('href');
    if (!URL.canParse(href, pageUrl)) return pageUrl;
    const base = new URL(href, pageUrl);
    return ['http:', 'https:'].includes(base.protocol) ? base.href : pageUrl;
  }
  return pageUrl;
}

export function* htmlFeedTargets(html) {
  for (const props of elementAttributes(html, 'link')) {
    const type = props.get('type')?.split(';', 1)[0].trim().toLowerCase();
    if (type !== 'application/rss+xml' && type !== 'application/atom+xml') continue;
    const href = props.get('href');
    if (href && props.get('rel')?.toLowerCase().split(/\s+/u).includes('alternate')) yield href;
  }
}

// A recognized first role is authoritative here. Do not guess whether an
// unrecognized role will fall back to a later token.
function leadingRole(raw) {
  for (const [, key, double, single, bare] of raw.matchAll(attributeTokens))
    if (key.toLowerCase() === 'role')
      return /^[\t\n\f\r ]*([^\t\n\f\r ]+)/u.exec(decodeEntities(double ?? single ?? bare ?? ''))?.[1];
}

// Prove body callouts before chrome filtering. The older regex filter can
// remove just the first close of a nested template or navigation element.
const noteAttribute = 'data-nue-prose-note';
const noteStamp = ' ' + noteAttribute + '=""';
const noteSlot = /<data-nue-prose-note (\d+)>/gu;
const noteParents = /^(?:html|body|main|article|section|div)$/u;
const flowRoles = /^(?:|main|article|region|document)$/u;
const noteChildren = /^(?:p|div|span|a|code|b|i|strong|em|s|sub|sup|kbd|samp|small|mark|br|ul|ol|li|svg|path|g)$/u;
const noteLabels = /^(?:note|caution|warning|important|tip|danger)$/iu;
const nonNoteLabel = /^(?:contents|related|recommended|author|share|comments|cookies?|privacy|promo|sponsor)$|\b(?:table of contents|toc|on this page|in this (?:article|page|guide)|navigation|nav|breadcrumb|sidebar|menu|(?:related|recommended) (?:articles?|posts?|links?|guides?|pages?|content|reading|topics?|resources?)|further reading|see also|next steps?|what'?s next|read (?:more|next)|keep reading|more from|newsletter|subscribe|stay updated|advertisement|advert|sponsored|promoted|partner(?:ship| content)?|about the author|author bio|written by|leave a (?:comment|reply)|share this|feedback|was this helpful|edit this page|cookies? (?:notice|policy|banner|settings|consent)|privacy (?:notice|policy|settings)|copyright|disclaimer)\b|目录|目次|相关(?:文章|阅读|链接|推荐|资源)|推荐阅读|页面导航|广告|赞助|订阅|作者简介/iu;
const chromeLabel = /(?:^|[-_])(?:sidebar|toc|nav|navigation|menu|sr-only|screen-reader-only|visually-hidden|hidden)(?=$|[-_])/iu;
const hiddenMarkup = /\s(?:hidden(?=[\s=>/])|aria-hidden\s*=\s*["']?true\b)/iu;

function obstructedNoteFlow(attrs) {
  return ['hidden','inert','popover'].some(key => Object.hasOwn(attrs, key)) ||
    attrs['aria-hidden']?.trim().toLowerCase() === 'true' ||
    ((attrs.class ?? '') + ' ' + (attrs.id ?? '')).split(/\s+/u)
      .some(token => /^[a-z0-9_-]+$/iu.test(token) && chromeLabel.test(token));
}

// The existing text renderer is not a browser renderer. Admit only simple
// tag tokens; a quoted raw angle bracket can outlive its tag in the text.
const plainNoteTag = markup => markup.startsWith('<') && markup.endsWith('>') &&
  !/[<>]/u.test(markup.slice(1,-1));
function plainNoteMarkup(html) {
  let cursor = 0;
  for (const token of html.matchAll(elementMarkup)) {
    if (html.indexOf('<', cursor) !== token.index || !token[3] || !plainNoteTag(token[0])) return false;
    cursor = token.index + token[0].length;
  }
  return html.indexOf('<', cursor) === -1;
}

// On the note itself allow only a custom-property reference assignment,
// never an ordinary CSS declaration that can change visibility or layout.
function simpleNoteTheme(style) {
  return style === undefined || style.split(';').every(part => !part.trim() ||
    /^\s*--[a-z0-9_-]+\s*:\s*var\(\s*--[a-z0-9_-]+\s*\)\s*$/iu.test(part));
}

// Custom-titled body notes must declare a clean, bounded non-chrome aria-label
// that is later corroborated by the note's own first visible paragraph.
function customNoteLabel(raw) {
  if (typeof raw !== 'string' || /[\r\n\u2028\u2029]/u.test(raw) || visibleText(raw) !== raw) return;
  const label = raw.replace(/[\t \u00a0]+/gu, ' ').trim();
  if (label.length < 2 || label.length > 80 || nonNoteLabel.test(label) ||
      hasSectionBoundaryText(label) || /^(?:\x60{3,}|~{3,})/u.test(label)) return;
  return label;
}

// A document lead may be marked up as a complementary box. Only translate
// a visible, authored overview directly after the page title into our existing
// prose-note proof. The note never participates in region selection.
function prepareLeadOverview(html, original) {
  if (!/<h2>\s*(?:overview|introduction|summary)\s*<\/h2>/iu.test(html) ||
      !/<\/header>\s*<aside(?=[\s>])/iu.test(html) || original.toLowerCase().includes(noteAttribute)) return html;
  const opens = /<main(?=[\s>])/giu;
  const at = opens.exec(html)?.index;
  if (at === undefined || opens.test(html)) return html;
  const close = html.indexOf('</main>', at);
  if (close < 0) return html;
  const mainHtml = html.slice(at, close + 7);
  const main = parseDocument(mainHtml, { withStartIndices: true, withEndIndices: true }).children[0];
  if (main?.name !== 'main') return html;
  const substantial = n => n.children.filter(c => !(c.type === 'text' && !c.data.trim()) && c.type !== 'comment');
  const blocked = n => obstructedDisclosure(n.attribs) ||
    !flowRoles.test((n.attribs.role ?? '').trim().toLowerCase().split(/\s/u, 1)[0]) ||
    [n.attribs.id, n.attribs.class].some(v => v && (nonNoteLabel.test(v.replace(/[-_]/gu,' ').trim()) ||
      v.split(/[\s_-]+/u).some(token => nonNoteLabel.test(token))));
  const [title, box, ...rest] = substantial(main);
  if (title?.name !== 'header' || substantial(title)[0]?.name !== 'h1' || box?.name !== 'aside' ||
      !rest.some(n => n.name === 'h2') || [title, substantial(title)[0], box].some(blocked) ||
      Object.keys(box.attribs).some(key => key !== 'class' && key !== 'id')) return html;
  const [heading, prose] = substantial(box);
  if (substantial(box).length !== 2 || heading?.name !== 'header' || prose?.name !== 'div' ||
      blocked(heading) || DomUtils.existsOne(blocked, [prose]) || Object.keys(heading.attribs).some(k => k !== 'class')) return html;
  const [h] = substantial(heading);
  if (substantial(heading).length !== 1 || h?.name !== 'h2' || Object.keys(h.attribs).length ||
      h.children.length !== 1 || h.children[0].type !== 'text') return html;
  const label = h.children[0].data.trim();
  if (!/^(?:overview|introduction|summary)$/iu.test(label) ||
      !/^<\/aside>$/iu.test(mainHtml.slice(box.endIndex-7, box.endIndex+1))) return html;
  // A summary of this document starts with its own subject, independently
  // corroborated by the author's page title. Do not promote a generic CTA.
  const h1 = substantial(title)[0], first = substantial(prose)[0];
  if (h1.children.length !== 1 || h1.children[0].type !== 'text' || first?.name !== 'p' ||
      first.children[0]?.type !== 'text') return html;
  const subject = h1.children[0].data.trim().toLowerCase();
  if (!subject || !first.children[0].data.trim().toLowerCase().startsWith(subject + ' ')) return html;
  const shell = '<main><aside role="note" aria-label="' + label + '"><p>' +
    label + '</p>' + mainHtml.slice(prose.startIndex,prose.endIndex+1) + '</aside></main>';
  const stamped = stampRoleNotes(shell);
  if (stamped === shell) return html;
  // Confirm the lexical main really exists in visible document flow. Do not
  // materialize the site's menus, or parse the remainder just to find a parent.
  let excluded = 0, valid = false;
  const parser = new Parser({
    onopentag(name, attrs, implied) {
      if (excluded || implied || !noteParents.test(name) || obstructedDisclosure(attrs) ||
          !flowRoles.test((attrs.role ?? '').trim().toLowerCase().split(/\s/u,1)[0])) excluded++;
      if (parser.startIndex === at && name === 'main') valid = !excluded;
    },
    onclosetag() { if (excluded) excluded--; },
  });
  const end = findOpenTagEnd(html, at, createTagBudget(html));
  if (end < 0) return html;
  parser.end(html.slice(0, end + 1));
  return valid ? html.slice(0,at+box.startIndex) + stamped.slice(6,-7) +
    html.slice(at+box.endIndex+1) : html;
}

function stampDocumentNotes(html) {
  if (!/<aside(?=[\s>])/i.test(html)) return html;
  return prepareLeadOverview(stampRoleNotes(html), html);
}

function stampRoleNotes(html) {
  const openings = /<aside(?=[\s>])((?:[^>"']|"[^"]*"|'[^']*')*)>/giu;
  let possible = false;
  for (const [, raw] of html.matchAll(openings)) {
    if (leadingRole(raw)?.toLowerCase() !== 'note') continue;
    possible = true;
    break;
  }
  if (!possible || html.toLowerCase().includes(noteAttribute)) return html;
  const ancestors = [], positions = [];
  let excludedAt = 0, note;
  const parser = new Parser({
    onopentag(name, attrs, implied) {
      const parent = ancestors.at(-1);
      ancestors.push(name);
      const depth = ancestors.length;
      if (excludedAt && !note) return;
      const role = (attrs.role ?? '').trim().toLowerCase().split(/\s/u, 1)[0];
      const styled = Object.hasOwn(attrs, 'style');
      const blocked = obstructedNoteFlow(attrs);
      if (note) {
        // Keep normal prose and the publisher's decorative icons. Unexpected
        // subtrees (templates, headings, nested asides, etc.) are not proof.
        if (blocked) {
          const markup = html.slice(parser.startIndex, parser.endIndex + 1);
          if (!(Object.hasOwn(attrs, 'hidden') || attrs['aria-hidden']?.trim().toLowerCase() === 'true') ||
              !hiddenMarkup.test(markup) || /\/\s*>$/u.test(markup)) note.ambiguous = true;
        }
        if (styled || !noteChildren.test(name) || !flowRoles.test(role) ||
            name === 'svg' && ancestors.indexOf('svg') !== depth - 1 ||
            name === 'a' && !attrs.href) note.ambiguous = true;
        if (note.customLabel) {
          if (!note.blockedDepth && (blocked || name === 'svg')) note.blockedDepth = depth;
          if (!note.blockedDepth) {
            if (name === 'a' && !note.linkDepth) note.linkDepth = depth;
            if (note.titleState === 'before') {
              if (name === 'p' && !implied) {
                note.titleState = 'in';
                note.titleDepth = depth;
              } else if (name === 'a') {
                note.ambiguous = true;
              }
            } else if (note.titleState === 'in') {
              if (name === 'a' || name === 'p' || name === 'br' || name === 'ul' || name === 'ol')
                note.ambiguous = true;
            } else if (name === 'p' && !implied) {
              note.paragraph = true;
            }
          }
        } else if (name === 'p' && !blocked && !implied) note.paragraph = true;
      } else if (name === 'aside' && !implied && !excludedAt && !blocked &&
          (parent === 'article' || parent === 'main') && role === 'note' &&
          simpleNoteTheme(attrs.style)) {
        const rawLabel = attrs['aria-label'];
        const knownLabel = noteLabels.test(rawLabel?.trim() ?? '');
        const customLabel = knownLabel ? undefined : customNoteLabel(rawLabel);
        if (knownLabel || customLabel) {
          const markup = html.slice(parser.startIndex, parser.endIndex + 1);
          if (plainNoteTag(markup) && !/\/\s*>$/u.test(markup)) {
            note = customLabel
              ? {
                  depth, end: parser.endIndex, customLabel: customLabel.toLowerCase(),
                  blockedDepth: 0, titleDepth: 0, titleState: 'before', titleText: '',
                  linkDepth: 0, bodyOutsideChars: 0, bodyLinkChars: 0,
                }
              : { depth, end: parser.endIndex };
          }
        }
      }
      if (!excludedAt && (implied || styled || !noteParents.test(name) || !flowRoles.test(role) || blocked ||
          !plainNoteTag(html.slice(parser.startIndex, parser.endIndex + 1)))) excludedAt = depth;
    },
    ontext(data) {
      if (!note?.customLabel || note.ambiguous || note.blockedDepth) return;
      if (note.titleState === 'before') {
        if (visibleText(data).trim()) note.ambiguous = true;
      } else if (note.titleState === 'in') {
        note.titleText += data;
      } else if (note.titleState === 'matched') {
        const chars = visibleText(data).replace(/[\s\u00a0]+/gu, '').length;
        if (note.linkDepth) note.bodyLinkChars += chars;
        else note.bodyOutsideChars += chars;
      }
    },
    onclosetag(name, implied) {
      const depth = ancestors.length;
      if (note?.customLabel) {
        if (note.blockedDepth === depth) note.blockedDepth = 0;
        if (note.linkDepth === depth) note.linkDepth = 0;
        if (note.titleDepth === depth) {
          const title = visibleText(note.titleText).replace(/[\s\u00a0]+/gu, ' ').trim();
          if (!implied && title.toLowerCase() === note.customLabel) note.titleState = 'matched';
          else note.ambiguous = true;
          note.titleDepth = 0;
        }
      }
      if (note?.depth === depth) {
        const validCustom = !note.customLabel ||
          (note.titleState === 'matched' && note.bodyOutsideChars >= 20 && note.bodyOutsideChars >= note.bodyLinkChars);
        if (name === 'aside' && !implied && note.paragraph && !note.ambiguous && validCustom &&
            plainNoteMarkup(html.slice(note.end + 1, parser.startIndex)) &&
            /^<\/aside\s*>$/iu.test(html.slice(parser.startIndex, parser.endIndex + 1)))
          positions.push(note.end);
        note = undefined;
      }
      if (excludedAt === depth) excludedAt = 0;
      ancestors.pop();
    },
  });
  parser.end(html);
  const chunks = [];
  let cursor = 0;
  for (const at of positions) {
    chunks.push(html.slice(cursor, at), noteStamp);
    cursor = at;
  }
  return chunks.length ? chunks.join('') + html.slice(cursor) : html;
}

const panelChromeClass = /(?:^|[-_])(?:sidebar|toc|nav|navigation|menu|banner|sr-only|screen-reader-only|visually-hidden|d-none|display-none)(?=$|[-_])|^(?:(?:is|u|usa)[-_])?hidden$/iu;
const buttonChildren = /^(?:span|strong|em|b|i|code|small|sub|sup|mark|kbd|samp|br)$/u;
const panelChildren = /^(?:p|div|span|a|code|pre|b|i|strong|em|s|u|sub|sup|kbd|samp|small|mark|abbr|cite|q|time|br|hr|ul|ol|li|dl|dt|dd|blockquote|table|thead|tbody|tfoot|tr|th|td|caption)$/u;
const voidHtmlElements = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function validExactId(value) {
  return typeof value === 'string' && value.length > 0 && !/\s/u.test(value) ? value : '';
}

function obstructedDisclosure(attrs, allowHidden = false) {
  return (!allowHidden && Object.hasOwn(attrs, 'hidden')) ||
    Object.hasOwn(attrs, 'inert') ||
    Object.hasOwn(attrs, 'popover') ||
    Object.hasOwn(attrs, 'style') ||
    attrs['aria-modal']?.trim().toLowerCase() === 'true' ||
    (Object.hasOwn(attrs, 'aria-hidden') && attrs['aria-hidden'].trim().toLowerCase() !== 'false') ||
    Boolean(attrs['aria-label'] && nonNoteLabel.test(visibleText(attrs['aria-label']))) ||
    ((attrs.class ?? '') + ' ' + (attrs.id ?? '')).split(/\s+/u)
      .some(token => /^[a-z0-9_-]+$/iu.test(token) && panelChromeClass.test(token));
}

function stripHiddenAttr(openTag) {
  const match = /^<(div|section)(?=[\s>])([\s\S]*)>$/iu.exec(openTag);
  if (!match || /\/\s*$/u.test(match[2])) return;
  const attrs = match[2];
  let hit;
  for (const token of attrs.matchAll(attributeTokens)) {
    if (token[1].toLowerCase() !== 'hidden') continue;
    if (hit) return;
    const val = token[2] ?? token[3] ?? token[4];
    if (val !== undefined && !/^(?:|hidden|until-found)$/iu.test(decodeEntities(val).trim())) return;
    hit = token;
  }
  if (!hit) return;
  const start = hit.index;
  const end = start + hit[0].length;
  if (start === 0 || !/[\t\n\f\r ]/u.test(attrs[start - 1]) || (end < attrs.length && !/[\t\n\f\r ]/u.test(attrs[end]))) return;
  return `<${match[1]}${attrs.slice(0, start - 1)}${attrs.slice(end)}>`;
}

// Recover collapsed W3C WAI-ARIA body accordion panels only via positive proof:
// plain ancestor flow in <main|article>, a sole disclosure <button> inside
// <h1..h6>, and an immediately adjacent <div|section id="ID" hidden> whose
// entire subtree is plain visible prose (no inner hidden/style/popover nodes).
function revealDisclosurePanels(html) {
  if (!/aria-expanded\s*=\s*["']?false\b/i.test(html) || !/aria-controls\s*=/i.test(html) ||
      !/<(?:main|article)(?=[\s>])/i.test(html) || !/\shidden(?=[\s=>/])/i.test(html) ||
      !/<h[1-6](?=[\s>])[^<>]*>[\s\S]{0,120}<button(?=[\s>])/i.test(html))
    return html;
  const ancestors = [];
  const idCount = new Map();
  const controlCount = new Map();
  const candidates = [];
  let excludedAt = 0, mainDepth = 0, articleDepth = 0, mainCount = 0;
  let heading, pending, panel;

  const parser = new Parser({
    onopentag(name, attrs, implied) {
      ancestors.push(name);
      const depth = ancestors.length;
      const rawId = attrs.id;
      if (rawId) {
        idCount.set(rawId, (idCount.get(rawId) ?? 0) + 1);
        const trimmed = rawId.trim();
        if (trimmed && trimmed !== rawId) idCount.set(trimmed, (idCount.get(trimmed) ?? 0) + 1);
      }
      if (attrs['aria-controls']) {
        for (const tok of attrs['aria-controls'].trim().split(/\s+/u))
          if (tok) controlCount.set(tok, (controlCount.get(tok) ?? 0) + 1);
      }
      if (name === 'main' && !implied) mainCount++;

      const role = (attrs.role ?? '').trim().toLowerCase().split(/\s/u, 1)[0];
      const openMarkup = html.slice(parser.startIndex, parser.endIndex + 1);

      if (panel) {
        const subHeading = /^h[2-6]$/u.test(name) && Number(name[1]) > panel.headingLevel && (role === '' || role === 'heading');
        if (implied || (!panelChildren.test(name) && !subHeading) || (!subHeading && role !== '') ||
            obstructedDisclosure(attrs) || !plainNoteTag(openMarkup) ||
            (!voidHtmlElements.has(name) && /\/\s*>$/u.test(openMarkup))) {
          panel.invalid = true;
        } else {
          if (name === 'a' && !panel.linkDepth) panel.linkDepth = depth;
          if (name === 'p') panel.hasParagraph = true;
        }
        return;
      }

      if (pending) {
        const expected = pending;
        if (depth === expected.parentDepth + 1) {
          pending = undefined;
          const hasLabelledBy = Object.hasOwn(attrs, 'aria-labelledby');
          const labelIds = hasLabelledBy ? attrs['aria-labelledby'].trim().split(/\s+/u) : [];
          const labelOk = !hasLabelledBy || (labelIds.length > 0 && labelIds.every(tok =>
            tok && (tok === expected.buttonId || tok === expected.headingId)));
          const replacement = !excludedAt && !implied && (name === 'div' || name === 'section') &&
            rawId === expected.targetId && (role === '' || role === 'region') &&
            Object.hasOwn(attrs, 'hidden') && !obstructedDisclosure(attrs, true) &&
            labelOk && plainNoteTag(openMarkup) ? stripHiddenAttr(openMarkup) : undefined;
          if (replacement) {
            panel = {
              depth, headingLevel: expected.headingLevel, openStart: parser.startIndex, openEnd: parser.endIndex + 1,
              replacement, targetId: expected.targetId, labelIds, inArticle: expected.inArticle,
              invalid: false, hasParagraph: false, outsideChars: 0, linkChars: 0, linkDepth: 0,
            };
            return;
          }
        } else if (depth <= expected.parentDepth) {
          pending = undefined;
        }
      }

      if (heading) {
        if (depth === heading.depth + 1) {
          const type = (attrs.type ?? 'button').trim().toLowerCase();
          const haspopup = (attrs['aria-haspopup'] ?? '').trim().toLowerCase();
          const rawCtrl = (attrs['aria-controls'] ?? '').trim();
          if (heading.button || name !== 'button' || implied || type !== 'button' ||
              (role !== '' && role !== 'button') ||
              (attrs['aria-expanded'] ?? '').trim().toLowerCase() !== 'false' ||
              (haspopup !== '' && haspopup !== 'false') ||
              Object.hasOwn(attrs, 'disabled') || obstructedDisclosure(attrs) ||
              !plainNoteTag(openMarkup) || /\/\s*>$/u.test(openMarkup) ||
              !rawCtrl || /\s/u.test(rawCtrl)) {
            heading.invalid = true;
          } else {
            heading.button = { depth, targetId: rawCtrl, id: validExactId(rawId), text: '' };
            heading.inButton = true;
          }
        } else if (!heading.inButton || implied || !buttonChildren.test(name) || role !== '' ||
            obstructedDisclosure(attrs) || !plainNoteTag(openMarkup) ||
            (!voidHtmlElements.has(name) && /\/\s*>$/u.test(openMarkup))) {
          heading.invalid = true;
        }
        return;
      }

      if (!excludedAt && (mainDepth || articleDepth) && /^h[1-6]$/u.test(name) && !implied &&
          (role === '' || role === 'heading') && !obstructedDisclosure(attrs) &&
          plainNoteTag(openMarkup) && !/\/\s*>$/u.test(openMarkup)) {
        heading = {
          depth, parentDepth: depth - 1, level: Number(name[1]),
          id: validExactId(rawId), button: undefined, inButton: false, invalid: false,
        };
        return;
      }

      if (!excludedAt && (implied || !noteParents.test(name) || !flowRoles.test(role) ||
          obstructedDisclosure(attrs) || !plainNoteTag(openMarkup) || /\/\s*>$/u.test(openMarkup))) {
        excludedAt = depth;
      }
      if (!excludedAt) {
        if (name === 'main' && !mainDepth) mainDepth = depth;
        else if (name === 'article' && !articleDepth) articleDepth = depth;
      }
    },
    ontext(data) {
      if (panel) {
        const chars = visibleText(data).replace(/[\s\u00a0]+/gu, '').length;
        if (panel.linkDepth) panel.linkChars += chars;
        else panel.outsideChars += chars;
      } else if (heading) {
        if (heading.inButton) heading.button.text += data;
        else if (visibleText(data).trim()) heading.invalid = true;
      } else if (pending && ancestors.length === pending.parentDepth && visibleText(data).trim()) {
        pending = undefined;
      }
    },
    onclosetag(name, implied) {
      const depth = ancestors.length;
      if (panel) {
        if (implied && !voidHtmlElements.has(name)) panel.invalid = true;
        if (panel.linkDepth === depth) panel.linkDepth = 0;
        if (panel.depth === depth) {
          if (!panel.invalid && !implied && panel.hasParagraph &&
              panel.outsideChars >= 20 && panel.outsideChars >= panel.linkChars &&
              /^<\/(?:div|section)\s*>$/iu.test(html.slice(parser.startIndex, parser.endIndex + 1)) &&
              plainNoteMarkup(html.slice(panel.openEnd, parser.startIndex))) {
            candidates.push(panel);
          }
          panel = undefined;
        }
      } else if (heading) {
        if (implied && !voidHtmlElements.has(name)) heading.invalid = true;
        if (heading.inButton && depth === heading.button.depth) heading.inButton = false;
        if (heading.depth === depth) {
          if (!heading.invalid && !implied && heading.button && !heading.inButton) {
            const label = visibleText(heading.button.text).replace(/[\s\u00a0]+/gu, ' ').trim();
            if (label.length >= 2 && label.length <= 160 && !nonNoteLabel.test(label)) {
              pending = {
                parentDepth: heading.parentDepth,
                headingLevel: heading.level,
                targetId: heading.button.targetId,
                headingId: heading.id,
                buttonId: heading.button.id,
                inArticle: articleDepth > 0,
              };
            }
          }
          heading = undefined;
        }
      }
      if (pending && depth <= pending.parentDepth) pending = undefined;
      if (articleDepth === depth) articleDepth = 0;
      if (mainDepth === depth) mainDepth = 0;
      if (excludedAt === depth) excludedAt = 0;
      ancestors.pop();
    },
  });
  parser.end(html);

  const approved = candidates.filter(c =>
    idCount.get(c.targetId) === 1 &&
    controlCount.get(c.targetId) === 1 &&
    c.labelIds.every(tok => idCount.get(tok) === 1) &&
    (c.inArticle || mainCount === 1));
  if (!approved.length) return html;
  const out = [];
  let cursor = 0;
  for (const c of approved) {
    out.push(html.slice(cursor, c.openStart), c.replacement);
    cursor = c.openEnd;
  }
  out.push(html.slice(cursor));
  return out.join('');
}

// Local crawl previews omit declared navigation divs like native <nav>. Use
// balanced div boundaries; an incomplete wrapper or one that encloses a
// primary landmark is not a reliable way to identify page chrome.
function withoutNavigationLandmarks(body) {
  if (!/\brole\s*=/iu.test(body)) return body;
  const output = [];
  let cursor = 0, start = 0, depth = 0, keep = false, inert, inertDepth = 0;
  for (const m of body.matchAll(elementMarkup)) {
    const closing = m[2] === '/', name = m[3]?.toLowerCase();
    if (inert) {
      if (name === inert) {
        inertDepth += closing ? -1 : 1;
        if (inertDepth === 0) inert = undefined;
      }
      continue;
    }
    if (!closing && (name === 'pre' || name === 'template')) {
      inert = name;
      inertDepth = 1;
      continue;
    }
    if (depth && !keep && !closing && name) {
      const landmark = name === 'main' || name === 'article' ? name : leadingRole(m[4]);
      keep = landmark === 'main' || landmark === 'article';
    }
    if (name !== 'div') continue;
    if (depth) {
      depth += closing ? -1 : 1;
      if (depth === 0 && !keep) {
        output.push(body.slice(cursor, start), ' ');
        cursor = m.index + m[0].length;
      }
    } else if (!closing && leadingRole(m[4]) === 'navigation') {
      start = m.index;
      depth = 1;
      keep = false;
    }
  }
  return output.length ? output.join('') + body.slice(cursor) : body;
}

// Look for a visible source text run outside heading and link/control labels.
// Looking at the source avoids counting generated Markdown and permalinks.
// Unbalanced control tags are not enough evidence to recognize a shell.
function hasPreviewBodyText(body, baseUrl) {
  const visibleRun = part => visibleText(decodeEntities(part)).trim();
  const isLink = markup => markup && /^https?:\/\//u.test(htmlLinkTargets(markup, baseUrl).next().value ?? '');
  const shell = [];
  let cursor = 0, openAnchor, previousAnchor;
  for (const tag of body.matchAll(elementMarkup)) {
    const closing = tag[2] === '/', name = tag[3]?.toLowerCase();
    if (!shell.length) {
      const text = visibleRun(body.slice(cursor, tag.index));
      // A breadcrumb chevron is decorative only between adjacent real links.
      // Other symbols and any prose still count as authored text.
      if (text && !(text === '›' && name === 'a' && !closing &&
          isLink(previousAnchor) && isLink(tag[0]))) return true;
    }
    cursor = tag.index + tag[0].length;
    previousAnchor = undefined;
    if (!name || !/^(?:h[1-6]|a|button|template)$/u.test(name)) continue;
    if (closing) {
      if (shell.pop() !== name) return null;
      if (!shell.length && name === 'a') previousAnchor = openAnchor;
    } else {
      if (!shell.length && name === 'a') openAnchor = tag[0];
      shell.push(name);
    }
  }
  return shell.length ? null : Boolean(visibleRun(body.slice(cursor)));
}

// Only the probe rendering uses these markers; returns never include them.
const headingOriginAttribute = 'data-nue-internal-heading-origin';
const headingOriginTag = ' ' + headingOriginAttribute + '=""';
const headingOriginMarker = '\uE087';
const boundaryOriginAttribute = 'data-nue-internal-section-boundary';
const boundaryOriginTag = ' ' + boundaryOriginAttribute + '=""';
const boundaryOriginMarker = '\uE088';
const sentinelAttrPattern = /data-nue-internal-(?:heading-origin|section-boundary|batch-origin)/i;
const batchOriginAttribute = 'data-nue-internal-batch-origin';
const batchOriginAttrPattern = / data-nue-internal-batch-origin="(\d+)"/;
const batchCandidatePattern = /<h[1-6](?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>|<a(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>(?=\s*<\/a\s*>)/gi;
const batchMarkerPattern = /\uE087([HA])(\d+)\uE088/g;

function buildBatchWitnessIndex(html, pageUrl, canonical, normalize) {
  if (canonical.includes(headingOriginMarker) || canonical.includes(boundaryOriginMarker) ||
      /<aside(?=[\s>])/i.test(html) || sentinelAttrPattern.test(html)) return false;
  const chunks = [];
  const candidates = [];
  const stampedEnds = new Set();
  let cursor = 0;
  batchCandidatePattern.lastIndex = 0;
  let m;
  while ((m = batchCandidatePattern.exec(html)) !== null) {
    const raw = m[0];
    if (raw.slice(0, -1).includes('>')) continue;
    const id = candidates.length;
    if (id >= 4096) return false;
    const end = m.index + raw.length;
    const left = end - 1;
    chunks.push(html.slice(cursor, left), ' ' + batchOriginAttribute + '="' + id + '"');
    cursor = left;
    candidates.push(end);
    stampedEnds.add(end);
  }
  if (!candidates.length) return { map: new Map(), stampedEnds };
  chunks.push(html.slice(cursor));
  const map = traceRenderedPoints(html, chunks.join(''), pageUrl, canonical, normalize, candidates);
  return map && { map, stampedEnds };
}

function traceRenderedPoints(html, stamped, pageUrl, canonical, normalize, candidates) {
  const fragments = new Map();
  const rendered = htmlToText(stamped, pageUrl, documentBase(html, pageUrl), { traceBatch: { fragments } });
  const marked = normalize(rendered.text, rendered[RENDERED_LEGACY_CODE]);
  const map = new Map();
  const seen = new Set();
  const out = [];
  let pos = 0, outLen = 0;
  batchMarkerPattern.lastIndex = 0;
  let mm;
  while ((mm = batchMarkerPattern.exec(marked)) !== null) {
    const seg = marked.slice(pos, mm.index);
    out.push(seg);
    outLen += seg.length;
    const id = Number(mm[2]);
    if (seen.has(id)) return false;
    seen.add(id);
    const kind = mm[1] === 'H' ? 'heading' : 'anchor';
    const frag = kind === 'heading' ? fragments.get(id) : undefined;
    map.set(candidates[id], { offset: outLen, kind, id: frag?.id, fragment: frag?.fragment });
    pos = mm.index + mm[0].length;
  }
  out.push(marked.slice(pos));
  return out.join('') === canonical && map;
}

// Stamp only the three parsed elements; keep the diagnostic render out of the
// ordinary and legacy witness paths. The positions refer to raw open-tag ends.
export function witnessSiblingNamedHeading(html, pageUrl, canonical, normalize, points) {
  if (canonical.includes(headingOriginMarker) || canonical.includes(boundaryOriginMarker) ||
      sentinelAttrPattern.test(html)) return false;
  const chunks = [];
  let cursor = 0;
  for (const [index, point] of points.entries()) {
    const at = point.openEnd - 1;
    if (at < cursor || html[at] !== '>') return false;
    chunks.push(html.slice(cursor, at), ' ' + batchOriginAttribute + '="' + index + '"');
    cursor = at;
  }
  chunks.push(html.slice(cursor));
  const map = traceRenderedPoints(html, chunks.join(''), pageUrl, canonical, normalize,
    points.map(p => p.openEnd));
  return Boolean(map && map.size === points.length && points.every(p => {
    const observed = map.get(p.openEnd);
    return observed?.offset === p.offset && observed.kind === p.kind && observed.id === undefined;
  }));
}

export function witnessHtmlHeading(html, pageUrl, canonical, sourceStart, quote, sourceId, normalize = text => text) {
  if (canonical.includes(headingOriginMarker) || html.toLowerCase().includes(headingOriginAttribute)) return;
  const opening = /^<h[1-6](?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>/iu.exec(html.slice(sourceStart, sourceStart + 1024))?.[0];
  if (!opening || opening.slice(0, -1).includes('>')) return;
  // An attribute does not change which text region the renderer picks. Only
  // the actual heading-to-Markdown operation turns it into a positional marker.
  const end = sourceStart + opening.length - 1;
  const baseUrl = documentBase(html, pageUrl);
  const { text, tracedHeadingFragment, [RENDERED_LEGACY_CODE]: code } = htmlToText(
    html.slice(0, end) + headingOriginTag + html.slice(end), pageUrl, baseUrl, { traceHeading: { id: sourceId } });
  const probe = normalize(text, code);
  const at = probe.indexOf(headingOriginMarker);
  if (at < 0 || probe.includes(headingOriginMarker, at + 1) ||
      probe.slice(0, at) + probe.slice(at + 1) !== canonical ||
      (at > 0 && canonical[at - 1] !== '\n')) return;
  // Only the renderer's own fragment for this exact, parsed heading id can
  // follow the evidence. Use the same link conversion; the quote omits it.
  const line = quote + (tracedHeadingFragment ? htmlToText(tracedHeadingFragment, pageUrl, baseUrl).text : '');
  if (!canonical.startsWith(line, at) ||
      (at + line.length < canonical.length && canonical[at + line.length] !== '\n')) return;
  return at;
}

function tracedSection(html, pageUrl, canonical, openingEnd, endingEnd, traceHeading, normalize) {
  if (/data-nue-internal-(?:heading-origin|section-boundary)/i.test(html) ||
      canonical.includes(headingOriginMarker) || canonical.includes(boundaryOriginMarker)) return;
  const left = openingEnd - 1, right = endingEnd - 1;
  if (left >= right || html[left] !== '>' || html[right] !== '>') return;
  // Only actual element attributes are stamped. Region selection still sees
  // identical prose, and dropping the marks must recover the exact rendition.
  const stamped = html.slice(0, left) + headingOriginTag + html.slice(left, right) +
    boundaryOriginTag + html.slice(right);
  const rendered = htmlToText(stamped, pageUrl, documentBase(html, pageUrl), { traceHeading });
  const marked = normalize(rendered.text, rendered[RENDERED_LEGACY_CODE]);
  const a = marked.indexOf(headingOriginMarker), b = marked.indexOf(boundaryOriginMarker);
  if (a >= 0 && b > a && marked.slice(0, a) + marked.slice(a + 1, b) + marked.slice(b + 1) === canonical)
    return { start: a, end: b - 1, fragment: rendered.tracedHeadingFragment };
}

export function witnessHtmlSection(html, pageUrl, canonical, {
  openingEnd, openingId, openingOffset, endingEnd, endingTag, endingOffset,
}, normalize, shared) {
  if (shared && shared.witnessIndex !== false) {
    if (shared.witnessIndex === undefined)
      shared.witnessIndex = buildBatchWitnessIndex(html, pageUrl, canonical, normalize);
    if (shared.witnessIndex) {
      const { map, stampedEnds } = shared.witnessIndex;
      if (stampedEnds.has(openingEnd) && stampedEnds.has(endingEnd)) {
        const left = map.get(openingEnd), right = map.get(endingEnd);
        return Boolean(
          left && right &&
          left.kind === 'heading' && left.id === openingId && left.fragment && left.offset === openingOffset &&
          right.kind === (endingTag === 'a' ? 'anchor' : 'heading') && right.offset === endingOffset,
        );
      }
    }
  }
  const witness = tracedSection(html, pageUrl, canonical, openingEnd, endingEnd,
    { id: openingId, boundary: endingTag === 'a' ? 'anchor' : 'heading' }, normalize);
  return Boolean(witness?.fragment && witness.start === openingOffset && witness.end === endingOffset);
}

export function witnessHtmlTerm(html, pageUrl, canonical, openingEnd, endingEnd, normalize) {
  const witness = tracedSection(html, pageUrl, canonical, openingEnd, endingEnd, { boundary: 'term' }, normalize);
  if (witness && (witness.start === 0 || canonical[witness.start - 1] === '\n') &&
      canonical[witness.end - 1] === '\n') return witness;
}

export function witnessHtmlNamedHeading(html, pageUrl, canonical, openingEnd, endingEnd, normalize) {
  const witness = tracedSection(html, pageUrl, canonical, openingEnd, endingEnd, { boundary: 'heading' }, normalize);
  if (witness && (witness.start === 0 || canonical[witness.start - 1] === '\n') &&
      canonical[witness.end - 1] === '\n') return witness;
}

/**
 * Extract readable text from an HTML document.
 *
 * Retains Markdown links, tables, and code for downstream evidence lookup.
 * Hosted readers can handle pages that require rendering or more robust extraction.
 *
 * @param {string} html - raw HTML.
 * @returns {{ text: string, title: string, tracedHeadingFragment?: string }}
 */
// Private coordinates in the rendered body, never inferred from its spelling.
export const RENDERED_LEGACY_CODE = Symbol('rendered legacy code ranges');

const detailsSummaryChildren = new Set([
  'span', 'b', 'strong', 'em', 'i', 'small', 'code', 'abbr', 'cite', 'q', 'time', 'mark', 'kbd', 'samp', 's', 'u', 'sub', 'sup', 'br',
]);
const detailsWrappers = new Set(['html', 'body', 'div', 'section']);
const detailsAlnum = /[\p{L}\p{N}]/gu;
const detailsRoleOk = /^(?:|region|document|group)$/u;
const summaryRoleOk = /^(?:|button)$/u;

function closedElementSlice(html, node, tagName) {
  if (node.startIndex == null || node.endIndex == null) return '';
  let lt = node.startIndex;
  if (html[lt] === '>') lt++;
  const openEnd = findOpenTagEnd(html, lt, createTagBudget(html));
  if (openEnd < 0 || /\/\s*>$/u.test(html.slice(lt, openEnd + 1))) return '';
  let gt = node.endIndex;
  while (gt < html.length && html[gt] !== '>' && /[\t\n\f\r ]/u.test(html[gt])) gt++;
  if (html[gt] !== '>') return '';
  const slice = html.slice(lt, gt + 1);
  return new RegExp(`</${tagName}\\s*>$`, 'iu').test(slice) ? slice : '';
}

function obstructedDetailsNode(node, allowedRoles = detailsRoleOk) {
  const attrs = node.attribs ?? {};
  const role = (attrs.role ?? '').trim().toLowerCase().split(/\s/u, 1)[0];
  return obstructedDisclosure(attrs) || !allowedRoles.test(role);
}

// Prove that a short HTML region (<= 32 KiB) consists solely of one visible,
// well-formed native <details>+<summary> disclosure whose own canonical render
// equals the whole page's rendered text.
function hasStandaloneNativeDetails(rootTags, regionHtml, canonicalText, renderText) {
  if (regionHtml.length > 32768 || !/<details(?=[\s>])/i.test(regionHtml) || !/<summary(?=[\s>])/i.test(regionHtml))
    return false;
  for (const tagHtml of rootTags) {
    const node = parseDocument(tagHtml).children.find(n => n.type === 'tag');
    if (node && obstructedDetailsNode(node, flowRoles)) return false;
  }
  const meaningful = nodes => (nodes ?? []).filter(
    n => n.type !== 'comment' && n.type !== 'directive' && (n.type !== 'text' || visibleText(n.data).trim()),
  );
  const doc = parseDocument(regionHtml, { withStartIndices: true, withEndIndices: true });
  let cur = meaningful(doc.children);
  for (let depth = 0; depth < 4 && cur.length === 1 && cur[0].type === 'tag' && detailsWrappers.has(cur[0].name); depth++) {
    if (obstructedDetailsNode(cur[0])) return false;
    cur = meaningful(cur[0].children);
  }
  if (cur.length !== 1 || cur[0].type !== 'tag' || cur[0].name !== 'details' || obstructedDetailsNode(cur[0])) return false;
  const detail = cur[0];
  const detailSlice = closedElementSlice(regionHtml, detail, 'details');
  if (!detailSlice) return false;
  const parts = meaningful(detail.children);
  const summary = parts[0];
  if (!summary || summary.type !== 'tag' || summary.name !== 'summary' ||
      obstructedDetailsNode(summary, summaryRoleOk) || !closedElementSlice(regionHtml, summary, 'summary')) return false;

  let visited = 0, summaryText = '', outsideAlnum = 0, linkAlnum = 0;
  const walk = (nodes, inSummary, inLink) => {
    for (const n of nodes) {
      if (++visited > 256) return false;
      if (n.type === 'comment') continue;
      if (n.type === 'text') {
        const clean = visibleText(n.data).replace(/\u00ad/gu, '');
        if (inSummary) summaryText += clean;
        else {
          const count = clean.match(detailsAlnum)?.length ?? 0;
          if (inLink) linkAlnum += count;
          else outsideAlnum += count;
        }
        continue;
      }
      if (n.type !== 'tag') return false;
      if (inSummary) {
        if (!detailsSummaryChildren.has(n.name) || obstructedDetailsNode(n, flowRoles)) return false;
      } else {
        if (!panelChildren.test(n.name) || obstructedDetailsNode(n, detailsRoleOk)) return false;
      }
      if (!walk(n.children ?? [], inSummary, inLink || n.name === 'a')) return false;
    }
    return true;
  };
  if (!walk(summary.children ?? [], true, false)) return false;
  const label = summaryText.replace(/[\s\u00a0\u2002\u2003\u2009]+/gu, ' ').trim();
  if ((label.match(detailsAlnum)?.length ?? 0) < 2 || label.length > 240 || nonNoteLabel.test(label)) return false;
  if (!walk(parts.slice(1), false, false)) return false;
  if (outsideAlnum < 20 || outsideAlnum < linkAlnum) return false;
  return renderText(detailSlice) === canonicalText;
}

// Some document templates wrap their only self-contained data article in
// an aside, despite aside normally being complementary. Prefer a proven
// document body over that wrapper only when no competing authored flow exists.
// Keep this off the common path, and use the existing HTML parser to avoid
// promoting pseudo markup in code, comments, or inert/hidden sidebars.
function unwrapStandaloneDataArticle(html, baseUrl) {
  if (/<main(?=[\s>])/iu.test(html) ||
      !/<\/article\s*>\s*<\/aside\s*>/iu.test(html) || !/<table(?=[\s>])/iu.test(html)) return html;
  const articles = html.matchAll(/<article(?=[\s>])/giu);
  const firstArticle = articles.next();
  if (firstArticle.done || !articles.next().done) return html;
  const bodyOpen = /<body(?=[\s>])/iu.exec(html);
  if (bodyOpen && bodyOpen.index < firstArticle.value.index) {
    const end = findOpenTagEnd(html, bodyOpen.index, createTagBudget(html));
    if (end >= bodyOpen.index && end < firstArticle.value.index) {
      // A real prose prefix already makes a lone-data interpretation
      // ambiguous. Reuse the chrome and authored-text filters rather than
      // allocating a DOM for a large page that cannot use this exception.
      const prefix = removeChrome(html.slice(end + 1, firstArticle.value.index).replace(/<!--[\s\S]*?-->/gu, ' '));
      if (hasPreviewBodyText(prefix, baseUrl) === true) return html;
    }
  }

  const doc = parseDocument(html, { withStartIndices: true, withEndIndices: true });
  const meaningful = nodes => (nodes ?? []).filter(n =>
    n.type !== 'comment' && n.type !== 'directive' && (n.type !== 'text' || visibleText(n.data).trim()));
  const is = (n, tag) => n?.type === 'tag' && n.name === tag;
  let roots = meaningful(doc.children);
  if (roots.length === 1 && is(roots[0], 'html')) {
    if (obstructedDetailsNode(roots[0], flowRoles)) return html;
    roots = meaningful(roots[0].children).filter(n => !is(n, 'head'));
  }
  if (roots.length === 1 && is(roots[0], 'body')) {
    if (obstructedDetailsNode(roots[0], flowRoles)) return html;
    roots = meaningful(roots[0].children);
  }
  const aside = roots.find(n => is(n, 'aside') &&
    meaningful(n.children).length === 1 && is(meaningful(n.children)[0], 'article'));
  if (!aside || obstructedDetailsNode(aside, flowRoles)) return html;
  const article = meaningful(aside.children)[0];
  if (obstructedDetailsNode(article, flowRoles)) return html;
  for (const node of [aside, article]) {
    // Class/id labels can explicitly identify supplementary or promoted
    // content even when its children use the article tag.
    const labels = ((node.attribs?.class ?? '') + ' ' + (node.attribs?.id ?? '')).split(/\s+/u);
    if (labels.some(label => nonNoteLabel.test(label.replace(/[-_]/gu, ' ')) ||
        label.split(/[-_]/u).some(part => nonNoteLabel.test(part)))) return html;
  }
  // Headings and links can themselves be the primary content (a catalog).
  // An unmarked link list is not chrome. Only a labelled auxiliary shell
  // without its own primary landmark, title, prose or data can accompany
  // the candidate. Match whole auxiliary labels, not arbitrary substrings
  // (cf. Readability's unlikelyCandidates); preserve those links as well.
  const outside = roots.filter(n => n !== aside).map(node => ({ node, auxiliary: false, label: false }));
  while (outside.length) {
    const { node, auxiliary, label } = outside.pop();
    if (node.type === 'text') {
      if (!label && visibleText(node.data).trim()) return html;
    } else if (node.type === 'tag') {
      const attrs = node.attribs ?? {};
      if (/^(?:main|article|pre|table|textarea|h1)$/u.test(node.name) ||
          /(?:^|\s)(?:main|article)(?=\s|$)/iu.test(attrs.role ?? '')) return html;
      if (/^(?:header|nav|footer|aside|script|style|noscript|template|svg|canvas|iframe|object|embed|form)$/u.test(node.name)) continue;
      const supplemental = auxiliary || (/^(?:div|section)$/u.test(node.name) &&
        /(?:^|[\s_-])(?:extras?|supplemental|related|social|sidebar|blogroll)(?=$|[\s_-])/iu.test(
          (attrs.class ?? '') + ' ' + (attrs.id ?? ''),
        ));
      const headingOrLink = /^(?:h[2-6]|a)$/u.test(node.name);
      if (headingOrLink && !supplemental) return html;
      for (const child of node.children ?? []) outside.push({ node: child, auxiliary: supplemental, label: label || headingOrLink });
    }
  }

  const asideHtml = closedElementSlice(html, aside, 'aside');
  const articleHtml = closedElementSlice(html, article, 'article');
  if (!asideHtml || !articleHtml || readableLength(articleHtml, MIN_USEFUL_CHARS) < MIN_USEFUL_CHARS) return html;

  const hasCellValue = cell => {
    const pending = [cell];
    while (pending.length) {
      const node = pending.pop();
      if (node.type === 'text') {
        if (/[\p{L}\p{N}]/u.test(visibleText(node.data))) return true;
      } else if (node.type === 'tag' && node.name !== 'a' &&
          (node === cell || noteChildren.test(node.name) || node.name === 'time') &&
          !obstructedDisclosure(node.attribs ?? {})) {
        for (const child of node.children ?? []) pending.push(child);
      }
    }
    return false;
  };
  let dataTable = false;
  for (const table of article.children ?? []) {
    if (!is(table, 'table') || obstructedDisclosure(table.attribs ?? {}) ||
        !/^(?:|table)$/iu.test(table.attribs?.role?.trim() ?? '')) continue;
    let dataRows = 0;
    const rows = (table.children ?? []).flatMap(node =>
      /^(?:thead|tbody|tfoot)$/u.test(node.name ?? '') && !obstructedDisclosure(node.attribs ?? {})
        ? node.children ?? [] : [node]);
    for (const row of rows) {
      if (!is(row, 'tr') || obstructedDisclosure(row.attribs ?? {})) continue;
      const cells = (row.children ?? []).filter(cell => (is(cell, 'td') || is(cell, 'th')) && hasCellValue(cell));
      if (cells.length >= 2 && cells.some(cell => is(cell, 'td')) && ++dataRows >= 2) {
        dataTable = true;
        break;
      }
    }
    if (dataTable) break;
  }
  if (!dataTable) return html;

  const start = aside.startIndex + (html[aside.startIndex] === '>' ? 1 : 0);
  return html.slice(0, start) + articleHtml + html.slice(start + asideHtml.length);
}

export function htmlToText(html, pageUrl, baseUrl = documentBase(html, pageUrl), { stripNavigationLandmarks = false, traceHeading, traceBatch, previewLimit, detectNativeDetails = false } = {}) {
  let title = '';
  const titleOpen = /<title(?=[\s>])/iu.exec(html);
  if (titleOpen) {
    const end = findOpenTagEnd(html, titleOpen.index, createTagBudget(html));
    if (end >= 0) {
      const titleCloseRe = /<\/title\s*>/giu;
      titleCloseRe.lastIndex = end + 1;
      const titleClose = titleCloseRe.exec(html);
      if (titleClose) title = decodeEntities(oneLine(html.slice(end + 1, titleClose.index)));
    }
  }

  let body = stampDocumentNotes(html);
  const hasNotes = body !== html;
  const recovered = unwrapStandaloneDataArticle(body, baseUrl);
  const recoveredDataArticle = recovered !== body;
  body = revealDisclosurePanels(recovered);
  const rootTags = [];
  const bodyOpen = /<body(?=[\s>])/iu.exec(body);
  if (bodyOpen) {
    const end = findOpenTagEnd(body, bodyOpen.index, createTagBudget(body));
    if (end >= 0) {
      const closeRe = /<\/body\s*>/giu;
      closeRe.lastIndex = end + 1;
      let lastClose = -1, cm;
      while ((cm = closeRe.exec(body)) !== null) lastClose = cm.index;
      if (lastClose >= 0) {
        if (detectNativeDetails) {
          const prefix = body.slice(0, bodyOpen.index).replace(/<!--[\s\S]*?-->/g, ' ');
          const htmlOpen = /<html(?=[\s>])/iu.exec(prefix);
          if (htmlOpen) {
            const htmlEnd = findOpenTagEnd(prefix, htmlOpen.index, createTagBudget(prefix));
            if (htmlEnd >= 0) rootTags.push(prefix.slice(htmlOpen.index, htmlEnd + 1));
          }
          rootTags.push(body.slice(bodyOpen.index, end + 1));
        }
        body = body.slice(end + 1, lastClose);
      }
    }
  }
  if (body.includes('<!--')) body = body.replace(/<!--[\s\S]*?-->/g, ' ');
  // Close omitted cells before visibility filtering: a hidden <th> without
  // its optional end tag must not swallow adjacent visible rows. Mask <pre>
  // first for this pass; example markup is not part of the table model.
  body = removeChrome(body);
  const allowScoped = !hasTableHiddenAttr(body, false);
  if (hasTableHiddenAttr(body, true)) {
    const protectedParts = [];
    const filterInput = replaceElements(body, /<(pre)(?=[\s>])/giu, (markup) => {
      const marker = '<pre>\uE002' + protectedParts.length + '\uE003</pre>';
      protectedParts.push(markup);
      return marker;
    });
    body = closeImplicitTableTags(filterInput).replace(/<pre>\uE002(\d+)\uE003<\/pre>/gu, (marker, i) => protectedParts[Number(i)] ?? marker);
  }
  body = visibleHtml(body);
  const preview = stripNavigationLandmarks ? withoutNavigationLandmarks(body) : body;
  const region = readableRegion(preview, hasNotes, pageUrl, baseUrl, recoveredDataArticle);
  // The private inspect witness cannot alter the crawl-preview renderer.
  const headingTrace = traceHeading && !stripNavigationLandmarks
    ? { id: traceHeading.id, boundary: traceHeading.boundary } : undefined;
  const batchTrace = traceBatch && !stripNavigationLandmarks ? traceBatch : undefined;
  // Existing explicit readable regions take precedence over this optional
  // preview ordering. Do not move a menu outside a region and then reselect.
  const projected = stripNavigationLandmarks && region === preview
    ? deferLeadingCrawlMenus(region, baseUrl) : region;
  // Keep the text and its private witnesses together when selecting a render.
  // NUL never comes from decodeEntities or URL serialization. On a literal
  // NUL in the input, leave the original visibility pass in sole control.
  const render = (input, trace, batch) => {
    const code = [];
    const links = previewLimit && !input.includes('\0') ? previewLinkTrace(previewLimit) : undefined;
    const text = renderBody(input, pageUrl, baseUrl, allowScoped, trace, code, links, batch);
    return { text, ...(code.length && { [RENDERED_LEGACY_CODE]: code }), ...(links && { [PREVIEW_LINKS]: links }) };
  };
  let rendered = render(projected, headingTrace, batchTrace);
  let selected = projected;
  if (preview !== body) {
    const empty = !rendered.text.trim();
    // Mislabelled wrappers can contain the article even when a heading and
    // navigation links survive. For a nonempty shell, require ordinary
    // authored text in the original region before restoring it.
    if (empty || hasPreviewBodyText(region, baseUrl) === false) {
      const ordinary = readableRegion(body, hasNotes, pageUrl, baseUrl, recoveredDataArticle);
      if (empty || hasPreviewBodyText(ordinary, baseUrl) === true) {
        const restored = render(ordinary);
        if (empty || restored.text.trim()) {
          rendered = restored;
          selected = ordinary;
        }
      }
    }
  }
  const nativeDetails = detectNativeDetails && !traceHeading && !traceBatch &&
    rendered.text.length > 0 && rendered.text.length < MIN_USEFUL_CHARS &&
    hasStandaloneNativeDetails(rootTags, selected, rendered.text, input => render(input).text);
  return { ...rendered, title: visibleText(title),
    ...(nativeDetails ? { [NATIVE_DETAILS_DOCUMENT]: true } : {}),
    ...(headingTrace?.fragment ? { tracedHeadingFragment: headingTrace.fragment } : {}) };
}

// Verify what will actually appear as text. Literal Markdown in an inline
// note must not masquerade as a real heading, definition or named anchor.
function ordinaryNoteText(html, pageUrl, baseUrl) {
  if (/[\uE000\uE001\uE087\uE088]/u.test(decodeEntities(html))) return false;
  const text = renderBody(html, pageUrl, baseUrl, false);
  return Boolean(text) && !hasSectionBoundaryText(text) &&
    !/^[ \t]*(?:\x60{3,}|~{3,})/mu.test(text);
}

// Inserting a paragraph into an existing inline run could make its old
// suffix look like a new heading. Keep a known original line break at the
// insertion point. A close of p or h1–h6 already emits one in renderBody.
function noteAtLineBoundary(html, start, length) {
  const before = html.slice(Math.max(0, start - 96), start);
  const after = html.slice(start + length, start + length + 96);
  return /(?:[\r\n\u2028\u2029]|<\/(?:p|h[1-6])>)[\t ]*$/iu.test(before) ||
    /^[\t ]*[\r\n\u2028\u2029]/u.test(after);
}

function readableLength(html, stopAt = Infinity) {
  const len = html.length;
  let count = 0, inSpace = false, seenText = false;
  let nextGt = -2;
  const budget = createTagBudget(html);
  for (let i = 0; i < len; ) {
    const c = html.charCodeAt(i);
    if (c === 60) {
      if (nextGt === -2 || (nextGt >= 0 && nextGt <= i)) nextGt = html.indexOf('>', i + 1);
      if (nextGt > i + 1) {
        i = findOpenTagEnd(html, i, budget, nextGt) + 1;
        continue;
      }
    }
    const ws = c <= 32
      ? (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11)
      : (c >= 160 && (c === 160 || /\s/u.test(html[i])));
    if (ws) {
      if (seenText) inSpace = true;
    } else {
      if (inSpace) { count++; inSpace = false; }
      count++;
      seenText = true;
      if (count >= stopAt) return count;
    }
    i++;
  }
  return count;
}

const mainRegionOpen = /<(main)(?=[\s>])/giu;
const articleRegionOpen = /<(article)(?=[\s>])/giu;

function readableRegion(body, hasNotes, pageUrl, baseUrl, recoveredDataArticle) {
  const notes = [];
  // Documentation sometimes places the actual rendered example inside an
  // aside. Keep explicitly labelled structured examples; ordinary sidebar
  // prose and promos are still excluded, and hidden content is already gone.
  if (/<aside(?=[\s>])/i.test(body)) {
    body = body.replace(/<aside(?=[\s>])((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/aside\s*>/giu, (_, attributes, content) => {
      const label = [...attributes.matchAll(/(?:^|\s)(?:class|id|aria-label)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu)]
        .map(([, a,b,c]) => a ?? b ?? c).join(' ');
      const example = /(?:^|[^\p{L}\p{N}])examples?(?=$|[^\p{L}\p{N}])/iu.test(label);
      if (example && /<(?:table|pre)(?=[\s>])/i.test(content)) return '\n' + content + '\n';
      // An empty tag has exactly the old selection weight. Only disclose
      // notes inside the original selected main/article, never in fallback UI.
      if (hasNotes && attributes.endsWith(noteStamp)) return ' <' + noteAttribute + ' ' + (notes.push(content) - 1) + '>';
      return ' ';
    });
  }

  // A documentation site often embeds its article alongside navigation divs.
  // Keep a section containing several substantial articles intact.
  const findMatches = (html, openRe) => {
    const list = [];
    replaceElements(html, openRe, (_, inner) => { list.push(inner); return ''; });
    return list;
  };
  const mainRaw = !recoveredDataArticle && /<main\b/i.test(body) ? findMatches(body, mainRegionOpen) : [];
  let main;
  let mainHasArticle;
  if (mainRaw.length === 1) {
    const html = mainRaw[0];
    mainHasArticle = /<article\b/i.test(html);
    const size = readableLength(html, mainHasArticle ? Infinity : 280);
    if (size >= 280) main = { html, size };
  } else if (mainRaw.length > 1) {
    for (let i = 0; i < mainRaw.length; i++) {
      const size = readableLength(mainRaw[i]);
      if (size >= 280 && (!main || size > main.size)) main = { html: mainRaw[i], size };
    }
  }
  const articleScope = main?.html ?? body;
  const mayHaveArticle = !recoveredDataArticle && (main && mainHasArticle !== undefined ? mainHasArticle : /<article\b/i.test(articleScope));
  const articleRaw = mayHaveArticle ? findMatches(articleScope, articleRegionOpen) : [];
  let article;
  if (articleRaw.length === 1) {
    const html = articleRaw[0];
    const threshold = main ? Math.max(280, Math.ceil(main.size * 0.6)) : 280;
    const size = readableLength(html, threshold);
    if (size >= 280) article = { html, size };
  } else if (articleRaw.length > 1) {
    const substantial = [];
    for (let i = 0; i < articleRaw.length; i++) {
      const size = readableLength(articleRaw[i], 280);
      if (size >= 280) {
        substantial.push(articleRaw[i]);
        if (substantial.length > 1) break;
      }
    }
    if (substantial.length === 1) {
      const html = substantial[0];
      const threshold = main ? Math.max(280, Math.ceil(main.size * 0.6)) : 280;
      article = { html, size: readableLength(html, threshold) };
    }
  }
  // Recovery may add an article region to an otherwise unsectioned document.
  // Do not let that synthetic selection erase the original visible flow.
  const selected = recoveredDataArticle ? { html: body } : article && (!main || (
    article.size >= main.size * 0.6 && /<h[1-2]\b/i.test(article.html)
  )) ? article : main;
  if (notes.length)
    return (selected?.html ?? body).replace(noteSlot, (slot, i, at, region) =>
      selected && noteAtLineBoundary(region, at, slot.length) &&
      ordinaryNoteText(notes[i], pageUrl, baseUrl) ? '\n' + notes[i] + '\n' : '');
  return selected?.html ?? body;
}

// Legacy Shiki Twoslash wrappers used by the TypeScript docs are not
// ordinary <pre><code>. The sibling language badge is decoration, and each
// direct div.line is a line even when the publisher serializes no newlines.
// Reuse the HTML parser, not global div-to-newline replacement.
function legacyShikiCode(markup) {
  if (!hasPreShiki(markup) || markup.length > 256 * 1024) return;
  const [pre, ...siblings] = parseDocument(markup).children;
  const tag = (node, name) => node?.type === 'tag' && node.name === name;
  const named = (node, name, value) => tag(node, name) && node.attribs.class === value;
  const onlyAttrs = (node, ...names) => Object.keys(node.attribs).every(key => names.includes(key));
  if (!tag(pre, 'pre') || siblings.length ||
      !pre.attribs.class?.split(/\s+/u).includes('shiki') || pre.children.length !== 2) return;
  const [badge, container] = pre.children;
  if (!named(badge, 'div', 'language-id') || !onlyAttrs(badge, 'class') ||
      badge.children.length !== 1 || badge.children[0].type !== 'text' ||
      !/^[\w+.-]{1,24}$/u.test(badge.children[0].data) ||
      !named(container, 'div', 'code-container') || !onlyAttrs(container, 'class', 'tabindex') ||
      container.children.length !== 1) return;
  const [code] = container.children;
  if (!tag(code, 'code') || !onlyAttrs(code) || !code.children.length) return;
  const lines = [];
  for (const line of code.children) {
    if (!named(line, 'div', 'line') || !onlyAttrs(line, 'class')) return;
    let content = '';
    for (const token of line.children) {
      if (token.type === 'text') content += token.data;
      else if (tag(token, 'span') && onlyAttrs(token, 'style') &&
          (!token.attribs.style || /^color:\s*(?:#[\da-f]{6}|undefined);?$/iu.test(token.attribs.style)) &&
          token.children.every(child => child.type === 'text')) {
        content += token.children.map(child => child.data).join('');
      } else return;
    }
    if (/[\r\n]/u.test(content)) return;
    lines.push(content);
  }
  const payload = lines.join('\n');
  // The general reader suppresses controls such as bidi overrides. Do not
  // silently certify a recovered literal when that protection changes it.
  if (visibleText(payload) !== payload) return;
  return payload;
}

function structuredPreStarts(body) {
  const wantShiki = hasPreShiki(body);
  const wantDual = body.includes('js-flavor-toggle') && /<\/button\s*><\/pre>/iu.test(body);
  if (!wantShiki && !wantDual) return;
  const shiki = wantShiki ? new Set() : undefined;
  const dual = wantDual ? new Set() : undefined;
  const parser = new Parser({
    onopentag(name, attributes, implied) {
      if (implied || name !== 'pre') return;
      if (shiki && attributes.class?.split(/\s+/u).includes('shiki'))
        shiki.add(parser.startIndex);
      if (dual) dual.add(parser.startIndex);
    },
  }, { decodeEntities: false });
  parser.end(body);
  return { shiki, dual };
}

const idAttrPattern = /(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu;
const anchorIdPattern = /(?:^|\s)(?:name|id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu;
const validFragmentId = /^[\p{L}\p{M}\p{N}_.:-]{1,160}$/u;
const cleanFragmentHref = /^#[A-Za-z0-9\-._~!$&'()*+,;=:@/?%]*$/;
const wsNormPattern = /(?:[ \t\f\v\u00a0]+\n|\n[ \t\f\v\u00a0]+|\n\n[ \t\f\v\u00a0]*\n)(?:[ \t\f\v\u00a0]*\n)*[ \t\f\v\u00a0]*|[ \t\f\v\u00a0]{2,}|[\t\f\v\u00a0]/g;

function normalizeBodyWhitespace(text) {
  return text.replace(wsNormPattern, m => {
    const nl = m.indexOf('\n');
    if (nl < 0) return ' ';
    return m.indexOf('\n', nl + 1) < 0 ? '\n' : '\n\n';
  }).trim();
}

function fencedCode(code, lang = '') {
  let longest = 2;
  for (const match of code.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${code}\n${fence}`;
}

// Dual-flavor JS <pre> blocks (e.g. ESM/CJS syntax toggles) place a checkbox
// toggle, two sibling <code> flavors, and a trailing copy <button> as direct
// children of one <pre>. Parse only matching <pre> fragments; never re-parse
// the whole document or strip literal "copy" text.
function dualFlavorJsBlocks(markup) {
  if (markup.length > 256 * 1024 ||
      !markup.includes('js-flavor-toggle') ||
      !/<\/button\s*><\/pre>$/iu.test(markup)) return;
  const [pre, ...siblings] = parseDocument(markup).children;
  const tag = (node, name) => node?.type === 'tag' && node.name === name;
  const named = (node, name, value) => tag(node, name) && node.attribs.class === value;
  const onlyAttrs = (node, ...names) => Object.keys(node.attribs).every(key => names.includes(key));
  if (!tag(pre, 'pre') || siblings.length || pre.children.length !== 4) return;
  const [toggle, first, second, button] = pre.children;
  if (!named(toggle, 'input', 'js-flavor-toggle') ||
      !onlyAttrs(toggle, 'class', 'type', 'checked', 'aria-label') ||
      toggle.attribs.type !== 'checkbox' || toggle.children.length) return;
  if (!named(button, 'button', 'copy-button') || !onlyAttrs(button, 'class') ||
      button.children.length !== 1 || button.children[0].type !== 'text' ||
      !/^copy$/iu.test(button.children[0].data)) return;
  const extractFlavor = node => {
    if (!tag(node, 'code') || !onlyAttrs(node, 'class') || !node.children.length) return;
    const classes = node.attribs.class?.trim().split(/\s+/u);
    if (classes?.length !== 2 || !classes.includes('language-js')) return;
    const lang = classes[0] === 'language-js' ? classes[1] : classes[0];
    if (lang !== 'mjs' && lang !== 'cjs') return;
    let code = '';
    const stack = [...node.children].reverse();
    while (stack.length) {
      const child = stack.pop();
      if (child.type === 'text') {
        code += child.data;
      } else if (tag(child, 'span') && onlyAttrs(child, 'class') &&
          (!child.attribs.class ||
            child.attribs.class.trim().split(/\s+/u).every(tok => /^[\w-]+$/u.test(tok)))) {
        for (let i = child.children.length - 1; i >= 0; i--) stack.push(child.children[i]);
      } else return;
    }
    if (!code.trim() || visibleText(code) !== code) return;
    return { lang, code };
  };
  const a = extractFlavor(first);
  const b = extractFlavor(second);
  if (!a || !b || a.lang === b.lang) return;
  return [a, b];
}

const scriptTagPrecheck = /<su[pb](?=[\s>])/iu;
const scriptTokens = /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noscript)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)|<(\/?)([a-z][\w:-]*)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/giu;
const scriptBlockTags = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'hr',
  'tr', 'td', 'th', 'table', 'thead', 'tbody', 'tfoot', 'caption', 'colgroup', 'col',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'section', 'article', 'aside', 'main', 'header', 'footer', 'nav', 'blockquote', 'pre',
  'figure', 'figcaption', 'form', 'fieldset', 'details', 'summary', 'dialog',
  'svg', 'math', 'object', 'canvas', 'audio', 'video', 'template',
]);
const maxScriptDepth = 4;
const maxScriptVisibleChars = 64;
const scriptHrefAttr = /\shref[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/iu;

function balancedBraces(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 123) depth++;
    else if (code === 125 && --depth < 0) return false;
  }
  return depth === 0;
}

// Preserve inline <sup>/<sub> semantics inside the single HTML render pass using
// unambiguous ^{...}/_{...} grouping. Unclosed, block-crossing, misnested,
// empty, oversized, or brace/newline-corrupting spans fall back cleanly.
function formatScriptTags(html, inPre = false) {
  if (!scriptTagPrecheck.test(html)) return html;
  const root = [];
  const stack = [];
  let cursor = 0;
  let anchorDepth = 0;
  let overflowDepth = 0;
  let activeAnchor = null;
  const target = () => (stack.length ? stack[stack.length - 1].chunks : root);
  const appendFrame = (dst, frame) => {
    dst.push(frame.openRaw);
    const chunks = frame.chunks;
    for (let i = 0; i < chunks.length; i++) dst.push(chunks[i]);
  };
  const pushText = (text) => {
    if (!text) return;
    target().push(text);
    if (activeAnchor && /\S/u.test(text)) activeAnchor.hasContent = true;
    if (inPre && stack.length && /[\r\n]/u.test(text)) {
      for (let i = 0; i < stack.length; i++) stack[i].invalid = true;
    }
  };
  const unwindAll = () => {
    overflowDepth = 0;
    while (stack.length) {
      const frame = stack.pop();
      appendFrame(target(), frame);
    }
  };

  scriptTokens.lastIndex = 0;
  let m;
  while ((m = scriptTokens.exec(html)) !== null) {
    pushText(html.slice(cursor, m.index));
    cursor = m.index + m[0].length;
    const raw = m[0];
    if (m[1]) {
      unwindAll();
      root.push(raw);
      continue;
    }
    if (raw.charCodeAt(1) === 33) {
      target().push(raw);
      continue;
    }
    const closing = m[2] === '/';
    const name = m[3].toLowerCase();
    const selfClosing = !closing && /\/\s*>$/u.test(raw);

    if (scriptBlockTags.has(name)) {
      unwindAll();
      root.push(raw);
      continue;
    }

    if (name === 'a' && !selfClosing) {
      if (!closing) {
        if (stack.length) {
          const hm = scriptHrefAttr.exec(raw);
          if (hm) {
            const decodedHref = decodeEntities(hm[1] ?? hm[2] ?? hm[3]);
            if (/[\r\n\u2028\u2029]/u.test(decodedHref) || !balancedBraces(decodedHref)) {
              for (let i = 0; i < stack.length; i++) stack[i].invalid = true;
            }
          }
        }
        anchorDepth++;
        activeAnchor = { depth: anchorDepth, hasContent: false, parent: activeAnchor };
        target().push(raw);
      } else {
        const closedAnchor = activeAnchor;
        if (closedAnchor && closedAnchor.depth === anchorDepth) {
          activeAnchor = closedAnchor.parent;
          if (!closedAnchor.hasContent && stack.length) {
            for (let i = 0; i < stack.length; i++) {
              if (stack[i].anchorDepth < closedAnchor.depth) stack[i].invalid = true;
            }
          }
        }
        anchorDepth = Math.max(0, anchorDepth - 1);
        for (let i = 0; i < stack.length; i++) {
          if (anchorDepth < stack[i].anchorDepth) stack[i].invalid = true;
        }
        target().push(raw);
      }
      continue;
    }

    if (name === 'sup' || name === 'sub') {
      if (selfClosing) {
        target().push(raw);
        continue;
      }
      if (!closing) {
        if (overflowDepth > 0 || stack.length >= maxScriptDepth) {
          if (overflowDepth === 0) {
            for (let i = 0; i < stack.length; i++) stack[i].invalid = true;
          }
          overflowDepth++;
          target().push(raw);
        } else {
          stack.push({ tag: name, openRaw: raw, chunks: [], anchorDepth, invalid: false });
        }
        continue;
      }
      if (overflowDepth > 0) {
        overflowDepth--;
        target().push(raw);
        continue;
      }
      const top = stack[stack.length - 1];
      if (!top) {
        root.push(raw);
        continue;
      }
      if (top.tag !== name) {
        const matchIdx = stack.findLastIndex(f => f.tag === name);
        if (matchIdx < 0) {
          target().push(raw);
        } else {
          while (stack.length > matchIdx) {
            const frame = stack.pop();
            appendFrame(target(), frame);
          }
          target().push(raw);
          for (let i = 0; i < stack.length; i++) stack[i].invalid = true;
        }
        continue;
      }
      const frame = stack.pop();
      const inner = frame.chunks.join('');
      let wrapped;
      if (!frame.invalid && frame.anchorDepth === anchorDepth && !/[\uE000\uE001\uE087\uE088]/u.test(inner)) {
        const cleaned = inPre ? inner : inner.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/gu, '').replace(/[\r\n]+/gu, ' ');
        const stripped = stripHtmlTags(cleaned.includes('<!--') ? cleaned.replace(/<!--[\s\S]*?(?:-->|$)/gu, '') : cleaned);
        const decoded = visibleText(decodeEntities(stripped));
        const visible = decoded.trim();
        if (visible.length > 0 && visible.length <= maxScriptVisibleChars &&
            !/[\r\n\u2028\u2029]/u.test(decoded) && balancedBraces(decoded)) {
          wrapped = (name === 'sup' ? '^{' : '_{') + cleaned + '}';
        }
      }
      if (wrapped !== undefined) {
        target().push(wrapped);
        if (activeAnchor) activeAnchor.hasContent = true;
      } else {
        target().push(frame.openRaw, inner, raw);
      }
      continue;
    }

    target().push(raw);
  }
  pushText(html.slice(cursor));
  unwindAll();
  return root.join('');
}

function renderBody(body, pageUrl, baseUrl, allowScoped, headingTrace, legacyCode, previewLinks, batchTrace) {
  // Mask code before normalizing prose; keep spaces, line breaks and entities.
  const hasScript = scriptTagPrecheck.test(body);
  const blocks = [];
  let roleWitness;
  if (/<pre\b/i.test(body)) {
    const preStarts = structuredPreStarts(body);
    body = replaceElements(body, /<(pre)(?=[\s>])/giu, (markup, raw, offset) => {
      // A regex match alone might be code-looking text inside an attribute.
      const structured = preStarts?.shiki?.has(offset) ? legacyShikiCode(markup) : undefined;
      const dualFlavor = structured === undefined && preStarts?.dual?.has(offset)
        ? dualFlavorJsBlocks(markup) : undefined;
      // Existing pre slots keep their wire behavior. An opaque per-render slot
      // distinguishes real structured-code emissions from authored sentinel text.
      const role = (structured !== undefined || dualFlavor !== undefined) && legacyCode
        ? ':' + (roleWitness ??= crypto.randomUUID()) : '';
      if (dualFlavor) {
        const markers = dualFlavor.map(({ lang, code }) => {
          const marker = `\uE000${blocks.length}${role}\uE001`;
          blocks.push(fencedCode(code, lang));
          return marker;
        });
        return `\n${markers.join('\n\n')}\n`;
      }
      const marker = `\uE000${blocks.length}${role}\uE001`;
      const code = structured ?? decodeEntities(stripHtmlTags((hasScript ? formatScriptTags(raw, true) : raw).replace(/<br\s*\/?>/giu, '\n')));
      blocks.push(fencedCode(structured ?? code.replace(/\n$/u, '')));
      return `\n${marker}\n`;
    });
  }
  // Preserve author-supplied heading IDs and empty legacy named anchors in
  // the extracted text so evidence offsets can still be checked against it.
  const pagePrefix = pageUrl && pageUrl !== baseUrl
    ? pageUrl.split('#')[0].replace(/&/gu, '&amp;').replace(/"/gu, '&quot;') : '';
  const fragmentLink = id => validFragmentId.test(id) && !id.startsWith(':')
    ? '<a href="' + pagePrefix + '#' + encodeURIComponent(id) + '"></a>' : '';
  const fragmentAttribute = (attributes, pattern) => {
    const match = pattern.exec(attributes);
    return match?.[1] ?? match?.[2] ?? match?.[3];
  };
  if (/<h[1-6]\b|<a\b/i.test(body)) {
    body = body.replace(/(<h([1-6])\b)((?:[^>"']|"[^"]*"|'[^']*')*)>((?:(?!<\/?h[1-6]\b)[\s\S])*?)(<\/h\2\s*>)|<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>\s*<\/a\s*>/gi,
      (whole, open, _level, attributes, content, close, anchor) => {
        if (open) {
          const rawId = fragmentAttribute(attributes, idAttrPattern);
          if (rawId === undefined) return whole;
          const decoded = decodeEntities(rawId);
          const fragment = fragmentLink(decoded);
          if (!fragment) return whole;
          if (pageUrl === baseUrl && content.includes('<') && /<a(?=[\s/>])/iu.test(content)) {
            const encTarget = '#' + encodeURIComponent(decoded);
            const rawTarget = '#' + decoded;
            for (const href of htmlLinkTargets(content)) {
              if (href === encTarget || href === rawTarget) return whole;
            }
          }
          if (headingTrace && attributes.includes(headingOriginTag) && decoded === headingTrace.id)
            headingTrace.fragment = fragment;
          if (batchTrace) {
            const bm = batchOriginAttrPattern.exec(attributes);
            if (bm) batchTrace.fragments.set(Number(bm[1]), { id: decoded, fragment });
          }
          return open + attributes + '>' + content + fragment + close;
        }
        if (/(?:^|\s)href\s*=/iu.test(anchor)) return whole;
        const rawId = fragmentAttribute(anchor, anchorIdPattern);
        if (rawId === undefined) return whole;
        const fragment = fragmentLink(decodeEntities(rawId));
        let marker = '';
        if (headingTrace?.boundary === 'anchor' && anchor.includes(boundaryOriginTag)) {
          marker = boundaryOriginMarker;
        } else if (batchTrace) {
          const bm = batchOriginAttrPattern.exec(anchor);
          if (bm) marker = '\uE087A' + bm[1] + '\uE088';
        }
        return fragment ? '\n' + marker + fragment + '\n' : whole;
      });
  }
  body = linearizeMathMl(body, decodeEntities);
  if (hasScript) body = formatScriptTags(body);
  if (/<a\b/i.test(body)) {
    let baseObj = null;
    if (baseUrl) {
      try { baseObj = new URL(baseUrl); } catch { /* invalid base */ }
    }
    const baseIsHttp = baseObj !== null && (baseObj.protocol === 'http:' || baseObj.protocol === 'https:');
    const baseNoHash = baseIsHttp ? baseObj.href.split('#', 1)[0] : '';
    const linkMid = previewLinks ? ']\0' : '](';
    body = replaceAnchors(body, (rawHref, label) => {
      const href = decodeEntities(rawHref);
      let resolved;
      if (baseIsHttp && cleanFragmentHref.test(href)) resolved = baseNoHash + href;
      if (resolved === undefined) {
        let target;
        try { target = new URL(href, baseUrl); } catch { return label; }
        if (target.protocol !== 'http:' && target.protocol !== 'https:') return label;
        resolved = target.href;
      }
      if (resolved.includes('(') || resolved.includes(')'))
        resolved = resolved.replace(/[()]/g, char => char === '(' ? '%28' : '%29');
      // Escape '&' so the body-wide entity pass restores this already-decoded URL once.
      if (resolved.includes('&'))
        resolved = resolved.replace(/&/g, '&amp;');
      // Same width as the original opener, even for bounded table labels.
      return '[' + label + linkMid + resolved + ')';
    });
  }
  body = closeImplicitTableTags(body);
  // Newlines used to indent the HTML are not row separators. Compact simple
  // rows as a unit; do not flatten nested tables, lists or preserved code.
  if (/<tr(?=[\s>])/i.test(body)) {
    body = body.replace(/(<tr(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)(<\/tr\s*>)/giu, (whole, open, row, close) => {
      if (/<(?:table|tr|ol|ul)(?=[\s>])|\uE000/iu.test(row)) return whole;
      const cells = row.trim()
        .replace(/<\/(?:p|div)>\s*(?=<\/(?:th|td)>)/giu, '')
        .replace(/<\/(?:p|div)>|<br\s*\/?>/giu, '; ')
        .replace(/[\t\r\n]+/gu, ' ');
      return open + cells + close;
    });
  }
  body = annotateTableHeaders(body, allowScoped, pageUrl);
  // Terms and definitions start blocks even when their optional end tags
  // are absent. Handle these in the existing block-separator pass.
  body = body.replace(/<\/(?:p|div|li|tr|caption|h[1-6]|section|article|blockquote|dl)>|<d[dt](?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>/giu,
    headingTrace?.boundary === 'term' ? (markup) => {
      if (!/^<dt(?=[\s>])/iu.test(markup)) return '\n';
      const marker = markup.includes(headingOriginTag) ? headingOriginMarker :
        markup.includes(boundaryOriginTag) ? boundaryOriginMarker : '';
      return '\n' + marker;
    } : '\n');
  body = body.replace(/<br\s*\/?>/giu, '\n');
  body = replaceOpenTags(body, /<li/giu, () => '\n- ');
  body = replaceOpenTags(body, /<h([1-6])/giu, (markup, m) => {
    const level = m[1];
    const marker = headingTrace && markup.includes(headingOriginTag) ? headingOriginMarker :
      headingTrace?.boundary === 'heading' && markup.includes(boundaryOriginTag) ? boundaryOriginMarker :
      batchTrace ? (() => { const bm = batchOriginAttrPattern.exec(markup); return bm ? '\uE087H' + bm[1] + '\uE088' : ''; })() : '';
    return `\n${marker}${'#'.repeat(Number(level))} `;
  });
  body = body.replace(/<\/(?:td|th)>/giu, ' | ');
  body = stripHtmlTags(body);
  const text = normalizeBodyWhitespace(decodeEntities(body));
  const visiblePart = raw => visibleText(previewLinks ? previewLinks.restore(raw) : raw);
  if (!roleWitness)
    return visiblePart(blocks.length ? text.replace(/\uE000(\d+)\uE001/gu, (_, i) => blocks[Number(i)] ?? '') : text);
  const parts = [];
  let cursor = 0, length = 0;
  const append = raw => {
    const visible = visiblePart(raw);
    parts.push(visible);
    length += visible.length;
  };
  for (const slot of text.matchAll(/\uE000(\d+)(?::([a-f\d-]{36}))?\uE001/gu)) {
    const [, index, proof] = slot;
    if (proof && proof !== roleWitness) continue;
    append(text.slice(cursor, slot.index));
    const start = length;
    append(blocks[Number(index)] ?? '');
    if (proof && length > start) legacyCode.push([start, length]);
    cursor = slot.index + slot[0].length;
  }
  append(text.slice(cursor));
  return parts.join('');
}

const NBSP_PATTERN = /\u00a0/g;
let entityBuffer = '';
let entityInput = '';
let entityOffset = 0;
const entityDecoder = new EntityDecoder(htmlDecodeTree, (codePoint, consumed) => {
  if (codePoint === 0x00a0) {
    entityBuffer += ' ';
    return;
  }
  if (codePoint === 0x00ad || codePoint === 0x2002 || codePoint === 0x2003 || codePoint === 0x2009) {
    const token = entityInput.slice(entityOffset, entityOffset + consumed);
    if (token === '&shy;') return;
    if (token === '&thinsp;' || token === '&ensp;' || token === '&emsp;') {
      entityBuffer += ' ';
      return;
    }
  }
  entityBuffer += fromCodePoint(codePoint);
});

/** Decode semicolon-terminated WHATWG HTML character references strictly in one pass. */
export function decodeEntities(text) {
  if (!text.includes('&'))
    return text.includes('\u00a0') ? text.replace(NBSP_PATTERN, ' ') : text;
  entityBuffer = '';
  entityInput = text;
  let lastIndex = 0;
  let offset = 0;
  try {
    while ((offset = text.indexOf('&', offset)) >= 0) {
      entityBuffer += text.slice(lastIndex, offset);
      entityOffset = offset;
      entityDecoder.startEntity(DecodingMode.Strict);
      const length = entityDecoder.write(text, offset + 1);
      if (length < 0) {
        lastIndex = offset + entityDecoder.end();
        break;
      }
      lastIndex = offset + length;
      offset = length === 0 ? lastIndex + 1 : lastIndex;
    }
    const decoded = entityBuffer + text.slice(lastIndex);
    return decoded.includes('\u00a0') ? decoded.replace(NBSP_PATTERN, ' ') : decoded;
  } finally {
    entityBuffer = '';
    entityInput = '';
  }
}
