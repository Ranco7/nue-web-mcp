import { firecrawl } from './firecrawl.mjs';
import { queryTerms } from './routing.mjs';
import { findEvidencePassages } from './passages.mjs';
import { visibleText } from './reader-quality.mjs';
import {
  getForText,
  throwIfAborted,
  withDeadline,
  VendorError,
} from './util.mjs';

// The compact view must use the topic already resolved by exact routing.
export const DEVELOPER_PASSAGE_QUERY = Symbol('developer evidence topic');
export const DEVELOPER_NATIVE_INCOMPLETE = Symbol('native search completeness report before index fallback');
function scopedPassageQuery(row, target) {
  return target ? Object.defineProperty(row, DEVELOPER_PASSAGE_QUERY, { value: target.passageQuery }) : row;
}

const repoName = /^(?!\.{1,2}\/)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/;

function scopedIssueNumber(args) {
  for (const match of args.query.matchAll(/(?:#|\b(?:issue|pr)\s+)(\d+)\b/gi)) {
    // A complete decimal entity is literal text. Ignore it in locator
    // inference but leave the original query and subsequent matches intact.
    const entity = match[0].startsWith('#') && args.query[match.index - 1] === '&' &&
      args.query[match.index + match[0].length] === ';';
    if (!entity) return match;
  }
  if (args.repos?.length === 1) return args.query.match(/^\s*gh-(\d+)\s*$/iu);
}

function exactTarget(args) {
  const linked = args.query.match(
    /\bgithub\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)\b/i,
  );
  const named = args.query.match(/\b([\w.-]+\/[\w.-]+)#(\d+)\b/);
  const numbered = scopedIssueNumber(args);
  const repo =
    linked?.[1] ??
    named?.[1] ??
    (args.repos?.length === 1 ? args.repos[0] : null);
  const id = linked?.[3] ?? named?.[2] ?? numbered?.[1];
  if (repo && repoName.test(repo) && id) {
    const locator = linked ?? named ?? numbered;
    let before = args.query.slice(0, locator.index);
    let after = args.query.slice(locator.index + locator[0].length);
    if (linked) {
      before = before.replace(/https?:\/\/(?:www\.)?$/iu, '');
      // An attached tab, query or anchor is still the locator. Text after a
      // separator (e.g. a space followed by "files") is the user's topic.
      after = after.replace(/^[/?#][^\s<>()\[\]"'\x60]*/u, '');
      if (before.endsWith('<') && after.startsWith('>')) {
        before = before.slice(0, -1);
        after = after.slice(1);
      }
      const label = /(?<![\\!])\[[^\[\]\r\n]*\]\([ \t]*$/u.exec(before);
      const close = label && /^(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^\r\n)]*\)))?[ \t]*\)/u.exec(after);
      if (close) {
        before = before.slice(0, label.index);
        after = after.slice(close[0].length);
      }
    }
    return {
      repo, id: id.replace(/^0+(?=\d)/u, ''),
      kind: linked ? (linked[2].toLowerCase() === 'pull' ? 'pull_request' : 'issue') : undefined,
      // Match the requested topic, not the repository, issue number or URL fragment.
      passageQuery: (before + ' ' + after).trim(),
    };
  }
}

function githubIssue(url) {
  if (typeof url !== 'string' || !URL.canParse(url)) return;
  const parsed = new URL(url);
  if (parsed.origin !== 'https://github.com' || parsed.username || parsed.password) return;
  const path = /^\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)\/?$/u.exec(parsed.pathname);
  if (path) return { repo: path[1].toLowerCase(), id: path[3], kind: path[2] === 'pull' ? 'pull_request' : 'issue' };
}

function literalPassages(body, query) {
  const text = visibleText(typeof body === 'string' ? body : '').slice(0, 200000);
  return findEvidencePassages(text, query).slice(0, 3).map(row => row.text);
}

async function githubScopedReadme(args, signal) {
  if (args.sources?.length || args.repos?.length !== 1 ||
      args.types?.length !== 1 || args.types[0] !== 'readme') return;
  const [repo] = args.repos;
  if (!repoName.test(repo)) return;
  const raw = await withDeadline(inner => getForText(
    'https://api.github.com/repos/' + repo + '/readme',
    { accept: 'application/vnd.github+json' }, inner, 'GitHub README',
  ), signal, 4200, 'GitHub README', { hard: true });
  const data = JSON.parse(raw);
  const href = URL.canParse(data?.html_url) ? new URL(data.html_url) : undefined;
  const prefix = '/' + repo.toLowerCase() + '/blob/';
  if (!href || href.origin !== 'https://github.com' || href.username || href.password ||
      !href.pathname.toLowerCase().startsWith(prefix) || !/\/readme(?:\.[\w-]+)?$/iu.test(href.pathname) ||
      data.encoding !== 'base64' || typeof data.content !== 'string' || data.content.length > 1500000)
    throw new VendorError('Invalid or out-of-scope GitHub README');
  const bytes = Uint8Array.from(atob(data.content), char => char.charCodeAt(0));
  const passages = literalPassages(new TextDecoder().decode(bytes), args.query);
  return {
    source: 'github_readme', partial: false,
    state: passages.length ? 'nonempty' : 'filtered',
    results: passages.length ? [{
      id: href.href, url: href.href, title: repo + ' README',
      type: 'readme', match: 'native', passages,
    }] : [],
  };
}

// Only use GitHub's native index for an explicit, single public repository
// with a single issue/merged-PR kind. Never widen the intended scope in order
// to recover a hit. Explicit source lists continue to use the chosen index.
async function githubScopedSearch(args, limit, signal) {
  if(args.sources?.length||args.repos?.length!==1||args.types?.length!==1)return;
  const repo=args.repos[0],type=args.types[0];
  if(!repoName.test(repo)||!['issue','pull_request'].includes(type))return;
  const userQuery=args.query.trim();
  if(!userQuery||userQuery.length>230||/\b(?:repo|user|org|is|type|in):/iu.test(userQuery))return;
  const url=new URL('https://api.github.com/search/issues');
  const qualifiers=type==='pull_request'?'is:pr is:merged':'is:issue';
  const q=userQuery.replace(/^gh-\d+[:：]\s*/iu,'').trim();
  if(!q)return;
  const maybeTitle=/^(?:Add|Fix|Implement|Support|Make|Enable|Allow|Refactor|Remove|Document|Improve|Prevent|Optimize) [\p{L}\p{N} _.,'()/-]{26,170}$/u.test(q);
  url.searchParams.set('q','repo:'+repo+' '+qualifiers+' '+(maybeTitle?'"'+q+'" in:title':q));
  url.searchParams.set('per_page',String(Math.min(20,Math.max(limit,8))));
  const raw=await withDeadline(s=>getForText(url.href,{
    accept:'application/vnd.github+json'
  },s,'GitHub search'),signal,4200,'GitHub scoped search',{hard:true});
  const data=JSON.parse(raw);
  if(!Array.isArray(data.items))throw new VendorError('Invalid GitHub scoped search result');
  const rows=[],seen=new Set();
  for(const item of data.items) {
    const page=githubIssue(item?.html_url);
    if(!page||page.repo!==repo.toLowerCase()||page.kind!==type||String(item.number)!==page.id||
       (type==='pull_request'&&!item.pull_request?.merged_at)||seen.has(item.html_url)||
       typeof item.title!=='string'||!item.title.trim())continue;
    seen.add(item.html_url);
    rows.push({id:item.html_url,url:item.html_url,title:visibleText(item.title),
      type,match:'native',passages:literalPassages(item.body,userQuery)});
    if(rows.length>=limit)break;
  }
  return {source:'github_native',results:rows,partial:data.incomplete_results===true,
    state:rows.length?'nonempty':data.items.length?'filtered':'empty'};
}

export async function developerSearch(args, config, signal) {
  const target = exactTarget(args),
    warnings = [];
  const allowed = new Set((args.repos ?? []).map((r) => r.toLowerCase()));
  const limit = args.limit ?? 8;
  const targetRepo = target?.repo.toLowerCase();
  let nativeStatus, nativeSource, nativeIncomplete = false;
  if (target) {
    const reasons = [];
    if (allowed.size && !allowed.has(targetRepo)) reasons.push('repository_filter');
    if (target.kind && args.types && !args.types.includes(target.kind)) reasons.push('type_filter');
    if (reasons.length) return {
      results: [], partial: false, searchStatus: { source: 'preflight', state: 'skipped', reasons },
    };
  }
  if (target && !args.sources?.length) {
    try {
      const data = JSON.parse(
        await withDeadline(
          (s) =>
            getForText(
              'https://api.github.com/repos/' +
                target.repo +
                '/issues/' +
                target.id,
              { accept: 'application/vnd.github+json' },
              s,
              'GitHub',
            ),
          signal,
          4500,
          'GitHub issue',
        ),
      );
      const kind = data.pull_request ? 'pull_request' : 'issue';
      const issue = githubIssue(data.html_url);
      // The response from the requested GitHub API route can identify a renamed repository.
      if (issue?.id === target.id && data.number === Number(target.id) && issue.kind === kind &&
          typeof data.title === 'string' && data.title.trim()) {
        const visible =
          (!target.kind || target.kind === kind) &&
          (!args.types || args.types.includes(kind)) &&
          (kind !== 'pull_request' || data.pull_request.merged_at);
        return {
          results: visible
            ? [
                scopedPassageQuery({
                  id: data.html_url,
                  url: data.html_url,
                  title: visibleText(data.title),
                  type: kind,
                  match: 'exact',
                  passages: literalPassages(data.body, target.passageQuery),
                }, target),
              ]
            : [],
          partial: false,
          ...(!visible?{warnings:[kind==='pull_request'&&!data.pull_request.merged_at?'The exact pull request is not merged.':'The exact item does not match the requested type.'],
            searchStatus:{source:'github_exact',state:'filtered'}}:{}),
        };
      }
    } catch (e) {
      throwIfAborted(signal);
      warnings.push('GitHub: ' + e.message.slice(0, 180));
    }
  }
  if(!target){
    try{
      const native = await githubScopedReadme(args, signal) ?? await githubScopedSearch(args, limit, signal);
      if(native){
        nativeStatus=native.state;
        nativeSource=native.source;
        if(native.results.length)return {results:native.results,partial:native.partial,
          searchStatus:{source:native.source,state:native.state},
          ...(native.partial?{warnings:['GitHub reported incomplete search results.']}: {})};
        // A time-limit report can mean fewer matches, but does not prove it.
        nativeIncomplete = native.source === 'github_native' && native.partial === true;
      }
    }catch(error){
      throwIfAborted(signal);
      nativeStatus='unavailable';
      warnings.push('GitHub scoped search: '+error.message.slice(0,150));
    }
  }
  let indexed;
  try {
    indexed = await firecrawl('search/developer', {
      query: args.query,
      k: Math.min(20, limit * 2),
      types: args.types,
      repos: target ? [target.repo] : args.repos,
      sources: args.sources,
    }, config, signal);
  } catch (error) {
    throwIfAborted(signal);
    // A valid scoped lookup is still useful when the optional index is offline.
    if (!nativeSource || !(error instanceof VendorError)) throw error;
    warnings.push('Developer index: ' + error.message.slice(0, 150));
    return { results: [], partial: true, warnings,
      searchStatus: { source: nativeSource, state: nativeStatus, developerIndex: 'unavailable' },
      ...(nativeIncomplete && { [DEVELOPER_NATIVE_INCOMPLETE]: true }),
    };
  }
  const { results, partial, repos, sources } = indexed;
  if (!Array.isArray(results))
    throw new VendorError('Developer index returned no result list');
  const exactRepos = target ? new Set([targetRepo]) : undefined;
  for (const item of repos ?? []) {
    const original = item.repo?.toLowerCase();
    const canonical = item.canonicalRepo;
    if (typeof canonical !== 'string' || !repoName.test(canonical)) continue;
    if (allowed.has(original)) allowed.add(canonical.toLowerCase());
    if (original === targetRepo) exactRepos?.add(canonical.toLowerCase());
  }
  const terms = queryTerms(args.query),
    seen = new Set(),
    rows = [];
  for (const r of results) {
    if (!URL.canParse(r.url)) continue;
    const u = new URL(r.url);
    if (!['https:', 'http:'].includes(u.protocol) || seen.has(u.href)) continue;
    const path = u.pathname.split('/');
    const github = u.hostname === 'github.com';
    const type =
      github && path[3] === 'issues'
        ? 'issue'
        : github && path[3] === 'pull'
          ? 'pull_request'
          : (r.type ??
            (/^readme:/i.test(r.id) ||
            /\/readme(?:\.[\w-]+)?$/i.test(u.pathname)
              ? 'readme'
              : 'doc'));
    if (
      (args.types && !args.types.includes(type)) ||
      (allowed.size &&
        github &&
        !allowed.has((path[1] + '/' + path[2]).toLowerCase()))
    )
      continue;
    if (target) {
      const issue = githubIssue(r.url);
      if (!issue || issue.id !== target.id || !exactRepos.has(issue.repo) ||
          (target.kind && issue.kind !== target.kind)) continue;
    }
    const passages = (r.passages ?? [])
      .map((p) => (typeof p === 'string' ? p : p.text))
      .filter((p) => typeof p === 'string')
      .map(visibleText)
      .filter((p) => /\S/u.test(p));
    const title = visibleText(r.title || r.url),
      label = title.toLowerCase(),
      body = passages.join(' ').toLowerCase();
    const matched = terms.filter(
      (t) =>
        label.includes(t) ||
        body.includes(t) ||
        u.pathname.toLowerCase().includes(t),
    );
    if (!target && terms.length && !matched.length) continue;
    const score = matched.reduce((n, t) => n + (label.includes(t) ? 3 : 1), 0);
    seen.add(u.href);
    rows.push({
      score,
      id: r.id,
      url: u.href,
      title,
      type,
      match: target ? 'exact' : 'indexed',
      passages: passages.slice(0, 3).map((p) => p.slice(0, 1800)),
    });
  }
  rows.sort((a, b) => b.score - a.score);
  const indexState=rows.length?'nonempty':results.length?'filtered':'empty';
  if(!rows.length)warnings.push('No verified match was returned by the developer index within the requested scope; an empty result does not establish that it is absent on GitHub.');
  return {
    results: rows.slice(0, limit).map(({ score, ...row }) => scopedPassageQuery(row, target)),
    partial,
    repos,
    sources,
    warnings,
    searchStatus:{source:'developer_index',state:indexState,...(nativeStatus?{githubNative:nativeStatus}:{})},
    ...(nativeIncomplete && { [DEVELOPER_NATIVE_INCOMPLETE]: true }),
  };
}
