import { publisherHtmlHeading } from './local-html-heading.mjs';

// Project a single release heading only when the page structure, the entity,
// the requested property and its qualifiers all agree. It is not a "latest"
// resolver: a historical release page alone cannot establish currentness.
const roleName = name => typeof name === 'string' ? name.toLowerCase().replace(/[\s_-]+/gu, '') : '';
const releaseDateName = /^(?:releasedate|发布日期|发行日期)$/u;
const role = name => {
  const n = roleName(name);
  if (/^(?:version|versionnumber|releaseversion|版本号?|发布版本号?|发行版本号?)$/u.test(n)) return 'version';
  if (n === 'date' || releaseDateName.test(n)) return 'date';
};

const fieldRole = (key, definition) => {
  const kind = role(key);
  return kind && definition?.type === 'string' && (!definition.title || role(definition.title) === kind)
    ? kind : undefined;
};
export const canReadReleaseHeading = schema =>
  Object.entries(schema?.properties ?? {}).some(([key, definition]) => fieldRole(key, definition));

const neutralEn = new Set(('please extract find get read return provide give show report what is are the a an ' +
  'this document page from on in of its and with for heading title main release released version number date ' +
  'corresponding fields field stated listed').split(' '));
const neutralHan = /第一个标题|首个标题|发布日期|发行日期|版本号|版本|日期|这一页|这个|该页面|本文|本页|此页|该页|这页|页面|网页|标题|对应|提取|获取|找出|返回|给出|列出|发布|发行|字段|及其|请|从|在|上|中|的|和|与|及/gu;
const tokens = text => String(text ?? '').normalize('NFKC').toLowerCase()
  .replace(/\bfirst\s+(heading|title)\b/gu, '$1')
  .match(/[\p{Script=Han}]+|[^\p{Script=Han}\s\p{P}]+/gu) ?? [];

const calendarNote = /(?:[ \t]+\(YYYY-MM-DD\)|[ \t]*（YYYY-MM-DD）)[ \t]*$/u;
const releaseDateLabel = /^[ \t]*(?:(?:the[ \t]+)?release[ \t]+date|(?:(?:这一页|该页面|该页|这页|本页|此页)的?)?(?:发布|发行)日期)$/iu;
function headingDescription({ key, definition }) {
  const { description, format } = definition;
  if (format === 'date' && releaseDateName.test(roleName(key)) && typeof description === 'string' && !/[\r\n]/u.test(description)) {
    // The explicit release-date label and schema already identify the value.
    // A plain format note is redundant; dates for a page or an update are not.
    const label = description.replace(calendarNote, '');
    if (releaseDateLabel.test(label)) return label;
  }
  return description;
}

// Do not pair a version on one line with a page-updated date elsewhere.
const release = /^([a-z][a-z0-9]{0,62})[ \t]+release[ \t]+(\d+(?:\.\d+){1,3}(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?)(?:[ \t]+on[ \t]+(\d{4}-\d{2}-\d{2}))?$/iu;
function parseRelease(raw) {
  if (!raw || raw.length > 240) return;
  const parsed = release.exec(raw);
  if (!parsed || !parsed[3]) return parsed;
  const date = new Date(parsed[3] + 'T00:00:00Z');
  if (Number.isFinite(+date) && date.toISOString().slice(0, 10) === parsed[3]) return parsed;
}

function publisherMarkdownHeading(body) {
  let selected, fence;
  const structure = /^ {0,3}(?:(\x60{3,}|~{3,})([^\r\n]*)|(#{1,6})[ \t]+([^\r\n]+)|(={2,}|-{2,})[ \t]*)\r?$/gmu;
  for (const m of body.matchAll(structure)) {
    if (m[1]) {
      if (!fence) fence = m[1];
      else if (m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    if (!m[3]) return;
    const parsed = parseRelease(m[4].trim().replace(/[ \t]+#+$/u, ''));
    if (selected) {
      if (m[3].length <= selected.level || parsed) return;
      continue;
    }
    // Only unindented, top-level ATX headings outside HTML blocks/fences.
    if (!parsed || m[0][0] !== '#' || /<(?:[!?]|\/?[a-z][\w-]*(?=[\s/>]))/iu.test(body.slice(0, m.index))) return;
    selected = { level: m[3].length, parsed, at: m.index, quote: m[0].trimEnd() };
  }
  return selected;
}

export function localReleaseHeading(body, args, specs, source) {
  if (!source || !body || body.length > 512 * 1024) return;
  const interested = specs.flatMap(spec => {
    const kind = fieldRole(spec.key, spec.definition);
    return kind ? [{ spec, kind }] : [];
  });
  if (!interested.length) return;
  const heading = source.mediaType === 'text/html' ? publisherHtmlHeading(source, body, parseRelease) :
    /^(?:text\/markdown|text\/x-markdown)$/u.test(source.mediaType) ? publisherMarkdownHeading(body) : undefined;
  if (!heading) return;
  const { parsed, at, quote } = heading;
  const product = parsed[1].toLowerCase();
  const named = tokens(args.prompt);
  if (!new URL(source.url).hostname.toLowerCase().split('.').includes(product) &&
      (neutralEn.has(product) || !named.includes(product))) return;
  const neutral = token => token === product || neutralEn.has(token) ||
    (/^\p{Script=Han}/u.test(token) && !token.replace(neutralHan, ''));
  if (![...named, ...tokens(args.schema.title), ...tokens(args.schema.description)].every(neutral)) return;
  const values = interested.filter(({ spec, kind }) => {
    // The property key identifies its role, but neutral prose can still
    // explicitly name the other role ("the release date" for a version).
    // Do not use this heading for opposite or mixed descriptions.
    const opposite = kind === 'version' ? /^(?:date)$|日期/u : /^(?:version)$|版本/u;
    return tokens(headingDescription(spec)).every(word => neutral(word) && !opposite.test(word));
  }).flatMap(({ spec, kind }) => {
    const raw = kind === 'version' ? parsed[2] : parsed[3];
    return raw ? [[spec, raw]] : [];
  });
  return { at, quote, values };
}
