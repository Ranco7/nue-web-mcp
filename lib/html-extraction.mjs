import { oneLine } from './util.mjs';
import { visibleHtml, visibleText } from './reader-quality.mjs';

/** Strip tags that never carry prose. */
const DROP_ELEMENTS =
  /<(script|style|noscript|template|svg|canvas|iframe|object|embed|nav|footer|header|form)\b[^>]*>[\s\S]*?<\/\1>/giu;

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

// Annotate explicit table-local headers and supported scoped tables. Keep
// the original row and decline associations for ambiguous structures.
function annotateTableHeaders(html, allowScoped) {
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
      const explicit = /\bheaders\s*=/iu.test(body);
      const scoped = allowScoped && /\bscope\s*=\s*["']?(?:colgroup|rowgroup)(?=[\s"'/>])/iu.test(body);
      if (body.length > 65000 || !explicit && !scoped ||
          /<(?:table|ol|ul)(?=[\s>])|\uE000/iu.test(body)) return whole;
      const tags = /<\/?[a-z][\w:-]*(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/giu;
      if ([...body.matchAll(tags)].some(([tag]) => /["'][^"']*<[\/a-z]/iu.test(tag))) return whole;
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
      return cursor ? open + out + body.slice(cursor) + close : whole;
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

function* elementAttributes(html, name) {
  const markup = /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noscript)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)|<(\/?)([a-z][\w:-]*)(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/giu;
  const attributes = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  let templates = 0;
  for (const [, , slash, tag, raw] of html.matchAll(markup)) {
    const tagName = tag?.toLowerCase();
    if (tagName === 'template') templates = slash ? Math.max(0, templates - 1) : templates + 1;
    if (slash || templates || tagName !== name) continue;
    const props = new Map();
    for (const [, key, double, single, bare] of raw.matchAll(attributes)) {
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

/**
 * Extract readable text from an HTML document.
 *
 * Retains Markdown links, tables, and code for downstream evidence lookup.
 * Hosted readers can handle pages that require rendering or more robust extraction.
 *
 * @param {string} html - raw HTML.
 * @returns {{ text: string, title: string }}
 */
export function htmlToText(html, pageUrl, baseUrl = documentBase(html, pageUrl)) {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html);
  const title = titleMatch === null ? '' : decodeEntities(oneLine(titleMatch[1]));

  let body = html;
  const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/iu.exec(html);
  if (bodyMatch !== null) body = bodyMatch[1];
  body = body.replace(/<!--[\s\S]*?-->/gu, ' ');
  // Close omitted cells before visibility filtering: a hidden <th> without
  // its optional end tag must not swallow adjacent visible rows. Mask <pre>
  // first for this pass; example markup is not part of the table model.
  body = body.replace(DROP_ELEMENTS, ' ');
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
  // Documentation sometimes places the actual rendered example inside an
  // aside. Keep explicitly labelled structured examples; ordinary sidebar
  // prose and promos are still excluded, and hidden content is already gone.
  body = body.replace(/<aside(?=[\s>])((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/aside\s*>/giu, (_, attributes, content) => {
    const label = [...attributes.matchAll(/(?:^|\s)(?:class|id|aria-label)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu)]
      .map(([, a,b,c]) => a ?? b ?? c).join(' ');
    const example = /(?:^|[^\p{L}\p{N}])examples?(?=$|[^\p{L}\p{N}])/iu.test(label);
    return example && /<(?:table|pre)(?=[\s>])/iu.test(content) ? '\n' + content + '\n' : ' ';
  });

  // A documentation site often embeds its article alongside navigation divs.
  // Keep a section containing several substantial articles intact.
  const lengthOf = (html) => html.replace(/<[^>]+>/gu, '').replace(/\s+/gu, ' ').trim().length;
  const regions = (html, tag) => [...html.matchAll(new RegExp('<' + tag + '\\b[^>]*>([\\s\\S]*?)</' + tag + '\\s*>', 'giu'))]
    .map(match => ({ html: match[1], size: lengthOf(match[1]) }));
  const main = regions(body, 'main').filter(x => x.size >= 280).sort((a, b) => b.size - a.size)[0];
  const articles = regions(main?.html ?? body, 'article').filter(x => x.size >= 280);
  const article = articles.length === 1 ? articles[0] : undefined;
  if (article && (!main || (
    article.size >= main.size * 0.6 && /<h[1-2]\b/iu.test(article.html)
  ))) body = article.html;
  else if (main) body = main.html;

  // Mask code before normalizing prose; keep spaces, line breaks and entities.
  const blocks = [];
  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/giu, (_, raw) => {
    const code = decodeEntities(raw.replace(/<br\s*\/?>/giu, '\n').replace(/<[^>]+>/gu, ''));
    let longest = 2;
    for (const match of code.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
    const fence = '`'.repeat(longest + 1);
    const marker = `\uE000${blocks.length}\uE001`;
    blocks.push(`${fence}\n${code.replace(/\n$/u, '')}\n${fence}`);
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
        return open + attributes + '>' + content + fragment + close;
      }
      if (/(?:^|\s)href\s*=/iu.test(anchor)) return whole;
      const id = fragmentAttribute(anchor, /(?:^|\s)(?:name|id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu);
      const fragment = fragmentLink(id);
      return fragment ? '\n' + fragment + '\n' : whole;
    });
  body = body.replace(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>((?:(?!<\/?a(?=[\s>]))[\s\S])*?)<\/a\s*>/giu,
    (_, quoted, single, bare, label) => {
      const href = decodeEntities(quoted ?? single ?? bare);
      if (!URL.canParse(href, baseUrl)) return label;
      const target = new URL(href, baseUrl);
      if (!['http:', 'https:'].includes(target.protocol)) return label;
      return '[' + label + '](' + target.href.replace(/[()]/g, char => char === '(' ? '%28' : '%29') + ')';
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
  body = annotateTableHeaders(body, allowScoped);
  body = body.replace(/<\/(?:p|div|li|tr|caption|h[1-6]|section|article|blockquote)>/giu, '\n');
  body = body.replace(/<br\s*\/?>/giu, '\n');
  body = body.replace(/<li[^>]*>/giu, '\n- ');
  body = body.replace(/<h([1-6])[^>]*>/giu, (_, level) => `\n${'#'.repeat(Number(level))} `);
  body = body.replace(/<\/(?:td|th)>/giu, ' | ');
  const text = decodeEntities(body.replace(/<[^>]+>/gu, ''))
    .replace(/[ \t\f\v\u00a0]+/gu, ' ')
    .replace(/ *\n */gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
    .replace(/\uE000(\d+)\uE001/gu, (_, i) => blocks[Number(i)] ?? '');
  return { text:visibleText(text), title:visibleText(title) };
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
