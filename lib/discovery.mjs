import { webFetch, normalizeUrl, fetchDirect } from './fetch.mjs';
import { COMPLETE_PLAIN_SOURCE } from './reader-registry.mjs';
import { firecrawl, firecrawlDocument } from './firecrawl.mjs';
import { webSearch } from './search.mjs';
import { queryTerms } from './routing.mjs';
import { throwIfAborted, withDeadline } from './util.mjs';
import { isAbsoluteSitemapUrl, MAX_SITEMAP_BYTES, parseSitemap } from './sitemap.mjs';
import { MAX_FEED_BYTES, parseFeed, DEFERRED_PUBLISHED } from './feed.mjs';
import { decodeEntities, documentBase, htmlFeedTargets, htmlLinkTargets } from './html-extraction.mjs';

export const TEXT_SITEMAP_FALLBACK = Symbol('text sitemap links for an empty local map');

const MAX_SITEMAPS = 5;
// Match the 2-way concurrency already opened by the initial homepage + robots
// fetch so sitemap waves reuse those warm connections without adding host burst.
const MAX_CONCURRENT_SITEMAPS = 2;
const MAX_DISCOVERED_URLS = 100000;
const MAX_DISCOVERED_CHARS = 8 * 1024 * 1024;

function* publisherIndexLinks(text) {
  if (!/^[\s\uFEFF]*#[ \t]+\S/u.test(text)) return;
  let fence;
  for (const line of text.split(/\r?\n/u)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim())
        fence = undefined;
      continue;
    }
    if (delimiter) {
      fence = delimiter[1];
      continue;
    }
    const link = /^ {0,3}[-*+][ \t]+\[([^\]\r\n]{1,300})\]\((?:<([^>\r\n]+)>|([^\s)]+))\)(?:[ \t]*:[ \t]*(.*))?[ \t]*$/u.exec(line);
    if (link) yield { url: link[2] ?? link[3], title: link[1], description: link[4] };
  }
}

const SAFE_URL_PATH = new Uint8Array(128);
const SAFE_URL_QUERY = new Uint8Array(128);
for (const ch of "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_.~/:@!$&()*+,;=") {
  SAFE_URL_PATH[ch.charCodeAt(0)] = 1;
  SAFE_URL_QUERY[ch.charCodeAt(0)] = 1;
}
SAFE_URL_QUERY[63] = 1; // '?' inside query
const SITEMAP_DEFAULT_META = Object.freeze({ title: '', description: undefined, firstSource: 'sitemap' });
const HTML_LINK_TOKENS = /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noscript)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)|<(\/?)([a-z][\w:-]*)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/giu;

function linkMatchText(address, title, description) {
  let label = address;
  if (address.includes('%')) {
    try {
      label = decodeURI(address);
    } catch {
      /* Preserve malformed escapes. */
    }
  }
  if (!title && !description) return label.toLowerCase();
  return (label + ' ' + (title ?? '') + ' ' + (description ?? '')).toLowerCase();
}

// The map already enforces a shared origin. Describe the lexical matches
// for the returned links without changing how discovery or ranking works.
export function mapQueryMatchedOnlyAddress(query, links) {
  if (!query || !links.length || links.some(row => !row.firstSource)) return false;
  const { origin, hostname } = new URL(links[0].url);
  const terms = queryTerms(query);
  // A request for a bare site name can legitimately ask for its navigation.
  if (!terms.some(term => hostname.includes(term)) || terms.every(term => origin.includes(term))) return false;
  return links.every(({ url, title, description }) => {
    const text = linkMatchText(url.slice(origin.length), title, description);
    return terms.every(term => !text.includes(term));
  });
}

// Normalize an explicit `feed:` / `feed://` URI advertised by an HTML feed
// `<link rel="alternate">` into a regular http(s) candidate before the usual
// same-origin `resolve()` check. Because `feed:` is a non-special scheme in
// WHATWG URL parsing, reject control chars, empty/slash-prefixed authorities,
// backslashes, and userinfo before re-parsing under a special scheme.
function normalizeFeedUri(value, originProtocol) {
  if (typeof value !== 'string') return;
  const trimmed = value.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/gu, '');
  if (!/^feed:/iu.test(trimmed) || /[\u0000-\u001f\u007f]/u.test(trimmed)) return;
  const rest = trimmed.slice(5);
  let candidate;
  if (/^https?:\/\//iu.test(rest)) candidate = rest;
  else if (rest.startsWith('//')) candidate = originProtocol + rest;
  else return;
  const afterSlashes = candidate.slice(candidate.indexOf('//') + 2);
  if (!afterSlashes || /^[/\\]/u.test(afterSlashes)) return;
  const authority = afterSlashes.split(/[/?#]/u, 1)[0];
  if (!authority || authority.includes('@') || authority.includes('\\')) return;
  return candidate;
}

export async function mapSite(args, config, signal) {
  const url = normalizeUrl(args.url, true);
  const origin = new URL(url).origin;
  const originPrefix = origin + '/';
  const originPrefixLen = originPrefix.length;
  const limit = args.limit ?? 30,
    terms = queryTerms(args.query ?? '');
  const warnings = [],
    stages = [],
    found = new Map();
  // A text sitemap lists URLs, but must not create new page reads or replace
  // already-known links. Hold these behind the conventional local discovery.
  const textLinks = new Set(), firstTextLink = textLinks.values();
  const textWarnings = new Set();
  const deadline = Date.now() + 24000;
  let limited = false, textLimited = false, discoveredChars = 0, textChars = 0;
  const fits = (count, chars) => count <= MAX_DISCOVERED_URLS && chars <= MAX_DISCOVERED_CHARS;
  function resolve(value, base) {
    if (typeof value !== 'string') return;
    if (value.startsWith(originPrefix)) {
      let inQuery = false;
      let prev = 47; // '/'
      let fast = true;
      const len = value.length;
      for (let i = originPrefixLen; i < len; i++) {
        const c = value.charCodeAt(i);
        if (c >= 128) { fast = false; break; }
        if (!inQuery) {
          if (c === 63) { // '?'
            inQuery = true;
          } else if (SAFE_URL_PATH[c] === 0 || (prev === 47 && c === 46)) {
            fast = false;
            break;
          }
          prev = c;
        } else if (SAFE_URL_QUERY[c] === 0) {
          fast = false;
          break;
        }
      }
      if (fast) return value;
    }
    let u;
    try {
      u = new URL(value, base);
    } catch {
      return;
    }
    if (u.origin !== origin || u.username || u.password) return;
    u.hash = '';
    return u.href;
  }
  function collectText(value, base) {
    const href = resolve(value, base);
    if (!href || found.has(href) || textLinks.has(href)) return;
    if (!fits(found.size + textLinks.size + 1, discoveredChars + textChars + href.length)) {
      textLimited = true;
      return;
    }
    textLinks.add(href);
    textChars += href.length;
  }
  function add(firstSource, value, base, title = '', description, dates) {
    const href = resolve(value, base);
    if (!href) return;
    const previous = found.get(href);
    if (!previous) {
      if (!fits(found.size + 1, discoveredChars + href.length)) {
        limited = true;
        return;
      }
      if (textLinks.delete(href)) textChars -= href.length;
      while (!fits(found.size + textLinks.size + 1, discoveredChars + textChars + href.length)) {
        const displaced = firstTextLink.next().value;
        textLinks.delete(displaced);
        textChars -= displaced.length;
        textLimited = true;
      }
      discoveredChars += href.length;
    }
    if (!previous || title) {
      if (!previous && firstSource === 'sitemap' && !title && !description && !dates) {
        found.set(href, SITEMAP_DEFAULT_META);
      } else {
        found.set(href, {
          title: title.slice(0, 300), description: description?.trim().slice(0, 600) || undefined, ...dates,
          firstSource: previous?.firstSource ?? firstSource,
        });
      }
    }
  }
  function hasAnyMatch(pool = found) {
    if (!terms.length) return pool.size > 0;
    const nTerms = terms.length;
    for (const [entryUrl, metadata] of pool) {
      const text = linkMatchText(entryUrl, metadata.title, metadata.description);
      for (let t = 0; t < nTerms; t++) {
        if (text.includes(terms[t])) return true;
      }
    }
    return false;
  }
  function selectRanked(pool = found) {
    const nTerms = terms.length;
    if (!nTerms) {
      const top = [];
      let total = 0;
      for (const [entryUrl, metadata] of pool) {
        total++;
        if (top.length < limit) top.push({ url: entryUrl, ...metadata, score: 0 });
        else if (total > limit) break;
      }
      return { top, total };
    }
    const buckets = Array.from({ length: nTerms + 1 }, () => []);
    let total = 0;
    let topFullScore = 0;
    for (const [entryUrl, metadata] of pool) {
      const text = linkMatchText(entryUrl, metadata.title, metadata.description);
      let score = 0;
      for (let t = 0; t < nTerms; t++) {
        if (text.includes(terms[t])) score++;
      }
      if (score === 0) continue;
      total++;
      if (score <= topFullScore) continue;
      const bucket = buckets[score];
      if (bucket.length < limit) {
        bucket.push({ url: entryUrl, ...metadata, score });
        if (bucket.length === limit) {
          let above = 0;
          for (let s = nTerms; s >= 1; s--) {
            above += buckets[s].length;
            if (above >= limit) {
              topFullScore = s;
              break;
            }
          }
        }
      }
    }
    const top = [];
    for (let s = nTerms; s >= 1 && top.length < limit; s--) {
      const bucket = buckets[s];
      for (let i = 0; i < bucket.length && top.length < limit; i++) {
        top.push(bucket[i]);
      }
    }
    return { top, total };
  }
  async function stage(label, task, cap, onError) {
    try {
      const ms = Math.min(cap, deadline - Date.now());
      if (ms <= 0) throw Error('discovery deadline reached');
      return await withDeadline(task, signal, ms, label);
    } catch (e) {
      throwIfAborted(signal);
      onError?.(e);
      limited ||= e.code === 'TOO_LARGE';
      warnings.push(label + ': ' + e.message.slice(0, 170));
    }
  }
  const read = (target, onError) =>
    stage(
      target,
      (s) =>
        webFetch(
          target,
          {
            ...config.fetch,
            publicOnly: true,
            format: 'raw',
            rawSvg: false,
            rejectAnubis: true,
            maxChars: 200000,
            perExtractorMs: 4500,
          },
          s,
        ),
      5000,
      onError,
    );
  async function readSitemap(target, advertisedPlain, remaining) {
    try {
      const ms = Math.min(5000, remaining);
      if (ms <= 0) throw Error('discovery deadline reached');
      const page = await withDeadline(inner => fetchDirect(
        target, inner, true, true, config.crawlDispatcher ?? config.fetch?.dispatcher, {
          maxBytes: MAX_SITEMAP_BYTES,
          rejectAnubis: true,
          parseSitemap: (bytes, parseSignal, { mediaType, completeResponse, redirected }) => parseSitemap(bytes, parseSignal, {
            allowText: advertisedPlain && mediaType === 'text/plain' && completeResponse && !redirected,
          }),
          inScope: next => next.origin === origin,
        },
      ), signal, ms, target);
      return { target, page };
    } catch (e) {
      throwIfAborted(signal);
      return {
        target,
        tooLarge: e.code === 'TOO_LARGE',
        warning: target + ': ' + e.message.slice(0, 170),
      };
    }
  }
  function fromHtml(page, firstSource) {
    if (!page || !resolve(page.finalUrl ?? url, url)) return;
    const html = page.text;
    if (!html || !html.includes('<')) return;
    const base = documentBase(html, page.finalUrl ?? url);
    // Match whole tags (including quoted attributes), not pairs of <a> tags:
    // publishers can split end tags across lines. Ignore inert example markup.
    HTML_LINK_TOKENS.lastIndex = 0;
    let templates = 0, cursor = 0, target, label = '', tag;
    while ((tag = HTML_LINK_TOKENS.exec(html)) !== null) {
      if (target && !templates) label += html.slice(cursor, tag.index);
      cursor = tag.index + tag[0].length;
      const name = tag[3]?.toLowerCase(), closing = tag[2] === '/';
      if (name === 'template') {
        templates = closing ? Math.max(0, templates - 1) : templates + 1;
      } else if (!templates && name === 'a') {
        if (target) add(firstSource, target, base, decodeEntities(label).replace(/\s+/gu, ' ').trim());
        target = closing ? undefined : htmlLinkTargets(tag[0]).next().value?.trim();
        label = '';
      }
    }
    // A capped page can end inside a link. Its complete opening tag proves the
    // target, but a partial label is not reliable.
    if (target) add(firstSource, target, base);
  }
  async function hosted() {
    const result = await stage(
      'firecrawl-map',
      (s) => firecrawl('map', { url, search: args.query, limit }, config, s),
      6500,
    );
    for (const row of result?.links ?? [])
      add('firecrawl-map', typeof row === 'string' ? row : row.url, url, row.title);
    stages.push('firecrawl-map');
    if (args.engine === 'firecrawl' && !result) throw Error(warnings.at(-1));
  }
  let manifestUrl;
  if (args.engine === 'firecrawl') await hosted();
  else if (args.engine === 'feed') {
    const fetchFeed = (target, inner, allowMislabelled = false) => fetchDirect(target, inner, true, true,
      config.crawlDispatcher ?? config.fetch?.dispatcher, {
        maxBytes: MAX_FEED_BYTES,
        rejectAnubis: true,
        inScope: next => next.origin === origin,
        ...(allowMislabelled && {
          parseMislabelledFeed: (bytes, feedUrl, feedSignal) => parseFeed(bytes, feedUrl, feedSignal, { utf8Only: true }),
        }),
      });
    const page = await stage(url, inner => fetchFeed(url, inner, true), 5000);
    const isHtml = page && (['text/html', 'application/xhtml+xml'].includes(page.mediaType) ||
      (!page.mediaType && /^\s*<(?:!doctype\s+html|html|head)\b/iu.test(page.text)));
    const indexes = new Set();
    const feedUriIndexes = new Set();
    let feedUriOverflow = false;
    if (isHtml) {
      const base = documentBase(page.text, page.finalUrl);
      const originProtocol = new URL(origin).protocol;
      for (const target of htmlFeedTargets(page.text)) {
        const direct = resolve(target, base);
        if (direct) {
          if (direct === page.finalUrl || indexes.has(direct)) continue;
          if (indexes.size === 3) {
            limited = true;
            break;
          }
          indexes.add(direct);
          feedUriIndexes.delete(direct);
          continue;
        }
        const candidate = normalizeFeedUri(target, originProtocol);
        const href = candidate && resolve(candidate, base);
        if (!href || href === page.finalUrl || indexes.has(href) || feedUriIndexes.has(href)) continue;
        if (feedUriIndexes.size === 3) {
          feedUriOverflow = true;
          continue;
        }
        feedUriIndexes.add(href);
      }
    } else if (page) indexes.add(page.finalUrl);

    async function tryIndexes(targets) {
      for (const target of targets) {
        const index = await stage(target, async inner => {
          const document = !isHtml ? page : await fetchFeed(target, inner);
          const feed = document.feed ?? parseFeed(document.text, document.finalUrl, inner);
          return { url: document.finalUrl, ...feed };
        }, 5000);
        if (!index) continue;
        limited ||= index.truncated;
        for (const item of index.entries) {
          const { url, title, description, published, updated, date } = item;
          const href = resolve(url, index.url);
          if (href && href !== index.url && !found.has(href))
            add('publication-feed', href, index.url, title, description, {
              published, updated, date, ...(item[DEFERRED_PUBLISHED] && { [DEFERRED_PUBLISHED]: true }),
            });
        }
        if (found.size) {
          manifestUrl = index.url;
          return true;
        }
      }
      return false;
    }
    if (!await tryIndexes(indexes) && (feedUriIndexes.size || feedUriOverflow)) {
      const remaining = 3 - indexes.size;
      if (feedUriOverflow || feedUriIndexes.size > remaining) limited = true;
      if (remaining > 0) await tryIndexes([...feedUriIndexes].slice(0, remaining));
    }
    if (!manifestUrl) warnings.push('No same-origin entries found in an RSS or Atom feed');
    stages.push('publication-feed');
  } else if (args.engine === 'llms') {
    const scoped = new URL(url);
    scoped.search = '';
    scoped.hash = '';
    if (!scoped.pathname.endsWith('/llms.txt')) {
      if (/\/[^/]+\.[^/]+$/u.test(scoped.pathname)) scoped.pathname = scoped.pathname.slice(0, scoped.pathname.lastIndexOf('/') + 1);
      scoped.pathname = scoped.pathname.replace(/\/?$/u, '/llms.txt');
    }
    const indexes = new Set([scoped.href, origin + '/llms.txt']);
    for (const target of indexes) {
      const page = await stage(target, inner => fetchDirect(target, inner, true, true,
        config.crawlDispatcher ?? config.fetch?.dispatcher, {
          maxBytes: 1024 * 1024,
          rejectAnubis: true,
          inScope: next => next.origin === origin,
        }), 5000);
      if (!page || page.mediaType === 'text/html') continue;
      for (const row of publisherIndexLinks(page.text)) {
        const href = resolve(row.url.replace(/&amp;/gi, '&'), page.finalUrl);
        if (href && href !== page.finalUrl && !found.has(href)) add('llms.txt', href, page.finalUrl, row.title, row.description);
      }
      if (found.size) {
        manifestUrl = page.finalUrl;
        break;
      }
    }
    if (!manifestUrl) warnings.push('No same-origin document links found in the publisher index');
    stages.push('llms.txt');
  } else {
    let homeChallenge = false;
    const [home, robots] = await Promise.all([
      read(url, e => { if (e.code === 'AUTH' && e.failover === false) homeChallenge = true; }),
      read(origin + '/robots.txt'),
    ]);
    fromHtml(home, 'input-page');
    const maps = [], seen = new Set();
    function queueSitemap(link) {
      if (!link || seen.has(link) || maps.includes(link)) return;
      if (seen.size + maps.length >= MAX_SITEMAPS) limited = true;
      else maps.push(link);
    }
    for (const match of (robots?.text ?? '').matchAll(/^sitemap:\s*(\S+)/gim))
      queueSitemap(resolve(match[1], origin));
    queueSitemap(origin + '/sitemap.xml');
    const published = new Set();
    if (args.engine === 'local' && robots?.[COMPLETE_PLAIN_SOURCE] === origin + '/robots.txt') {
      // Keep legacy XML probes; only a complete, literal robots directive
      // authorizes interpreting a response as a plain URL list.
      for (const line of robots.text.split(/\r\n|[\r\n]/u)) {
        const value = /^sitemap:[ \t]*(https?:\/\/[^\s#]+)[ \t]*(?:#[^\r\n]*)?$/iu.exec(line)?.[1];
        const href = value && isAbsoluteSitemapUrl(value) && resolve(value, origin);
        if (href && maps.includes(href)) published.add(href);
      }
    }
    while (maps.length && Date.now() < deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      // Only run concurrent sitemap fetches when every item in the wave would
      // still be reached before `deadline` even if earlier items hit their 5s cap.
      const width = Math.min(MAX_CONCURRENT_SITEMAPS, Math.max(1, Math.floor((remaining - 1) / 5000) + 1));
      const wave = maps.splice(0, width);
      for (const next of wave) seen.add(next);
      const outcomes = await Promise.all(
        wave.map(next => readSitemap(next, published.has(next), remaining)),
      );
      throwIfAborted(signal);
      for (const { target: next, page, warning, tooLarge } of outcomes) {
        if (tooLarge) limited = true;
        if (warning) {
          warnings.push(warning);
          continue;
        }
        if (!page) continue;
        const { index, locations, truncated, format } = page.sitemap;
        if (format === 'text') {
          // A valid URL list is not XML. Keep the ordinary XML attempt's
          // diagnostic unless a text fallback is actually presented.
          textWarnings.add(warnings.length);
          warnings.push(next + ': ' + page.sitemap.xmlWarning.slice(0, 170));
          textLimited ||= truncated;
          for (const location of locations) collectText(location, page.finalUrl);
          continue;
        }
        limited ||= truncated;
        for (const location of locations)
          if (index) queueSitemap(resolve(location, page.finalUrl));
          else add('sitemap', location, page.finalUrl);
      }
    }
    limited ||= maps.length > 0;
    stages.push('sitemap');
    if (found.size && (terms.length ? !hasAnyMatch() : found.size < limit)) {
      const seeds = [...found.keys()].filter((x) => x !== url).slice(0, 4);
      // Reuse a complete input read that supplied this exact HTTP self-link.
      // Keep its original slot: a replacement could add redirect requests.
      const inputTarget = url.split('#', 1)[0];
      const canReuse = home?.truncated === false && home.finalUrl?.split('#', 1)[0] === inputTarget &&
        found.get(inputTarget)?.firstSource === 'input-page';
      const pending = (canReuse || homeChallenge) ? seeds.filter(target => target !== inputTarget) : seeds;
      (await Promise.all(pending.map(target => read(target)))).forEach(page => fromHtml(page, 'linked-page'));
      stages.push('homepage-crawl');
      limited ||= found.size > seeds.length;
    }
    if (args.engine !== 'local' && !homeChallenge && !hasAnyMatch()) {
      if (config.apiKey) await hosted();
      if (!hasAnyMatch()) {
        const result = await stage(
          'page-links',
          (s) =>
            firecrawlDocument(
              url,
              { formats: ['links'], onlyMainContent: false },
              config,
              s,
            ),
          5500,
        );
        for (const link of result?.data?.links ?? []) add('firecrawl-links', link, url);
        stages.push('firecrawl-links');
      }
      if (!hasAnyMatch() && Date.now() < deadline) {
        const hits = await stage(
          'site-search',
          (s) =>
            webSearch(
              args.query || new URL(url).hostname,
              {
                ...config.search,
                includeDomains: [new URL(url).hostname],
                maxProviders: 2,
                maxResults: Math.min(20, limit),
              },
              s,
            ),
          6500,
        );
        for (const row of hits?.results ?? []) add('site-search', row.url, url, row.title);
        stages.push('site-search');
      }
    }
  }
  const links = rows => rows
    .map(row => {
      const { url, title, description, published, updated, date, firstSource } = row;
      return {
        url, ...(title && { title }), ...(description && { description }),
        ...(published && { published }), ...(updated && { updated }), ...(date && { date }),
        firstSource, ...(row[DEFERRED_PUBLISHED] && { [DEFERRED_PUBLISHED]: true }),
      };
    });
  const { top: rows, total: totalRows } = selectRanked();
  const result = {
    engine: ['firecrawl', 'llms', 'feed'].includes(args.engine) ? args.engine : stages.at(-1),
    manifestUrl,
    stages,
    links: links(rows),
    discovered: found.size,
    truncated: limited || totalRows > limit,
    warnings,
  };
  if (!totalRows && textLinks.size) {
    function* textCandidates() {
      for (const href of textLinks) yield [href, SITEMAP_DEFAULT_META];
    }
    const { top: fallback, total: totalFallback } = selectRanked(textCandidates());
    if (totalFallback) result[TEXT_SITEMAP_FALLBACK] = {
      links: links(fallback),
      discovered: found.size + textLinks.size,
      truncated: limited || textLimited || totalFallback > limit,
      warnings: warnings.filter((_, index) => !textWarnings.has(index)),
    };
  }
  return result;
}
