// Exact bibliographic lookups only. Explanations, comparisons, and full-text requests use web search.
import { getForText, VendorError } from './util.mjs';

const identifier =
  /(?:https?:\/\/(?:dx\.)?doi\.org\/|\bdoi\s*:?\s*)?(10\.\d{4,9}\/[\w./():;-]+)|\bRFC[ -]?(\d{3,5})\b/gi;
const words = new Set(
  'the a an of and for in is are what who wrote title authors author publication date year citation metadata bibliographic give show find get please lookup du de des et titre titres auteurs auteur le la del el y título autores autor'.split(
    ' ',
  ),
);

export function citationTarget(query) {
  const matches = [...query.matchAll(identifier)];
  if (matches.length !== 1) return;
  const [match] = matches;
  const request = (
    query.slice(0, match.index) +
    ' ' +
    query.slice(match.index + match[0].length)
  )
    .toLowerCase();
  if (/是什么|是什麼|とは/u.test(request) &&
      !/标题|標題|题名|作者|发表日期|出版年份|タイトル|著者/u.test(request)) return;
  const rest = request.replace(
      /(?:的|和|与|标题|题名|作者|发表日期|出版年份|请查找|请给出|请问|是什么|は|の|と|タイトル|著者)/gu,
      ' ',
    );
  if (
    !/^[\p{L}\s?,.:;!，。、：？「」]*$/u.test(rest) ||
    (rest.match(/\p{L}+/gu) ?? []).some((word) => !words.has(word))
  )
    return;
  if (
    /\b(?:what|who)\b/u.test(rest) &&
    !/\b(?:authors?|wrote|title|date|year|citation|metadata)\b/u.test(rest)
  )
    return;
  if (match[2]) return { type: 'rfc', id: match[2] };
  const id = match[1].toLowerCase().replace(/[.,;:]+$/u, '');
  if (id.length > 220 || id.includes('..') || id.endsWith('/')) return;
  return { type: 'doi', id, request };
}

// Unsigned books and proceedings can still answer an explicit request for one reported field.
function asksOnlyForTitleOrDate(request) {
  const label = request.trim().replace(/[\s?.!。？]+$/u, '');
  return /^(?:(?:what is|(?:please\s+)?(?:give|show|find|get|lookup))\s+)?(?:the\s+)?(?:title|(?:publication\s+)?(?:date|year))(?:\s+(?:of|for))?$/u.test(label) ||
    /^(?:(?:请问|请查找|请给出)\s*)?(?:的\s*)?(?:标题|题名|发表日期|出版年份)(?:\s*是什么)?$/u.test(label) ||
    /^(?:(?:le\s+)?titre|(?:el\s+)?título)(?:\s+de)?$/u.test(label) ||
    /^(?:の\s*)?タイトル$/u.test(label);
}

function invalid(message) {
  return new VendorError(message, {
    vendor: 'Citation registry',
    code: 'INVALID_RESPONSE',
  });
}

export async function searchCitation(_endpoint, query, _limit, signal) {
  const target = citationTarget(query);
  if (!target) return [];
  const rfc = target.type === 'rfc';
  const url = rfc
    ? 'https://www.rfc-editor.org/rfc/rfc' + target.id + '.json'
    : 'https://api.crossref.org/works/' + encodeURIComponent(target.id);
  let raw;
  try {
    raw = await getForText(
      url,
      { accept: 'application/json' },
      signal,
      'Citation registry',
    );
  } catch (error) {
    if (error instanceof VendorError && (error.status === 404 || error.status === 410))
      return [];
    // A registry can reject an automatically inferred identifier from a valid search query.
    if (error instanceof VendorError && error.code === 'BAD_REQUEST')
      throw invalid('Registry rejected this identifier');
    throw error;
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    throw invalid('Registry returned invalid JSON');
  }
  if (rfc) {
    if (
      record?.doc_id !== 'RFC' + target.id ||
      typeof record.title !== 'string' ||
      !record.title.trim() ||
      !Array.isArray(record.authors) ||
      !record.authors.some((n) => typeof n === 'string' && n.trim())
    )
      throw invalid('Incomplete RFC record');
    return [
      {
        url: 'https://www.rfc-editor.org/rfc/rfc' + target.id,
        title: record.title,
        snippet: [
          'RFC ' + target.id,
          record.title,
          record.authors.join(', '),
          record.pub_date,
          record.status,
        ]
          .filter(Boolean)
          .join(' · '),
      },
    ];
  }
  const work = record?.message;
  const title = work?.title?.[0];
  const authors = work?.author;
  if (
    typeof work?.DOI !== 'string' ||
    work.DOI.toLowerCase() !== target.id ||
    typeof title !== 'string' ||
    !title.trim() ||
    (authors !== undefined && !Array.isArray(authors))
  )
    throw invalid('Incomplete or mismatched DOI record');
  const names = (authors ?? [])
    .map(
      (author) =>
        author?.name ||
        [author?.given, author?.family].filter(Boolean).join(' '),
    )
    .filter(Boolean);
  if (!names.length && (authors?.length || !asksOnlyForTitleOrDate(target.request)))
    throw invalid(authors ? 'Missing author metadata' : 'Incomplete or mismatched DOI record');
  const date = work.published?.['date-parts']?.[0];
  if (/\b(?:date|year)\b|发表日期|出版年份/u.test(target.request) &&
      !(Array.isArray(date) && Number.isInteger(date[0])))
    throw invalid('Missing publication date');
  return [
    {
      url: 'https://doi.org/' + target.id,
      title,
      snippet: [
        title,
        names.join(', '),
        work['container-title']?.[0],
        Array.isArray(date) ? date.join('-') : '',
        target.id,
      ]
        .filter(Boolean)
        .join(' · '),
    },
  ];
}
