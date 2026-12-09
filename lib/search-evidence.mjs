// Describe the requested evidence to retrievers that accept a separate objective.
// The user's literal query (including operators, languages and negatives) is sent intact.
const firsthand =
  /first[- ]?(?:hand|person)|personal (?:experience|account)|retours personnels|discussion|témoignage|expériences?|亲历|亲身|讨论|体験談|Erfahrungsberichte|testimonios|relatos/i;
const primary =
  /\boffici(?:al|el|elle|elles|els)\b|\boficial(?:es)?\b|\boffizielle\w*|primary source|issuing authority|public health authority|original (?:paper|study|issue|publication)|官方|正式|原始|公式|الرسمية/i;
const release =
  /release(?:s| notes)?\b|changelog|stabili[sz]|announcement|versionshinweise|ankündigung|notas de la versión|发布|发行说明|リリース/i;
const research =
  /original papers?|original (?:research|studies)|paper[s]? (?:on|introducing)|原始论文|论文原文|原著論文|articles? originaux|artículos? originales?/i;
const namedForums = [
  [/\bhacker news\b/i, 'Hacker News', 'news.ycombinator.com'],
  [/\breddit\b/i, 'Reddit', 'reddit.com'],
  [/\bv2ex\b/i, 'V2EX', 'v2ex.com'],
];
// A negative source mention is not a request to search only that source.
const excludedSource =
  /(?:\b(?:not|avoid|except|exclude|excluding|outside|sans|hors|sin)\s+(?:(?:on|from|of|sur|de)\s+)?|(?:不要|排除|避开|不在)\s*(?:在|从)?\s*)(?:hacker news|reddit|v2ex|[a-z\d-]+(?:\.[a-z\d-]+)+)/i;
const forumNames = namedForums.map(([pattern]) => pattern.source).join('|');
const forumHosts = namedForums.map(([, , host]) => host.replaceAll('.', '\\.')).join('|');
const forumDomain = '(?:[a-z\\d-]+\\.)*(?:' + forumHosts + ')';
const forumMention = new RegExp('(?:\\b(?:' + forumHosts + ')\\b|' + forumNames + ')', 'giu');
const directSource = /(?:\b(?:on|sur|auf)\s+(?:the site\s+)?|\b(?:el sitio|no site)\s+|(?:在|从)\s*)([a-z\d-]+(?:\.[a-z\d-]+)+)\b/i;
const openForumTail = new RegExp(
  '(?:^|[，,；;。！？!?]|\\s[—–-])\\s*(?:但\\s*|but\\s+)?' +
  '(?:\\bnot\\s+(?:limited\\s+to|restricted\\s+to|confined\\s+to|just|only|exclusively)\\s+(?:(?:on|from|at)\\s+)?|' +
  '(?:不(?:局限|限(?:制)?)(?:[于於])?|不[只仅僅]|(?:不要|[别別])\\s*[只仅僅])\\s*(?:(?:在|[从從]|看|找|搜|用)\\s*){0,2})' +
  '(' + forumDomain + '|' + forumNames + ')\\s*[.!?。！？]*\\s*$', 'iu');
const quotes = /"[^"]+"|“[^”]+”|‘[^’]+’|「[^」]+」|『[^』]+』|《[^》]+》|`[^`]+`|(?<![\p{L}\p{N}])'[^']+'(?![\p{L}\p{N}])/gu;
const forumLabel = new RegExp('^(?:' + forumNames + '|' + forumDomain + ')$', 'iu');
const unmatchedQuote = /["“”‘「」『』《》`]|(?<![\p{L}\p{N}])['’]|['’](?![\p{L}\p{N}])/u;
const literalLanguage = /[摘节節][录錄]|原[话話]|引[用语語]|(?:[标標][题題]|正文)\s*(?:含|有|中)|(?:不(?:要|能|可|准|[该該])|[请請][勿别別])\s*(?:[说說写寫]|提)|\b(?:quote|verbatim|exact phrase|do not say|don't say)\b/iu;

function explicitlyOpenForums(query, [pattern, , host]) {
  // Check the original query, including quotations: the tail must contain
  // the sole known forum mention. An earlier name may be a real condition.
  if (/[\r\n]/u.test(query) || query.match(forumMention)?.length !== 1 || literalLanguage.test(query)) return false;
  // Do not interpret quoted prose as an opt-out. A quoted platform name
  // remains a valid target in e.g. 不限于「Reddit」.
  const prose = query.replace(quotes, quoted => {
    const name = quoted.slice(1, -1).trim();
    return forumLabel.test(name) ? ' ' + name + ' ' : '\\0';
  });
  const tail = openForumTail.exec(prose);
  if (!tail || unmatchedQuote.test(prose)) return false;
  const name = tail[1].toLowerCase();
  return name === host || name.endsWith('.' + host) || (!name.includes('.') && pattern.test(name));
}

// Infer only an unambiguous calendar month requested for a release. Older specifications
// and evergreen guides can correctly answer other kinds of dated questions.
const monthNames = [
  'january|janvier|januar|enero', 'february|février|februar|febrero', 'march|mars|märz|marzo',
  'april|avril|abril', 'may|mai|mayo', 'june|juin|juni|junio', 'july|juillet|juli|julio',
  'august|août|agosto', 'september|septembre|septiembre', 'october|octobre|oktober|octubre',
  'november|novembre|noviembre', 'december|décembre|dezember|diciembre',
];
const namedMonth = new RegExp('(?<![\\p{L}])(' + monthNames.join('|') + ')\\s+(?:de\\s+)?(20\\d{2})\\b','giu');
function releaseMonth(query) {
  const months = new Set();
  for (const match of query.matchAll(/\b(20\d{2})\s*(?:年\s*(1[0-2]|0?[1-9])\s*月|-(0[1-9]|1[0-2])\b)/gu))
    months.add(match[1] + '-' + (match[2] || match[3]).padStart(2, '0'));
  for (const match of query.toLowerCase().matchAll(namedMonth)) {
    const month = monthNames.findIndex(group => group.split('|').includes(match[1])) + 1;
    months.add(match[2] + '-' + String(month).padStart(2,'0'));
  }
  return months.size === 1 ? [...months][0] : undefined;
}

function sourceDomain(host, literal) {
  // In prose, library and source filenames such as Node.js are often the topic.
  return host && (literal || !/\.(?:[cm]?js|jsx|tsx)$/i.test(host)) &&
    /^(?=.{1,253}$)(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,63}$/i.test(host)
    ? host.replace(/^www\./, '') : undefined;
}

function siteOperator(query) {
  const explicit = [
    ...query.matchAll(/(?:^|\s)(-?)site:([a-z\d.-]+)(\/[^\s]*)?/gi),
  ];
  // Leave disjunctions, comparisons, negative operators and mixed-source requests to the retriever.
  const mixed =
    /\b(?:and|or|et|ou|und|oder|y|o)\s+(?:on\s+)?(?:[a-z\d-]+\.)+[a-z]{2,}\b/i.test(
      query,
    ) ||
    /\b(?:both|compare|versus|vs\.)\b|官方.{0,12}(?:和|与).{0,12}(?:讨论|亲历)/i.test(
      query,
    );
  const literal = explicit.length === 1 && !explicit[0][1] && !mixed ? explicit[0] : undefined;
  const domain = sourceDomain(literal?.[2].toLowerCase(), true);
  const selector = domain && literal[3];
  // A query or fragment selects one document/section, not a directory. Keep
  // the caller's exact serialization, including a slash inside an opaque value.
  const sourceLocator = selector && /[?#]/u.test(selector) ? selector : undefined;
  const sourcePath = sourceLocator ? undefined : selector?.replace(/\/+$/u, '');
  return { hasOperator: explicit.length > 0, mixed, domain, sourcePath, sourceLocator };
}

export function explicitSourceLocator(query) {
  return siteOperator(query).sourceLocator;
}

export function hasExplicitSiteOperator(query) {
  return siteOperator(query).hasOperator;
}

function hostnameToken(part) {
  let host;
  try {
    host = new URL('https://' + part).hostname;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return;
  }
  if (host.length <= 253 && host.split('.').every(label => label.length && label.length <= 63))
    return host;
}

function mentionsBareIdn(query, relatedHost) {
  for (const [part] of query.matchAll(/[\p{L}\p{M}\p{N}\p{Pd}]+(?:[.。][\p{L}\p{M}\p{N}\p{Pd}]+)+/gu)) {
    if (/^[\x00-\x7f。]+$/u.test(part)) continue;
    // A sentence stop after an otherwise ordinary IDN isn't part of it.
    for (const dotted of part.split('。')) {
      if (dotted.includes('.') && /(?:^|\.)xn--/u.test(hostnameToken(dotted) ?? '')) return true;
    }
    // An ideographic full stop is usually punctuation. Require corroborating
    // structure from the existing allow/deny domains before treating it as DNS.
    const host = part.includes('。') && hostnameToken(part);
    if (host && relatedHost(host)) return true;
  }
  return false;
}

export function allowsEquivalentSiteHint(query, relatedHost) {
  // A written host/URL or named forum could be a source requirement. Do
  // not interpret it, or stack another site on literal/quoted operators.
  // Compatibility folding is for this abstention guard only, never the
  // dispatched query or the parser's existing locator/exclusion semantics.
  const guard = query.normalize('NFKC');
  return !/\b(?:site|domain|host|url|inurl|related|link|cache)\s*:/iu.test(guard) &&
    !/https?:\/\/|\b(?:[a-z\d-]+[.。])+[a-z]{2,63}\b/iu.test(guard) &&
    !mentionsBareIdn(guard, relatedHost) &&
    !/\b(?:AND|OR|NOT)\b/u.test(guard) &&
    !siteOperator(guard).mixed && !namedForums.some(([pattern]) => pattern.test(guard));
}

export function evidenceRequest(query, profile, intent, structuredDomains = false) {
  const { hasOperator, mixed, domain: explicitDomain, sourcePath, sourceLocator } = siteOperator(query);
  const negativeSource = excludedSource.test(query);
  const requestedForums =
    firsthand.test(query) && !negativeSource
      ? namedForums.filter(([pattern]) => pattern.test(query))
      : [];
  const standards = [
    ...new Set(
      [...query.matchAll(/\bRFC[\s-]*(\d{3,5})\b/gi)].map((match) => match[1]),
    ),
  ];
  const issueAndRelease = Boolean(profile?.issue && release.test(query));
  const direct = directSource.exec(query)?.[1]?.toLowerCase();
  const requestedDomain = hasOperator || mixed || negativeSource ? explicitDomain :
    sourceDomain(direct ?? (requestedForums.length === 1 && !primary.test(query) ? requestedForums[0][2] : undefined));
  // Only cancel an otherwise implicit forum filter. Explicit domains,
  // already-open requests and mixed reference roles retain their existing
  // evidence objective, provider scope and eligibility for supplemental reads.
  const openForums = !hasOperator && !structuredDomains && !direct && !profile?.documents && !standards.length &&
    requestedForums.length === 1 && requestedDomain === requestedForums[0][2] &&
    explicitlyOpenForums(query, requestedForums[0]);
  const forums = openForums ? [] : requestedForums;
  const domain = openForums ? undefined : requestedDomain;
  const searchSite = !hasOperator
    ? (domain ??
      (standards.length > 1 && !mixed ? 'rfc-editor.org' : undefined))
    : undefined;
  const directRelease =
    /\brelease (?:notes|announcement|date|schedule)|\b(?:final|software|product) releases?\b|版本|正式发布|发行说明|リリース|versionshinweise/i.test(
      query,
    ) ||
    (release.test(query) &&
      /\d+\.\d+|\b(?:version|software|library|package|changelog|update|stabili[sz]ed)\b/i.test(
        query,
      ));
  const excludesPrimary =
    /(?:avoid|exclude|excluding|not|sans|sin|不要|排除)\s+(?:(?:the|an?)\s+)?(?:official|original|primary|官方|原始)/i.test(
      query,
    );
  const hints = [];
  if (forums.length)
    hints.push(
      'Find the original discussion threads or participants’ comments on ' +
        forums.map((f) => f[1]).join(' and ') +
        '. Prefer excerpts that contain the relevant experience.',
    );
  // A caller-selected evidence type is a preference for capable retrievers,
  // not an implicit site filter or a vote for every forum URL.
  if (intent === 'community' && !forums.length)
    hints.push(
      'Prefer on-topic discussion threads and first-hand accounts from participants. Follow the query’s exclusions and keep other requested sources.',
    );
  if (issueAndRelease)
    hints.push(
      'Include both the exact issue or pull request and independent project release documentation that establishes the version.',
    );
  if (research.test(query) && !excludesPrimary)
    hints.push(
      'Include an original paper for each work requested, using its authors or publisher. Prefer distinct works over repeated copies of one paper.',
    );
  if (standards.length)
    hints.push(
      'Include the issuing body’s document for each requested standard, with the section that answers the question.',
    );
  if (profile?.locale)
    hints.push(
      'Prefer the requested language and edition of the manual, with the specific section that answers the question.',
    );
  if (
    primary.test(query) &&
    !excludesPrimary &&
    !issueAndRelease &&
    !research.test(query)
  )
    hints.push(
      'Prefer the responsible institution’s original publication or dataset. Preserve requested dates, editions and jurisdiction.',
    );
  if (directRelease && !issueAndRelease)
    hints.push(
      'Distinguish final releases, previews and schedules. Include separately requested announcements and change notes when available.',
    );
  return {
    forums: forums.map((f) => f[2]),
    standards,
    // A dated news report can outrank the undated issuing body's record. When
    // the caller asks for the original authority, keep the source-first ordering.
    releaseMonth: directRelease && !primary.test(query) ? releaseMonth(query) : undefined,
    issueAndRelease,
    domain,
    sourcePath,
    sourceLocator,
    searchSite,
    objective: hints.length ? [query, ...hints].join('\n') : query,
  };
}

// Give a ranking preference only to the specific kinds of source the caller requested.
// Generic mentions in an article, a fake subdomain, and a forum's front page do not qualify.
export function sourceMatch(row, request) {
  if (!request || (!request.forums.length && !request.standards.length))
    return 0;
  const url = new URL(row.url);
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (
    request.forums.includes('news.ycombinator.com') &&
    host === 'news.ycombinator.com' &&
    url.pathname === '/item' &&
    /^\d+$/.test(url.searchParams.get('id') ?? '')
  )
    return 1;
  if (
    request.forums.includes('reddit.com') &&
    /^(?:old\.|new\.)?reddit\.com$/.test(host) &&
    /^\/r\/[^/]+\/comments\/[a-z\d]+(?:\/|$)/i.test(url.pathname)
  )
    return 1;
  if (
    request.forums.includes('v2ex.com') &&
    /^(?:[\w-]+\.)?v2ex\.com$/.test(host) &&
    /^\/t\/\d+\/?$/.test(url.pathname)
  )
    return 1;
  if (
    request.standards.length &&
    ['rfc-editor.org', 'datatracker.ietf.org', 'ietf.org'].includes(host)
  ) {
    const id = url.pathname.match(
      /^\/(?:rfc|info|doc(?:\/html)?|ietf-ftp\/rfc)\/rfc(\d+)(?:\.(?:html|pdf|txt))?\/?$/i,
    )?.[1];
    if (request.standards.includes(id)) return 1;
  }
  return 0;
}

export function matchesUrlScope(url, host, pathPrefix, locator) {
  if (url.hostname !== host && !url.hostname.endsWith('.' + host)) return false;
  if (locator) {
    // All candidate URLs are credential-free HTTP(S). Use the serialized tail:
    // URLSearchParams would decode or re-encode opaque selectors. An unrequested
    // fragment is only a jump within the same document.
    const tail = url.href.slice(url.origin.length);
    return (locator.includes('#') ? tail : tail.split('#', 1)[0]) === locator;
  }
  return !pathPrefix || url.pathname === pathPrefix || url.pathname.startsWith(pathPrefix + '/');
}

export function withinRequestedSource(row, request) {
  if (!request?.domain) return true;
  if (!matchesUrlScope(new URL(row.url), request.domain, request.sourcePath, request.sourceLocator))
    return false;
  return (
    !request.forums.includes(request.domain) ||
    Boolean(sourceMatch(row, request))
  );
}
