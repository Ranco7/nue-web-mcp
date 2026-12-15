import { PREVIEW_LINKS, previewLinkTrace } from './preview-links.mjs';
import { parseDocument, Parser } from 'htmlparser2';
import { oneLine } from './util.mjs';
import { visibleHtml, visibleText } from './reader-quality.mjs';
import { deferLeadingCrawlMenus } from './crawl-preview.mjs';
import { hasSectionBoundaryText } from './passages.mjs';

// Site headers are chrome, but publishers also use <article><header> for
// the actual heading and date. Such a header may also include hundreds of
// tags and navigation links. Restore only its visible headings and times.
const nonProse = 'script|style|noscript|template|svg|canvas|iframe|object|embed|nav|footer|form';
const dropTags = names => new RegExp(String.raw`<(${names})(?=[\s>])[^>]*>[\s\S]*?<\/\1\s*>`, 'giu');
const dropChrome = dropTags(nonProse + '|header');
const dropHeaderNoise = dropTags(nonProse);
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
  if (article < 0 || !/<header(?=[\s>])/iu.test(body.slice(article))) return body.replace(dropChrome, ' ');
  body = body.replace(dropHeaderNoise, ' ');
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
        hasHeading = Boolean(oneLine(decodeEntities(body.slice(headerStart, tag.index)
          .replace(/<[^>]+>/gu, ''))));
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

// Annotate explicit table-local headers and supported scoped tables. Keep
// the original row and decline associations for ambiguous structures.
function annotateTableHeaders(html, allowScoped, pageUrl) {
  const allowFactorioIcons = /^https?:\/\/(?:www\.)?factorio\.com\/blog\/post\/fff-282\/?(?:[?#]|$)/u.test(pageUrl);
  const attributes = raw => {
    const values = new Map();
    const tokens = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/gu;
    for (const [, key, a, b, c] of raw.matchAll(tokens)) {
      const name = key.toLowerCase();
      if (!values.has(name)) values.set(name, a ?? b ?? c ?? '');
    }
    return values;
  };
  const compact = raw => raw.replace(/<\/(?:p|div)>\s*$/iu, '')
    .replace(/<\/(?:p|div)>|<br\s*\/?>/giu, '; ')
    .replace(/<[^>]*>/gu, '').replace(/\s+/gu, ' ').trim();
  return html.replace(/(<table(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)(<\/table\s*>)/giu,
    (whole, open, body, close) => {
      const withImages = tableImageText(open, body, attributes, allowFactorioIcons);
      const rendered = withImages === body ? whole : open + withImages + close;
      body = withImages;
      const explicit = /\bheaders\s*=/iu.test(body);
      const scoped = allowScoped && /\bscope\s*=\s*["']?(?:colgroup|rowgroup)(?=[\s"'/>])/iu.test(body);
      if (body.length > 65000 || !explicit && !scoped ||
          /<(?:table|ol|ul)(?=[\s>])|\uE000/iu.test(body)) return rendered;
      const tags = /<\/?[a-z][\w:-]*(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/giu;
      if ([...body.matchAll(tags)].some(([tag]) => /["'][^"']*<[\/a-z]/iu.test(tag))) return rendered;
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

/** Yield hyperlink targets in document order, including navigation links. */
export function* htmlLinkTargets(html, base) {
  const markup = /<!--[\s\S]*?-->|<(script|style|textarea|title|template)\b[^>]*>[\s\S]*?<\/\1\s*>|<([a-z][\w:-]*)(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/giu;
  for (const match of html.matchAll(markup)) {
    if (match[2]?.toLowerCase() !== 'a') continue;
    const attributes = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
    for (const [, name, double, single, bare] of match[3].matchAll(attributes)) {
      if (name.toLowerCase() !== 'href') continue;
      const href = double ?? single ?? bare;
      if (href) {
        const decoded = decodeEntities(href);
        if (!base) yield decoded;
        else if (URL.canParse(decoded, base)) yield new URL(decoded, base).href;
      }
      break;
    }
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
  if (!/<base[\s/>]/iu.test(html)) return pageUrl;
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

function stampDocumentNotes(html) {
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
        if (name === 'p' && !blocked && !implied) note.paragraph = true;
      } else if (name === 'aside' && !implied && !excludedAt && !blocked &&
          (parent === 'article' || parent === 'main') && role === 'note' && noteLabels.test(attrs['aria-label']?.trim() ?? '') &&
          simpleNoteTheme(attrs.style)) {
        const markup = html.slice(parser.startIndex, parser.endIndex + 1);
        if (plainNoteTag(markup) && !/\/\s*>$/u.test(markup)) note = { depth, end: parser.endIndex };
      }
      if (!excludedAt && (implied || styled || !noteParents.test(name) || !flowRoles.test(role) || blocked ||
          !plainNoteTag(html.slice(parser.startIndex, parser.endIndex + 1)))) excludedAt = depth;
    },
    onclosetag(name, implied) {
      const depth = ancestors.length;
      if (note?.depth === depth) {
        if (name === 'aside' && !implied && note.paragraph && !note.ambiguous &&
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
  const lower = html.toLowerCase();
  if (lower.includes(headingOriginAttribute) || lower.includes(boundaryOriginAttribute) ||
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
}, normalize) {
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

export function witnessHtmlMethodList(html, pageUrl, canonical, openingEnd, endingEnd, start, end, normalize) {
  const witness = tracedSection(html, pageUrl, canonical, openingEnd, endingEnd, { boundary: 'anchor' }, normalize);
  return witness?.start === start && witness?.end === end;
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

export function htmlToText(html, pageUrl, baseUrl = documentBase(html, pageUrl), { stripNavigationLandmarks = false, traceHeading, previewLimit } = {}) {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html);
  const title = titleMatch === null ? '' : decodeEntities(oneLine(titleMatch[1]));

  let body = stampDocumentNotes(html);
  const hasNotes = body !== html;
  const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/iu.exec(body);
  if (bodyMatch !== null) body = bodyMatch[1];
  body = body.replace(/<!--[\s\S]*?-->/gu, ' ');
  // Close omitted cells before visibility filtering: a hidden <th> without
  // its optional end tag must not swallow adjacent visible rows. Mask <pre>
  // first for this pass; example markup is not part of the table model.
  body = removeChrome(body);
  const allowScoped = !/<(?:table|t[dh]|tr|thead|tbody|tfoot|col|colgroup)(?=[\s>])[^>]*(?:\shidden\b|\saria-hidden\s*=|\sstyle\s*=)/iu.test(body);
  if (/<t[dh](?=[\s>])[^>]*(?:\shidden\b|\saria-hidden\s*=|\sstyle\s*=)/iu.test(body)) {
    const protectedParts = [];
    const filterInput = body.replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/giu, (markup) => {
      const marker = '<pre>\uE002' + protectedParts.length + '\uE003</pre>';
      protectedParts.push(markup);
      return marker;
    });
    body = closeImplicitTableTags(filterInput).replace(/<pre>\uE002(\d+)\uE003<\/pre>/gu, (marker, i) => protectedParts[Number(i)] ?? marker);
  }
  body = visibleHtml(body);
  const preview = stripNavigationLandmarks ? withoutNavigationLandmarks(body) : body;
  const region = readableRegion(preview, hasNotes, pageUrl, baseUrl);
  // The private inspect witness cannot alter the crawl-preview renderer.
  const headingTrace = traceHeading && !stripNavigationLandmarks
    ? { id: traceHeading.id, boundary: traceHeading.boundary } : undefined;
  // Existing explicit readable regions take precedence over this optional
  // preview ordering. Do not move a menu outside a region and then reselect.
  const projected = stripNavigationLandmarks && region === preview
    ? deferLeadingCrawlMenus(region, baseUrl) : region;
  // Keep the text and its private witnesses together when selecting a render.
  // NUL never comes from decodeEntities or URL serialization. On a literal
  // NUL in the input, leave the original visibility pass in sole control.
  const render = (input, trace) => {
    const code = [];
    const links = previewLimit && !input.includes('\0') ? previewLinkTrace(previewLimit) : undefined;
    const text = renderBody(input, pageUrl, baseUrl, allowScoped, trace, code, links);
    return { text, ...(code.length && { [RENDERED_LEGACY_CODE]: code }), ...(links && { [PREVIEW_LINKS]: links }) };
  };
  let rendered = render(projected, headingTrace);
  if (preview !== body) {
    const empty = !rendered.text.trim();
    // Mislabelled wrappers can contain the article even when a heading and
    // navigation links survive. For a nonempty shell, require ordinary
    // authored text in the original region before restoring it.
    if (empty || hasPreviewBodyText(region, baseUrl) === false) {
      const ordinary = readableRegion(body, hasNotes, pageUrl, baseUrl);
      if (empty || hasPreviewBodyText(ordinary, baseUrl) === true) {
        const restored = render(ordinary);
        if (empty || restored.text.trim()) rendered = restored;
      }
    }
  }
  return { ...rendered, title: visibleText(title),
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

function readableRegion(body, hasNotes, pageUrl, baseUrl) {
  const notes = [];
  // Documentation sometimes places the actual rendered example inside an
  // aside. Keep explicitly labelled structured examples; ordinary sidebar
  // prose and promos are still excluded, and hidden content is already gone.
  body = body.replace(/<aside(?=[\s>])((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/aside\s*>/giu, (_, attributes, content) => {
    const label = [...attributes.matchAll(/(?:^|\s)(?:class|id|aria-label)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu)]
      .map(([, a,b,c]) => a ?? b ?? c).join(' ');
    const example = /(?:^|[^\p{L}\p{N}])examples?(?=$|[^\p{L}\p{N}])/iu.test(label);
    if (example && /<(?:table|pre)(?=[\s>])/iu.test(content)) return '\n' + content + '\n';
    // An empty tag has exactly the old selection weight. Only disclose
    // notes inside the original selected main/article, never in fallback UI.
    if (hasNotes && attributes.endsWith(noteStamp)) return ' <' + noteAttribute + ' ' + (notes.push(content) - 1) + '>';
    return ' ';
  });

  // A documentation site often embeds its article alongside navigation divs.
  // Keep a section containing several substantial articles intact.
  const lengthOf = (html) => html.replace(/<[^>]+>/gu, '').replace(/\s+/gu, ' ').trim().length;
  const regions = (html, tag) => [...html.matchAll(new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)</' + tag + '\\s*>', 'giu'))]
    .map(match => ({ html: match[1], size: lengthOf(match[1]) }));
  const main = regions(body, 'main').filter(x => x.size >= 280).sort((a, b) => b.size - a.size)[0];
  const articles = regions(main?.html ?? body, 'article').filter(x => x.size >= 280);
  const article = articles.length === 1 ? articles[0] : undefined;
  const selected = article && (!main || (
    article.size >= main.size * 0.6 && /<h[1-2]\b/iu.test(article.html)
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
  if (!/^<pre\b[^>]*\bshiki\b/iu.test(markup) || markup.length > 256 * 1024) return;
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

function legacyShikiStarts(body) {
  if (!/<pre\b[^>]*\bshiki\b/iu.test(body)) return;
  const starts = new Set();
  const parser = new Parser({
    onopentag(name, attributes, implied) {
      if (!implied && name === 'pre' && attributes.class?.split(/\s+/u).includes('shiki'))
        starts.add(parser.startIndex);
    },
  }, { decodeEntities: false });
  parser.end(body);
  return starts;
}

function renderBody(body, pageUrl, baseUrl, allowScoped, headingTrace, legacyCode, previewLinks) {
  // Mask code before normalizing prose; keep spaces, line breaks and entities.
  const blocks = [];
  const legacyStarts = legacyShikiStarts(body);
  let roleWitness;
  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/giu, (markup, raw, offset) => {
    // A regex match alone might be code-looking text inside an attribute.
    const structured = legacyStarts?.has(offset) ? legacyShikiCode(markup) : undefined;
    const code = structured ?? decodeEntities(raw.replace(/<br\s*\/?>/giu, '\n').replace(/<[^>]+>/gu, ''));
    let longest = 2;
    for (const match of code.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
    const fence = '`'.repeat(longest + 1);
    // Existing pre slots keep their wire behavior. An opaque per-render slot
    // distinguishes real structured-code emissions from authored sentinel text.
    const role = structured !== undefined && legacyCode
      ? ':' + (roleWitness ??= crypto.randomUUID()) : '';
    const marker = `\uE000${blocks.length}${role}\uE001`;
    blocks.push(`${fence}\n${structured ?? code.replace(/\n$/u, '')}\n${fence}`);
    return `\n${marker}\n`;
  });
  // Preserve author-supplied heading IDs and empty legacy named anchors in
  // the extracted text so evidence offsets can still be checked against it.
  const fragmentLink = value => {
    const id = decodeEntities(value ?? '');
    return /^[\p{L}\p{M}\p{N}_.:-]{1,160}$/u.test(id) && !id.startsWith(':')
      ? '<a href="' + (pageUrl && pageUrl !== baseUrl ? pageUrl.split('#')[0].replace(/&/gu, '&amp;').replace(/"/gu, '&quot;') : '') + '#' + encodeURIComponent(id) + '"></a>' : '';
  };
  const fragmentAttribute = (attributes, pattern) => {
    const match = pattern.exec(attributes);
    return match?.[1] ?? match?.[2] ?? match?.[3];
  };
  body = body.replace(/(<h([1-6])\b)((?:[^>"']|"[^"]*"|'[^']*')*)>((?:(?!<\/?h[1-6]\b)[\s\S])*?)(<\/h\2\s*>)|<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>\s*<\/a\s*>/giu,
    (whole, open, _level, attributes, content, close, anchor) => {
      if (open) {
        const id = fragmentAttribute(attributes, /(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu);
        const fragment = fragmentLink(id);
        if (!fragment) return whole;
        const decoded = decodeEntities(id);
        if (pageUrl === baseUrl && [...htmlLinkTargets(content)].some(href => href === '#' + encodeURIComponent(decoded) || href === '#' + decoded))
          return whole;
        if (headingTrace && attributes.includes(headingOriginTag) && decoded === headingTrace.id)
          headingTrace.fragment = fragment;
        return open + attributes + '>' + content + fragment + close;
      }
      if (/(?:^|\s)href\s*=/iu.test(anchor)) return whole;
      const id = fragmentAttribute(anchor, /(?:^|\s)(?:name|id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu);
      const fragment = fragmentLink(id);
      const marker = headingTrace?.boundary === 'anchor' && anchor.includes(boundaryOriginTag) ? boundaryOriginMarker : '';
      return fragment ? '\n' + marker + fragment + '\n' : whole;
    });
  body = body.replace(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>((?:(?!<\/?a(?=[\s>]))[\s\S])*?)<\/a\s*>/giu,
    (_, quoted, single, bare, label) => {
      const href = decodeEntities(quoted ?? single ?? bare);
      if (!URL.canParse(href, baseUrl)) return label;
      const target = new URL(href, baseUrl);
      if (!['http:', 'https:'].includes(target.protocol)) return label;
      // Same width as the original opener, even for bounded table labels.
      return '[' + label + (previewLinks ? ']\0' : '](') + target.href.replace(/[()]/g, char => char === '(' ? '%28' : '%29') + ')';
    });
  body = closeImplicitTableTags(body);
  // Newlines used to indent the HTML are not row separators. Compact simple
  // rows as a unit; do not flatten nested tables, lists or preserved code.
  body = body.replace(/(<tr(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)(<\/tr\s*>)/giu, (whole, open, row, close) => {
    if (/<(?:table|tr|ol|ul)(?=[\s>])|\uE000/iu.test(row)) return whole;
    const cells = row.trim()
      .replace(/<\/(?:p|div)>\s*(?=<\/(?:th|td)>)/giu, '')
      .replace(/<\/(?:p|div)>|<br\s*\/?>/giu, '; ')
      .replace(/[\t\r\n]+/gu, ' ');
    return open + cells + close;
  });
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
  body = body.replace(/<li[^>]*>/giu, '\n- ');
  body = body.replace(/<h([1-6])[^>]*>/giu, (markup, level) => {
    const marker = headingTrace && markup.includes(headingOriginTag) ? headingOriginMarker :
      headingTrace?.boundary === 'heading' && markup.includes(boundaryOriginTag) ? boundaryOriginMarker : '';
    return `\n${marker}${'#'.repeat(Number(level))} `;
  });
  body = body.replace(/<\/(?:td|th)>/giu, ' | ');
  const text = decodeEntities(body.replace(/<[^>]+>/gu, ''))
    .replace(/[ \t\f\v\u00a0]+/gu, ' ')
    .replace(/ *\n */gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  const visiblePart = raw => visibleText(previewLinks ? previewLinks.restore(raw) : raw);
  if (!roleWitness)
    return visiblePart(text.replace(/\uE000(\d+)\uE001/gu, (_, i) => blocks[Number(i)] ?? ''));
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

/** Decode the handful of entities that actually show up in prose. */
export function decodeEntities(text) {
  return text
    .replace(/&(#x?[0-9a-f]+|\w+);/giu, (match, entity) => {
      if (entity.startsWith('#')) {
        const isHex = entity[1] === 'x' || entity[1] === 'X';
        const code = Number.parseInt(isHex ? entity.slice(2) : entity.slice(1), isHex ? 16 : 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      const named = {
        amp: '&',
        lt: '<',
        gt: '>',
        quot: '"',
        apos: "'",
        nbsp: ' ',
        ndash: '–',
        mdash: '—',
        hellip: '…',
        middot: '·',
        bull: '•',
        copy: '©',
        reg: '®',
        trade: '™',
        times: '×',
        divide: '÷',
        laquo: '«',
        raquo: '»',
        sbquo: '‚',
        bdquo: '„',
        prime: '′',
        Prime: '″',
        shy: '',
        thinsp: ' ',
        ensp: ' ',
        emsp: ' ',
        rsquo: '’',
        lsquo: '‘',
        ldquo: '“',
        rdquo: '”',
      };
      return named[entity.toLowerCase()] ?? match;
    })
    .replace(/\u00a0/gu, ' ');
}
