import { snippetOrigin, upstreamExcerpt, upstreamSearchUrls } from './search-excerpts.mjs';
import { complementaryEvidence } from './structured-excerpts.mjs';
import { applyPublicationReports, publicationReport } from './publication-dates.mjs';
const v2exHosts = /^(?:(?:www|global|cn|hk|origin|us|jp)\.)?v2ex\.(?:com|co)$/i;
const appleForums =
  /^(?:developer\.apple\.com|forums\.developer\.apple\.com|developer-mdn\.apple\.com)$/i;

export function isV2exTopic(url) {
  return v2exHosts.test(url.hostname) && /^\/t\/\d+\/?$/.test(url.pathname);
}

const trackingName=/^(utm_.+|fbclid|gclid|msclkid|srsltid|__cf_chl_(?:rt_)?tk|mc_(?:cid|eid))$/i;
function signed(url) {
  return [...url.searchParams.keys()].some(k=>/^(?:x-amz-.+|x-goog-.+|sig(?:nature)?|token|access_token|auth|key-pair-id|policy|expires|hmac|jwt|signaturevalue)$/iu.test(k));
}
export const generatedSearchCitation = Symbol('canonical search citation absent from provider inputs');
export const DEFER_GROUP_EVIDENCE = Symbol('defer complementary evidence until after ranking slice');
const groupEvidenceContext = Symbol('group complementary evidence context');

function cleanTracking(value, stripVisitId) {
  const q=value.indexOf('?'), h=value.indexOf('#');
  if(q<0||(h>=0&&h<q))return value;
  const url=new URL(value);
  if(signed(url))return value;
  // Reuse the names, not a global query rewrite. Untouched pieces retain
  // their exact spelling, order and percent encoding.
  const tail=h<0?'':value.slice(h);
  const parts=value.slice(q+1,h<0?value.length:h).split('&');
  const kept=parts.filter(part=>{
    let key, val;
    if (!part.includes('%') && !part.includes('+')) {
      const eq = part.indexOf('=');
      if (eq < 0) { key = part; val = ''; }
      else { key = part.slice(0, eq); val = part.slice(eq + 1); }
    } else {
      const p=new URLSearchParams(part);
      [key,val]=p.entries().next().value??[];
    }
    if(!key)return true;
    // Roistat documents a numeric, case-sensitive cross-domain visit identifier.
    if(stripVisitId && key === 'roistat_visit' && /^\d+$/u.test(val))return false;
    if(trackingName.test(key))return false;
    if(!/^(?:academic\.oup\.com|www\.tandfonline\.com|tandfonline\.com|onlinelibrary\.wiley\.com)$/iu.test(url.hostname))return true;
    if(!/^\/(?:[^/]+\/article\/|doi\/)/u.test(url.pathname))return true;
    return !(/^(?:error|cookieError)$/iu.test(key)&&/^(?:cookies?_not_(?:enabled|supported)|cookies?_disabled)$/iu.test(val));
  });
  return kept.length===parts.length?value:value.slice(0,q)+(kept.length?'?'+kept.join('&'):'')+tail;
}
export function cleanDisplayUrl(value) {
  return cleanTracking(value, true);
}
function normalizedDoi(value) {
  if(typeof value!=='string'||value.length>300)return;
  let id=value.trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/iu,'');
  try{id=decodeURIComponent(id);}catch{return;}
  return /^10\.\d{4,9}\/[a-z\d._():;/-]+$/iu.test(id)?id.toLowerCase():undefined;
}

function identityUrl(value, preserveVisitId) {
  const cleaned = cleanTracking(value, !preserveVisitId);
  const url = new URL(cleaned);
  if(signed(url))return {url,official:false};
  if (url.search) {
    for (const name of [...url.searchParams.keys()]) {
      if (trackingName.test(name))
        url.searchParams.delete(name);
    }
  }
  if (url.hostname === 'forums.macrumors.com' && /^\/threads\/[^/]*\.\d+(?:\/page-\d+)?\/?$/.test(url.pathname)) {
    url.pathname = url.pathname.replace(/\/$/, '').replace(/(\.\d+)$/, '$1/');
    for (const name of ['_xfResponseType', '_xfWithData', '_xfRequestUri', '_xfToken', '_xf']) url.searchParams.delete(name);
    if (url.searchParams.get('page') === '1') url.searchParams.delete('page');
    if (url.searchParams.get('view') === 'reaction_score') url.searchParams.delete('view');
    // A thread permalink can carry a jump to a specific post. Keep that
    // citation on the result while counting the discussion once per page.
    if (/^\d+$/.test(url.searchParams.get('post') ?? '')) url.searchParams.delete('post');
    if (/^#post-\d+$/.test(url.hash)) url.hash = '';
  }
  if (url.hostname === 'sechub.in') url.pathname = url.pathname.replace(/^\/go\/(\d+)\/?$/, '/view/$1');
  // Git's current English manpages are published with and without .html.
  // Versioned and translated manpages have additional path segments.
  if (url.hostname === 'git-scm.com' && /^\/docs\/git-[a-z0-9-]+\.html$/u.test(url.pathname))
    url.pathname = url.pathname.slice(0, -5);
  if (url.hostname === 'developer.mozilla.org') {
    url.pathname = url.pathname.replace(/^\/fr-FR\/docs\//iu, '/fr/docs/');
    if (/^\/en-US\/docs\/Web\/HTTP\/(?:Reference\/)?Status\/[1-5]\d{2}\/?$/u.test(url.pathname))
      url.pathname = url.pathname.replace(/\/HTTP\/(?:Reference\/)?Status\//u, '/HTTP/Reference/Status/').replace(/\/$/u, '');
    url.pathname = url.pathname.replace(
      /^(\/[a-z]{2}(?:-[a-z]{2})?)\/docs\/Web\/CSS\/(?:Reference\/Properties\/)?(display|flex)\/?$/iu,
      (_, locale, property) => locale + '/docs/Web/CSS/Reference/Properties/' + property.toLowerCase(),
    );
  }
  if (['w3.org', 'www.w3.org'].includes(url.hostname) && /^\/WAI(?:\/|$)/u.test(url.pathname)) {
    url.hostname = 'www.w3.org';
    url.pathname = url.pathname.replace(/\/$/u, '');
  }
  // These Archives URLs redirect to the www host. Match the document even
  // when providers use different display titles for its two URLs.
  if (url.hostname === 'archives.gov' && !url.port && /^\/founding-docs(?:\/|$)/u.test(url.pathname))
    url.hostname = 'www.archives.gov';
  if (url.hostname === 'postgresql.org' && !url.port && /^\/docs(?:\/|$)/u.test(url.pathname))
    url.hostname = 'www.postgresql.org';
  if (url.hostname === 'kubernetes.io' && !url.port && url.pathname.startsWith('/docs/reference/kubectl/generated/'))
    url.pathname = url.pathname.replace(/\/$/u, '');
  // NIST publishes the same CODATA records at a CGI selector and a static
  // page. Treat only the verified selectors as aliases and retain fragments.
  if (url.hostname === 'physics.nist.gov' && !url.port && url.pathname === '/cgi-bin/cuu/Value' && ['?c', '?h'].includes(url.search)) {
    url.pathname = '/cuu/Constants/Value/' + url.search.slice(1) + '.html';
    url.search = '';
  }
  if (url.hostname === 'datatracker.ietf.org' && !url.port && /^\/doc\/html\/rfc\d+\.(?:html|txt)$/iu.test(url.pathname))
    url.pathname = url.pathname.slice(0, url.pathname.lastIndexOf('.'));
  if (url.search) url.searchParams.sort();
  let official = false;
  if (isV2exTopic(url)) {
    url.hostname = 'www.v2ex.com';
    official = true;
  } else if (
    appleForums.test(url.hostname) &&
    /^\/forums\/thread\/\d+\/?$/.test(url.pathname)
  ) {
    url.hostname = 'developer.apple.com';
    official = true;
  }
  if (official) {
    url.protocol = 'https:';
    url.pathname = url.pathname.replace(/\/$/, '');
    if (/^#(?:reply\d*|post-?\d+)$/i.test(url.hash)) url.hash = '';
  }
  return { url, official };
}

function shingles(text) {
  const tokens = text.match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu);
  const set = new Set();
  if (!tokens || tokens.length < 5) return set;
  for (let i = 4; i < tokens.length; i++)
    set.add(tokens[i - 4] + ' ' + tokens[i - 3] + ' ' + tokens[i - 2] + ' ' + tokens[i - 1] + ' ' + tokens[i]);
  return set;
}

const rfcPaths = {
  'rfc-editor.org': /^\/(?:info|rfc)\/rfc(\d+)(?:\.(?:html|txt|pdf))?\/?$/i,
  'datatracker.ietf.org': /^\/doc\/(?:html\/)?rfc(\d+)\/?$/i,
  'ietf.org': /^\/(?:ietf-ftp\/)?rfc\/rfc(\d+)(?:\.(?:html|txt|pdf))?\/?$/i,
  'httpwg.org': /^\/specs\/rfc(\d+)\.html$/i,
};

// Alternate representations of a named publication. Keep versioned preprints distinct.
function publicationKey(url) {
  const host = url.hostname.replace(/^www\./, '');
  if(!url.hash&&host==='journals.plos.org'&&/^\/plos[a-z]+\/article$/u.test(url.pathname)&&
     [...url.searchParams.keys()].join(',')==='id'){
    const id=normalizedDoi(url.searchParams.get('id'));
    if(id?.startsWith('10.1371/journal.'))return 'doi:'+id;
  }
  if (url.hash || (url.search && !(host === 'rfc-editor.org' && url.search === '?format=pdf'))) return undefined;
  if (host === 'arxiv.org') {
    const id = /^\/(?:abs|html|pdf)\/((?:[a-z.-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?)(?:\.pdf)?\/?$/i.exec(url.pathname);
    if (id) return 'arxiv:' + id[1];
  }
  const rfc = Object.hasOwn(rfcPaths, host) && rfcPaths[host].exec(url.pathname);
  if (rfc) return 'rfc:' + rfc[1].replace(/^0+(?=\d)/u, '');
  // Resolve only known publication URL templates. Supplementary files and cited DOIs
  // in arbitrary URL paths are distinct documents.
  let doi;
  if (host === 'doi.org' || host === 'dx.doi.org') doi = url.pathname.slice(1);
  else if (['dl.acm.org','onlinelibrary.wiley.com','journals.sagepub.com','tandfonline.com','pubs.acs.org'].includes(host))
    doi = url.pathname.match(/^\/doi\/(?:pdf\/|epdf\/|full\/|abs\/)?(10\.\d{4,9}\/[^/]+)\/?$/i)?.[1];
  else if (host === 'link.springer.com')
    doi = url.pathname.match(/^\/(?:article|chapter)\/(10\.\d{4,9}\/[^/]+)\/?$/i)?.[1];
  const id=normalizedDoi(doi);
  if(id)return 'doi:'+id;
}

// An actual publication URL, without provider-supplied title/canonical/DOI hints.
// An alternate service at a non-default port cannot establish this identity.
export function provenPublicationAddress(value) {
  const { url } = identityUrl(value, false);
  if (url.protocol === 'https:' && !url.port) return publicationKey(url);
}

// A release announcement can be syndicated to the project's blog, forum
// and mailing list. A version match alone is never evidence of duplication.
function releaseRepresentation(url, label) {
  if(url.hash||url.search||!/(?:released|release announcement|now available|has been released|发行|发布)/iu.test(label))return;
  const m=/\b([\p{L}][\p{L}\d.-]{1,40}) +v?(\d{1,4}(?:\.\d{1,4}){0,3})(?:[ -]?(rc|alpha|beta|a|b) ?(\d{1,3}))?(?![\p{L}\p{N}.])/iu.exec(label);
  if(!m)return;
  const [,product,version,phase='',number='']=m;
  const path=url.pathname.replace(/\/$/u,'');
  let role;
  if(/\/(?:pipermail\/[^/]+\/\d{4}-[^/]+\/\d+\.html|message-id\/[^/]+|archives\/list\/[^/]+\/thread\/[^/]+)$/iu.test(path))role='mail';
  else if(/^\/t\/[^/]+\/\d+(?:\/1)?$/u.test(path))role='forum';
  else if(/\/(?:\d{4}\/\d{1,2}(?:\/\d{1,2})?\/[^/]+|blog\/announcements\/[^/]+|about\/news\/[^/]+)$/iu.test(path))role='article';
  if(!role)return;
  return {role,key:[product.toLowerCase(),version,phase.toLowerCase(),number].join('/')};
}
function stripQuoteMarkup(text){
  return text.normalize('NFKC').toLowerCase()
    .replace(/\]\(https?:\/\/[^)\n]+\)/gu,'] ')
    .replace(/https?:\/\/[^\s<>\])]+/gu,' ')
    .replace(/^\s*(?:[-|]+\s*)?\[(?:previous|next) (?:message|thread)[^\n]*/gmu,' ');
}
const releaseLocalePath=/^\/[a-z]{2}(?:-[a-z]{2,4})?(\/blog\/release\/v?\d+(?:\.\d+){1,3}(?:[-.][\w.-]+)?\/?)$/iu;
export function potentiallySyndicated(groups){
  return groups.some(items=>items.some(x=>x.identity.release||releaseLocalePath.test(x.identity.url.pathname)));
}
function localizedSibling(a,b){
  if(a.url.hostname!==b.url.hostname||a.title.length<12||a.title!==b.title||
    a.url.search||b.url.search||a.url.hash||b.url.hash)return false;
  const aa=releaseLocalePath.exec(a.url.pathname),bb=releaseLocalePath.exec(b.url.pathname);
  return !!aa&&!!bb&&aa[1]===bb[1]&&a.url.pathname!==b.url.pathname;
}
function syndicated(a,b){
  const release=a.release&&b.release&&a.release.key===b.release.key&&
    (a.release.role!=='article'||b.release.role!=='article');
  const locale=localizedSibling(a,b);
  if(!release&&!locale)return false;
  const aa=a.syndicationContent,bb=b.syndicationContent;
  const small=Math.min(aa.size,bb.size);
  if(small<45)return false;
  let shared=0;
  const [from,other]=aa.size<=bb.size?[aa,bb]:[bb,aa];
  for(const item of from)if(other.has(item))shared++;
  return shared>=(locale?44:48)&&shared/small>=(locale?0.88:0.58);
}

// Canonical links may be editorial redirects to a preferred language or
// edition. Explicitly different versions of the same reference need their
// own evidence even if a provider supplies a common canonical target.
function referenceEdition(url) {
  const parts = url.pathname.split('/').filter(Boolean);
  const at = parts.findIndex(p=>/^(?:docs?|documentation|library|manual|reference)$/iu.test(p));
  if (at<0) return;
  const versionAt=parts.findIndex((p,i)=>i<=at+1 && /^v?[1-9]\d{0,2}(?:\.\d{1,3}){0,3}(?:(?:a|b|rc)\d+)?$/iu.test(p));
  const locale=at>0 && /^[a-z]{2}(?:-[a-z]{2,4}){0,2}$/iu.test(parts[0]) ? parts[0].toLowerCase() : undefined;
  if(versionAt<0&&!locale)return;
  const version=versionAt>=0 ? parts[versionAt].toLowerCase().replace(/^v/u,'') : undefined;
  const path=parts.map((p,i)=>i===versionAt?'@version':i===0&&locale?'@locale':p).join('/');
  return {path,version,locale};
}

export function pageIdentity(row, preserveVisitId = false) {
  const { url, official } = identityUrl(row.url, preserveVisitId);
  const hint =
    typeof row.canonicalUrl === 'string' &&
    URL.canParse(row.canonicalUrl, row.url) &&
    new URL(row.canonicalUrl, row.url);
  const canonical =
    hint && /^https?:$/.test(hint.protocol) && !hint.username && !hint.password
      ? identityUrl(hint.href, preserveVisitId).url.href
      : undefined;
  let label = row.title.normalize('NFKC').trim();
  if (url.hostname === 'sechub.in') label = label.replace(/^\[[^\]]{1,40}\]\s*/, '');
  label = label.replace(/\s+(?:-|\|)\s+(?:V2EX|Apple Developer Forums|MacRumors Forums|SecHub)\s*$/i, '');
  const lowerLabel = label.toLowerCase();
  const text = row.matchText || row.snippet || '';
  let content, syndicationContent;
  return {
    url,
    official,
    publication: publicationKey(url),
    edition: referenceEdition(url),
    reportedDoi: /(?:suppl(?:ement)?|appendix|correction|erratum|retraction)/iu.test(url.pathname+' '+lowerLabel)
      || url.search || url.hash || signed(url) ? undefined : normalizedDoi(row.structuredDoi),
    canonical,
    release:releaseRepresentation(url,lowerLabel),
    get syndicationContent(){return syndicationContent??=shingles(stripQuoteMarkup((row.syndicationText||text).slice(0,3200)));},
    title: lowerLabel.replace(/[^\p{L}\p{N}]/gu, ''),
    forumLabel: /Apple Developer Forums\s*$/i.test(row.title),
    day: row.publishedAt?.match(/^\d{4}-\d{2}-\d{2}/)?.[0],
    get content() {
      // Only cross-host pages with matching titles need a body comparison.
      // Strip the repeated title so it does not count as overlapping body text.
      return (content ??= shingles(
        text.normalize('NFKC').toLowerCase()
          .replaceAll(lowerLabel, ' '),
      ));
    },
  };
}

// Keep meaningful parameters, fragments and path case. An ordinary web
// address variant is insufficient evidence of a different document.
function conventionalAddress(a,b) {
  return a.host.replace(/^www\./, '') === b.host.replace(/^www\./, '') &&
    a.pathname.replace(/\/$/, '') === b.pathname.replace(/\/$/, '') &&
    a.search === b.search && a.hash === b.hash;
}

export function samePage(a, b, detectSyndication=true) {
  if (a.url.href === b.url.href) return true;
  if (a.publication && b.publication) return a.publication === b.publication;
  if(a.edition && b.edition && a.edition.path===b.edition.path &&
     ((a.edition.version && b.edition.version && a.edition.version!==b.edition.version) ||
      (a.edition.locale && b.edition.locale && a.edition.locale!==b.edition.locale)))return false;
  // A DOI on a repository record is useful only if a resolver or recognised
  // publisher independently anchors that DOI, and the titles agree.
  const hintA=a.reportedDoi&&'doi:'+a.reportedDoi,hintB=b.reportedDoi&&'doi:'+b.reportedDoi;
  if((a.publication&&hintB&&a.publication!==hintB)||(b.publication&&hintA&&b.publication!==hintA)||
     (hintA&&hintB&&hintA!==hintB))return false;
  if(a.title.length>=20&&a.title===b.title&&
    ((a.publication&&a.publication===hintB)||(b.publication&&b.publication===hintA)))return true;
  // A corroborating title is required to group conventional web aliases.
  if (a.title && a.title === b.title && conventionalAddress(a.url,b.url)) return true;
  if (
    a.url.pathname === b.url.pathname &&
    (a.url.search !== b.url.search || a.url.hash !== b.url.hash)
  )
    return false;
  if(detectSyndication&&syndicated(a,b))return true;
  if (a.url.hostname === b.url.hostname) {
    return a.canonical === b.url.href || b.canonical === a.url.href;
  }
  if (a.canonical === b.url.href || b.canonical === a.url.href) return true;
  if (a.title.length < 10 || a.title !== b.title) return false;
  if (a.official || b.official) {
    if (a.official && b.official) return false;
    const apple =
      a.url.hostname === 'developer.apple.com' ||
      b.url.hostname === 'developer.apple.com';
    if (
      apple &&
      /^\/forums\/thread\/\d+$/.test(a.url.pathname) &&
      a.url.pathname === b.url.pathname && a.forumLabel && b.forumLabel
    )
      return true;
  }
  const size = Math.min(a.content.size, b.content.size);
  if (size < 16) return false;
  let shared = 0;
  for (const key of a.content) if (b.content.has(key)) shared++;
  // Search engines often quote different parts of a long repost. A long common
  // fingerprint plus a matching title and publication day survives those windows.
  return (shared >= 16 && shared >= size * 0.75) ||
    (shared >= 40 && a.day && a.day === b.day);
}

// Group across engines before scoring so a provider gets only its best vote.
export function groupResults(batches, groups = [], detectSyndication=true, { preserveVisitId = false } = {}) {
  for (const { key, results } of batches) {
    for (const [index, row] of results.entries()) {
      const identity = pageIdentity(row, preserveVisitId);
      const host = identity.url.hostname;
      const item = { key, row, rank: row.sourceRank ?? index + 1, identity };
      let group;
      for (let gi = 0; gi < groups.length; gi++) {
        const items = groups[gi];
        let hasSameHost = false, allSameHostMatch = true, anyCrossHostMatch = false;
        for (let ii = 0; ii < items.length; ii++) {
          const other = items[ii].identity;
          if (other.url.hostname === host) {
            hasSameHost = true;
            if (allSameHostMatch && !samePage(other, identity, detectSyndication)) {
              allSameHostMatch = false;
              break;
            }
          } else if (!hasSameHost && !anyCrossHostMatch && samePage(other, identity, detectSyndication)) {
            anyCrossHostMatch = true;
          }
        }
        if (hasSameHost ? allSameHostMatch : anyCrossHostMatch) {
          group = items;
          break;
        }
      }
      if (group) group.push(item);
      else groups.push([item]);
    }
  }
  return groups;
}

export function attachDeferredEvidence(row, evidenceQuery) {
  const ctx = row[groupEvidenceContext];
  if (!ctx || !evidenceQuery) return undefined;
  const passages = ctx.items.map(({ key, row: r }) => ({ key, url: r.url, text: r[upstreamExcerpt]?.text ?? r.snippet ?? '' }));
  const extra = complementaryEvidence(passages, { key: ctx.preferredKey, text: row.snippet ?? '' }, evidenceQuery);
  return extra.length ? extra : undefined;
}

export function describeGroups(groups, canonicalLinks, evidenceQuery, cleanLinks = false, preserveVisitId = false) {
  const displayUrl = preserveVisitId ? value => cleanTracking(value, false) : cleanDisplayUrl;
  return groups.map((items) => {
    const hinted = new Set(
      items.map((x) => x.identity.canonical).filter(Boolean),
    );
    const preferred =
      items.find((x) => x.identity.official) ??
      items.find((x) => hinted.has(x.identity.url.href)) ??
      items.find((x)=>x.identity.release?.role==='article'&&items.some(y=>y.identity.release?.role&&y.identity.release.role!=='article')) ??
      items.find((x) => x.identity.url.hostname === 'forums.macrumors.com' && !/[?#]/.test(x.row.url)) ??
      items[0];
    const { canonicalUrl, matchText, sourceRank, sourceScore, structuredDoi, syndicationText, ...row } =
      preferred.row;
    const originalUrls = [...new Set(items.map(item => item.row.url))];
    if (preferred.identity.official && canonicalLinks) {
      row.id = row.url = preferred.identity.url.href;
      if (cleanLinks && !originalUrls.includes(row.url)) row[generatedSearchCitation] = true;
    }
    if (cleanLinks) row.id = row.url = displayUrl(row.url);
    const shownUrls = cleanLinks ? originalUrls.map(displayUrl) : originalUrls;
    if (cleanLinks && originalUrls.some((url,i) => url !== shownUrls[i]))
      row[upstreamSearchUrls] = [preferred.row.url, ...originalUrls.filter(url => url !== preferred.row.url)];
    const alternateUrls = [...new Set(shownUrls)].filter(url => url !== row.url);
    const publication=items.find(x=>x.identity.publication?.startsWith('doi:'))?.identity.publication;
    if(publication)row.doi=publication.slice(4);
    const dates=new Map();
    for(const item of items){
      const report = publicationReport(item.key, item.row.publishedAt);
      if (report) dates.set(report.provider+'|'+report.date, report);
    }
    applyPublicationReports(row, [...dates.values()], true);
    if (alternateUrls.length) row.alternateUrls = alternateUrls;
    const ranks = {},
      scores = {};
    for (const item of items) {
      if (!row.snippet) {
        row.snippet = item.row.snippet;
        if (row.snippet && preferred.identity.url.href !== item.identity.url.href &&
            !conventionalAddress(preferred.identity.url, item.identity.url) && !signed(new URL(item.row.url))) {
          // Use the same known-tracker cleanup as displayed citations. Never
          // add an authentication/signature URL via this optional field.
          row[snippetOrigin] = { provider: item.key, url: displayUrl(item.row.url) };
        }
      }
      row.publishedAt ||= item.row.publishedAt;
      if (ranks[item.key] !== undefined && ranks[item.key] <= item.rank)
        continue;
      ranks[item.key] = item.rank;
      if (Number.isFinite(item.row.sourceScore))
        scores[item.key] = item.row.sourceScore;
      else delete scores[item.key];
    }
    const providerKeys = Object.keys(ranks);
    if (evidenceQuery && providerKeys.length > 1) {
      if (evidenceQuery === DEFER_GROUP_EVIDENCE) {
        Object.defineProperty(row, groupEvidenceContext, { value: { items, preferredKey: preferred.key } });
      } else {
        const passages = items.map(({key,row:r})=>({key,url:r.url,text:r[upstreamExcerpt]?.text??r.snippet??''}));
        const extra = complementaryEvidence(passages,{key:preferred.key,text:row.snippet??''},evidenceQuery);
        if (extra.length) row.evidence = extra;
      }
    }
    const result = {
      ...row,
      providers: providerKeys,
      sourceRanks: ranks,
      ...(Object.keys(scores).length ? { sourceScores: scores } : {}),
      fusionScore: Object.values(ranks).reduce(
        (sum, r) => sum + 1 / (60 + r),
        0,
      ),
      bestRank: Math.min(...Object.values(ranks)),
    };
    if (row[groupEvidenceContext])
      Object.defineProperty(result, groupEvidenceContext, { value: row[groupEvidenceContext] });
    return result;
  });
}
