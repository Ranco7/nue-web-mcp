// Strong constraints for navigational queries. General web ranking stays with the retriever.
const localePatterns = [
  ['zh', /中文|简体|繁體|in Chinese/i],
  ['ja', /日本語|in Japanese/i],
  ['fr', /fran[çc]ais(?:e)?|in French/i],
  ['de', /auf Deutsch|in German/i],
  ['es', /en español|in Spanish/i],
  ['en', /英文|英語版|in English/i],
];
const documentation =
  /文档|手册|ドキュメント|マニュアル|\b(?:docs?|documentation|documentaci[oó]n|manual|manuel|handbuch)\b/i;
const comparisons = /\b(?:compare|comparison|versus|vs|alternatives?|tutorials?|examples?)\b|对比|比较|示例/iu;
const negatedDocs = /\b(?:not|avoid|exclude|excluding|without)\s+(?:(?:the|official)\s+)*(?:docs?|documentation|manual|mdn)\b|(?:不要|排除|避免)\s*(?:官方)?(?:文档|手册)/iu;
const documentPath =
  /(?:^docs?\.|\/(?:docs?|library|man(?:ual)?|reference)\/)/i;
const sourceFile = /\/(?:src|blob|raw|tree)\/.*\.(?:c|cc|cpp|h|hpp|go|java|js|py|rs|sgml|ts)(?:\.html?)?$/iu;
const generic = new Set([
  'documentation',
  'document',
  'docs',
  'manual',
  'manuel',
  'issue',
  'official',
  'github',
  'gitlab',
  'original',
  'find',
  'with',
  'about',
  'français',
  'the',
  'for',
]);

function titleWords(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

function referenceTitleWords(text, publisher) {
  return titleWords(text).split(' ').filter(word =>
    word.length >= 3 && word !== publisher && word !== 'and' && !generic.has(word));
}

// Comparisons and exclusions may name a manual without asking to navigate to it.
export function allowsReferencePreference(query) {
  return !comparisons.test(query) && !negatedDocs.test(query);
}

// A project number is local to its namespace. GitHub # may be a PR;
// GitLab uses # for issues and ! for merge requests.
function projectReference(query) {
  const refs = query.matchAll(/(?<![\w./-])(?:(github|gitlab)\s+|(?:https?:\/\/)?(github|gitlab)\.com\/)?([\w.-]+(?:\/[\w.-]+)+)(?:\s+(issues?|PR|pull requests?|MR|merge requests?)\s*[#!]?\s*|\s*([#!]))(\d+)\b/giu);
  let result;
  for (const [, named, hostname, project, label, marker, id] of refs) {
    const namedForge = (named ?? hostname)?.toLowerCase();
    if (marker === '!' && namedForge === 'github') return {};
    const forge = namedForge ?? (marker === '!' ? 'gitlab' : undefined);
    const kind = label ? (/^issue/iu.test(label) ? 'issue' : 'change') : marker === '!' ? 'change' : '#';
    const next = { repository: project.toLowerCase(), issue: id, issueForge: forge, issueKind: kind };
    if (result && (result.repository !== next.repository || result.issue !== id ||
        result.issueKind !== kind || (result.issueForge && forge && result.issueForge !== forge))) return {};
    result = { ...next, issueForge: forge ?? result?.issueForge };
  }
  return result ?? { issue: /\b(?:issues?|pull request|PR)\s*#?(\d+)\b/iu.exec(query)?.[1] };
}

export function retrievalProfile(query) {
  const target = projectReference(query);
  const { issue } = target;
  const navigation = allowsReferencePreference(query);
  const documents = navigation && documentation.test(query);
  const languages = localePatterns.filter(([, pattern]) => pattern.test(query));
  const language =
    documents && languages.length === 1
      ? languages[0][0]
      : undefined;
  // A bare status code or an incidental reference to MDN is insufficient.
  const statusCodes = query.match(/\b[1-5]\d{2}\b/gu) ?? [];
  const mdnStatus = navigation &&
    statusCodes.length === 1 && /\bmdn\b/iu.test(query) &&
    /\bhttp(?: status(?: code)?)?\s+([1-5]\d{2})\b/iu.exec(query)?.[1];
  const mdnReference = navigation &&
    /\bmdn\b/iu.test(query) && /\breference\b/iu.test(query);
  const namedPage = navigation &&
    /^\s*([a-z][a-z\d]{1,24})\s+(\S[^\n]+)$/iu.exec(query);
  if (!issue && !language && !documents && !mdnStatus && !mdnReference && !namedPage) return undefined;
  return {
    ...target,
    documents,
    mdnStatus,
    mdnReference,
    namedPage: namedPage ? { publisher: namedPage[1].toLowerCase(), words: titleWords(namedPage[2]) } : undefined,
    localizedMdn: Boolean(language && documents && /\bmdn\b/iu.test(query)),
    locale:
      language &&
      new RegExp('(?:^|[/.])' + language + '(?:[-_][a-z]+)?(?:[/.]|$)', 'i'),
    versions: query.match(/\b\d+\.\d+(?:\.\d+)?\b/g) ?? [],
    terms: new Set(
      (
        query
          .toLowerCase()
          .match(/[\p{Script=Latin}\d][\p{Script=Latin}\d_-]*/gu) ?? []
      ).filter(
        (term) => term.length >= 2 && /\p{L}/u.test(term) && !generic.has(term),
      ),
    ),
  };
}

export function documentMatch(row, profile) {
  if (!profile) return 0;
  if (profile.commandTarget?.matchesUrl(row.url)) return 1;
  const url = new URL(row.url);
  const path = url.pathname.toLowerCase();
  if (profile.issue && ['github.com', 'gitlab.com'].includes(url.hostname)) {
    const target = /^\/(.+?)(?:\/-)?\/(issues|pull|merge_requests)\/(\d+)\/?$/u.exec(path);
    const gitlab = url.hostname === 'gitlab.com';
    const type = profile.issueKind === 'change' ? (gitlab ? 'merge_requests' : 'pull') :
      (profile.issueKind === 'issue' || (gitlab && profile.issueKind === '#')) ? 'issues' : undefined;
    if (
      target?.[3] === profile.issue && (!type || target[2] === type) &&
      (!profile.issueForge || url.hostname === profile.issueForge + '.com') &&
      (profile.repository
        ? target[1] === profile.repository
        : profile.terms.has(target[1].split('/').at(-1)))
    )
      return 2;
  }
  const location = url.hostname + path;
  if (!profile.locale?.test(location) || !documentPath.test(location)) return 0;
  const tokens = location.split(/[^\p{L}\d]+/u);
  if (!tokens.some((term) => profile.terms.has(term))) return 0;
  // If a version is specified, allow the provider's order to stand for other editions.
  return !profile.versions.length ||
    profile.versions.some((v) => path.split('/').includes(v))
    ? 1
    : 0;
}


// Soft tie-break for explicit documentation lookups. Preserve strong source,
// version and locale constraints and let cross-provider agreement lead.
export function referenceMatch(row, profile) {
  if (!profile?.documents && !profile?.mdnStatus && !profile?.mdnReference && !profile?.namedPage) return 0;
  const url = new URL(row.url);
  const path = url.pathname.toLowerCase();
  const named = profile.namedPage;
  const namedHost = named && url.hostname.split('.').at(-2) === named.publisher;
  if (profile.documents && sourceFile.test(path)) return 0;
  if (profile.documents && named?.publisher === 'rust' && /\bstandard library\b/u.test(named.words) &&
      !profile.versions.length && url.hostname === 'doc.rust-lang.org' && path.startsWith('/std/')) {
    const item = /\/(struct|enum|trait)\.([a-z0-9_]+)\.html$/u.exec(path);
    if (item && [item[1], item[2]].every(word => named.words.split(' ').includes(word))) return 2;
  }
  if (namedHost) {
    const [pageTitle, siteTitle] = row.title.split(/\s+[-–—|]\s+/u, 2);
    if (!profile.versions.length && /\breference\b/u.test(named.words)) {
      const title = titleWords(pageTitle);
      if (title.endsWith(' reference') && title.split(' ').length >= 3 &&
          (' ' + named.words + ' ').includes(' ' + title + ' ')) return 1;
    }
    if (profile.documents && !profile.versions.length && path.split('/').length === 2) {
      const title = referenceTitleWords(pageTitle, named.publisher);
      if (title.length >= 2 && title.at(-1) === 'api' &&
          title.includes(path.slice(1).replace(/\.html?$/u, '')) &&
          (' ' + named.words + ' ').includes(' ' + title.join(' ') + ' ')) return 2;
    }
    if (siteTitle && titleWords(siteTitle).split(' ').includes(named.publisher)) {
      const title = titleWords(pageTitle);
      if (title.length >= 10 && title.includes(' ') &&
          (named.words === title || named.words.startsWith(title + ' '))) return 1;
    }
  }
  if (named && (!profile.versions.length || profile.versions.some(version => path.split('/').includes(version))) &&
      ((profile.documents && namedHost) || (profile.mdnReference && named.publisher === 'mdn' && url.hostname === 'developer.mozilla.org'))) {
    const [title] = row.title.split(/\s+[-–—|]\s+/u, 1);
    const words = referenceTitleWords(title, named.publisher);
    const query = ' ' + referenceTitleWords(named.words, named.publisher).join(' ') + ' ';
    if (words.length >= 2 && query.includes(' ' + words.slice(0, 2).join(' ') + ' ')) return 1;
  }
  if (profile.mdnStatus && url.hostname === 'developer.mozilla.org' &&
      /\/docs\/web\/http\/(?:reference\/)?status\/(\d{3})\/?$/u.exec(path)?.[1] === profile.mdnStatus)
    return 1;
  if (!profile.documents || !documentPath.test(url.hostname + path)) return 0;
  if (profile.versions.length && !profile.versions.some(version => path.split('/').includes(version)))
    return 0;
  if (profile.localizedMdn && url.hostname === 'developer.mozilla.org' && profile.locale.test(path)) {
    const slug = path.replace(/\/$/u, '').split('/').at(-1);
    const tokens = slug.split(/[^\p{L}\d]+/u);
    if (tokens.every(token => token.length >= 3 && profile.terms.has(token))) return 1;
  }
  const hostTokens = url.hostname.split(/[.-]/u);
  const pathTokens = path.split(/[^\p{L}\d_-]+/u);
  return hostTokens.some(token => token.length >= 3 && profile.terms.has(token)) &&
    pathTokens.some(token => token.length >= 3 && profile.terms.has(token)) ? 1 : 0;
}
