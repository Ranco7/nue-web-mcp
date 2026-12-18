import { queryTerms } from './query-terms.mjs';
export { queryTerms };
import { matchesUrlScope, sourceMatch } from './search-evidence.mjs';
import { documentMatch, referenceMatch } from './search-relevance.mjs';
import { attachDeferredEvidence, DEFER_GROUP_EVIDENCE, describeGroups, groupResults } from './result-identity.mjs';
export const ROUTES = {
  fact: ['exa', 'keenable'],
  community: ['exa', 'parallel', 'keenable'],
  developer: ['parallel', 'exa'],
  recent: ['parallel', 'keenable', 'exa'],
  research: ['exa', 'parallel', 'keenable', 'firecrawl'],
};

export function inferIntent(query, options) {
  if (options.intent) return options.intent;
  if (
    /深度研究|多跳|全面调查|系统综述|deep research|systematic review/i.test(
      query,
    )
  )
    return 'research';
  if (
    options.since ||
    options.until ||
    /最新|今天|本周|近况|recent|latest|breaking news/i.test(query)
  )
    return 'recent';
  if (/reddit|v2ex|hacker news|论坛|社区|亲历|实测|网友/i.test(query))
    return 'community';
  if (
    /github|issue|pull request|sdk|api\b|文档|开发者|报错|源码|swiftui|stack overflow/i.test(
      query,
    )
  )
    return 'developer';
  return 'fact';
}

const termThreshold = count => count ? Math.ceil(count * 0.3) : 0;
function matchingTerms(row, terms) {
  const text = (row.title + ' ' + (row.snippet ?? '') + ' ' + row.url).toLowerCase();
  let count = 0;
  for (const term of terms) if (text.includes(term)) count++;
  return count;
}

export function coverage(rows, query, limit, scoped, releaseSpecific=true) {
  const terms=queryTerms(query);
  const explicitVersions=value=>[...new Set([...value.toLowerCase().matchAll(
    /(?<![\p{L}\p{N}.])v?(\d{1,4}\.\d{1,4}\.\d{1,4})(?:[ -]?(rc|alpha|beta|a|b) ?(\d{1,3}))?(?![\p{L}\p{N}.])/gu)]
    .map(([,number,phase,revision])=>number+(phase??'')+(revision??'')))];
  const versions=releaseSpecific&&/\brelease[ds]?\b|changelog|发布|发行/iu.test(query)?explicitVersions(query):[];
  const releaseLookup=versions.length===1&&
    !/\b(?:versions?|releases?) (?:list|calendar|schedule|index|archive)\b|列表|日程|时间表/iu.test(query);
  const matches=rows.filter(row=>{
    if(releaseLookup){
      const path=new URL(row.url).pathname;
      // A chronological listing can contain all the words without
      // independently corroborating the requested release.
      if(/\/(?:blog\/year\/\d{4}|(?:[a-z-]+\/)?news\/\d{4}(?:\/\d{1,2})?)\/?$/iu.test(path)&&
         /(?:\b(?:posts|archives?)\b|归档)/iu.test(row.title))return false;
      const other=explicitVersions(row.title+' '+path);
      if(other.length&&!other.includes(versions[0]))return false;
    }
    return !terms.length || matchingTerms(row, terms) >= termThreshold(terms.length);
  });
  const domains = new Set(matches.map((r) => new URL(r.url).hostname));
  return {
    relevant: matches.length,
    domains: domains.size,
    sufficient:
      matches.length >= Math.min(limit, 3) &&
      domains.size >= Math.min(limit, scoped ? 1 : 2),
  };
}

// These observations describe the actual response. They never vote on routing,
// ranking, publisher authenticity or whether any passage answers the question.
export function withVisibleObservations(report, rows, query, scope = report.urlScope) {
  const next = { ...report, answerAssessment: 'not_assessed' };
  if (scope) {
    const { host, pathPrefix, locator } = scope;
    next.urlScope = { host, ...(locator ? { locator } : pathPrefix && { pathPrefix }),
      returnedMatches: rows.filter(r => r.url && matchesUrlScope(new URL(r.url), host, pathPrefix, locator)).length };
  }
  delete next.firstResultTermOverlap;
  const first = rows[0];
  if (report.returned.relevant < rows.length && first?.title && first.url) {
    const terms = queryTerms(query);
    const matched = matchingTerms(first, terms), required = termThreshold(terms.length);
    if (matched < required)
      next.firstResultTermOverlap = { matched, required, total: terms.length };
  }
  return next;
}

// Returned coverage describes the rows in this view, including restored or
// compacted excerpts. It does not reassess candidate selection or dispatch.
export function withReturnedCoverage(report, rows, query, fallbackLimit) {
  const limit = report.limit ?? fallbackLimit ?? report.selected.entities;
  return withVisibleObservations({ ...report, returned: {
    entities: rows.length,
    ...coverage(rows.filter(row => row.url && row.title), query ?? '', limit, report.scoped ?? false),
  } }, rows, query ?? '');
}

export function rankResults(
  batches,
  limit,
  diversify = false,
  localized = false,
  canonicalLinks = true,
  profile,
  evidence,
  evidenceQuery,
) {
  return rankGroups(groupResults(batches), limit, {
    diversify, localized, canonicalLinks, profile, evidence, evidenceQuery,
  });
}

export function rankGroups(groups, limit, {
  diversify = false, localized = false, canonicalLinks = true,
  profile, evidence, evidenceQuery, cleanLinks=false, preserveVisitId=false,
} = {}) {
  const localeMatch = (row) =>
    localized &&
    /\/(?:zh(?:[-_]hans|[-_]cn)?|chinese)(?:\/|$)/i.test(
      new URL(row.url).pathname,
    )
      ? 1
      : 0;
  const rows = describeGroups(groups, canonicalLinks, evidenceQuery ? DEFER_GROUP_EVIDENCE : undefined, cleanLinks, preserveVisitId);
  // Score once per candidate: the comparator may visit each row many times.
  // An exact documentation match can offset one provider vote. A date
  // can move a release roughly two positions in a single provider's list.
  const keys = rows.length > 1 && (profile || evidence || localized) ? new Map(rows.map(row => [row, {
    constraint: documentMatch(row, profile) + sourceMatch(row, evidence),
    locale: localeMatch(row),
    score: row.fusionScore + referenceMatch(row, profile) / 61 +
      (evidence?.releaseMonth && row.publishedAt?.slice(0, 7) === evidence.releaseMonth
        ? 2 / (62 * 63) : 0),
  }])) : undefined;
  const ranked = rows.sort(keys ? (a, b) => {
    const left = keys.get(a), right = keys.get(b);
    return right.constraint - left.constraint || right.locale - left.locale ||
      right.score - left.score || a.bestRank - b.bestRank;
  } : (a, b) => b.fusionScore - a.fusionScore || a.bestRank - b.bestRank);
  let ordered = ranked;
  if (diversify) {
    const chosen = [], deferred = [], counts = new Map();
    for (const row of ranked) {
      const host = new URL(row.url).hostname;
      const count = counts.get(host) ?? 0;
      counts.set(host, count + 1);
      (count >= 2 && !keys?.get(row).constraint && row.providers.length === 1
        ? deferred
        : chosen
      ).push(row);
    }
    ordered = [...chosen, ...deferred];
  }
  return {
    results: ordered
      .slice(0, limit)
      .map((item, i) => {
        const extra = evidenceQuery ? attachDeferredEvidence(item, evidenceQuery) : undefined;
        if (!extra) {
          const { bestRank, ...row } = item;
          return { ...row, rank: i + 1 };
        }
        const { bestRank, providers, sourceRanks, sourceScores, fusionScore, ...rest } = item;
        return {
          ...rest,
          evidence: extra,
          providers,
          sourceRanks,
          ...(sourceScores ? { sourceScores } : {}),
          fusionScore,
          rank: i + 1,
        };
      }),
    truncated: ranked.length > limit,
  };
}
