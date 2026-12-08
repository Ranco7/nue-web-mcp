import { webFetch, normalizeUrl, fetchDirect } from './fetch.mjs';
import { firecrawl, firecrawlDocument } from './firecrawl.mjs';
import { webSearch } from './search.mjs';
import { queryTerms } from './routing.mjs';
import { throwIfAborted, withDeadline } from './util.mjs';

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

export async function mapSite(args, config, signal) {
  const url = normalizeUrl(args.url, true);
  const origin = new URL(url).origin;
  const limit = args.limit ?? 30,
    terms = queryTerms(args.query ?? '');
  const warnings = [],
    stages = [],
    found = new Map();
  const deadline = Date.now() + 24000;
  function resolve(value, base) {
    if (typeof value !== 'string' || !URL.canParse(value, base)) return;
    const u = new URL(value.replace(/&amp;/gi, '&'), base);
    if (u.origin !== origin || u.username || u.password) return;
    u.hash = '';
    return u.href;
  }
  function add(value, base, title = '', description) {
    const href = resolve(value, base);
    if (href && (!found.has(href) || title))
      found.set(href, { title: title.slice(0, 300), description: description?.trim().slice(0, 600) || undefined });
  }
  function ranked() {
    return [...found]
      .map(([url, { title, description }]) => {
        let label = url;
        try {
          label = decodeURI(url);
        } catch {
          /* Preserve malformed escapes. */
        }
        const text = (label + ' ' + title + ' ' + (description ?? '')).toLowerCase();
        return {
          url,
          title,
          description,
          score: terms.filter((t) => text.includes(t)).length,
        };
      })
      .filter((x) => !terms.length || x.score)
      .sort((a, b) => b.score - a.score);
  }
  async function stage(label, task, cap) {
    try {
      const ms = Math.min(cap, deadline - Date.now());
      if (ms <= 0) throw Error('discovery deadline reached');
      return await withDeadline(task, signal, ms, label);
    } catch (e) {
      throwIfAborted(signal);
      warnings.push(label + ': ' + e.message.slice(0, 170));
    }
  }
  const read = (target) =>
    stage(
      target,
      (s) =>
        webFetch(
          target,
          {
            ...config.fetch,
            publicOnly: true,
            format: 'raw',
            maxChars: 200000,
            perExtractorMs: 4500,
          },
          s,
        ),
      5000,
    );
  const readSitemap = target => stage(target, async signal => {
    const page = await fetchDirect(target, signal, true, true, config.crawlDispatcher ?? config.fetch?.dispatcher, {
      allowGzip: true,
      inScope: next => next.origin === origin,
    });
    const cap = 200000;
    return { ...page, text: page.text.slice(0, cap), truncated: page.text.length > cap };
  }, 5000);
  function fromHtml(page) {
    if (!page || !resolve(page.finalUrl ?? url, url)) return;
    for (const m of page.text.matchAll(
      /<a\b[^>]*?\shref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi,
    ))
      add(
        m[1] ?? m[2] ?? m[3],
        page.finalUrl ?? url,
        m[4].replace(/<[^>]+>/g, '').trim(),
      );
  }
  async function hosted() {
    const result = await stage(
      'firecrawl-map',
      (s) => firecrawl('map', { url, search: args.query, limit }, config, s),
      6500,
    );
    for (const row of result?.links ?? [])
      add(typeof row === 'string' ? row : row.url, url, row.title);
    stages.push('firecrawl-map');
    if (args.engine === 'firecrawl' && !result) throw Error(warnings.at(-1));
  }
  let limited = false;
  let manifestUrl;
  if (args.engine === 'firecrawl') await hosted();
  else if (args.engine === 'llms') {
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
          inScope: next => next.origin === origin,
        }), 5000);
      if (!page || page.mediaType === 'text/html') continue;
      for (const row of publisherIndexLinks(page.text)) {
        const href = resolve(row.url, page.finalUrl);
        if (href && href !== page.finalUrl && !found.has(href)) add(row.url, page.finalUrl, row.title, row.description);
      }
      if (found.size) {
        manifestUrl = page.finalUrl;
        break;
      }
    }
    if (!manifestUrl) warnings.push('No same-origin document links found in the publisher index');
    stages.push('llms.txt');
  } else {
    const [home, robots] = await Promise.all([
      read(url),
      read(origin + '/robots.txt'),
    ]);
    fromHtml(home);
    const maps = [...(robots?.text ?? '').matchAll(/^sitemap:\s*(\S+)/gim)]
      .map((m) => resolve(m[1], origin))
      .filter(Boolean);
    maps.push(origin + '/sitemap.xml');
    const seen = new Set();
    while (maps.length && seen.size < 5 && Date.now() < deadline) {
      const next = maps.shift();
      if (seen.has(next)) continue;
      seen.add(next);
      const page = await readSitemap(next);
      if (!page) continue;
      limited ||= page.truncated;
      const index = /<sitemapindex[\s>]/i.test(page.text);
      for (const m of page.text.matchAll(
        /<loc>\s*(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?\s*<\/loc>/gis,
      )) {
        const link = resolve(m[1], page.finalUrl ?? next);
        if (link) index ? maps.push(link) : add(link, url);
      }
    }
    limited ||= maps.some((link) => !seen.has(link));
    stages.push('sitemap');
    const matches = ranked().length;
    if (found.size && (terms.length ? matches === 0 : matches < limit)) {
      const seeds = [...found.keys()].filter((x) => x !== url).slice(0, 4);
      (await Promise.all(seeds.map(read))).forEach(fromHtml);
      stages.push('homepage-crawl');
      limited ||= found.size > seeds.length;
    }
    if (!ranked().length && args.engine !== 'local') {
      if (config.apiKey) await hosted();
      if (!ranked().length) {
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
        for (const link of result?.data?.links ?? []) add(link, url);
        stages.push('firecrawl-links');
      }
      if (!ranked().length && Date.now() < deadline) {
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
        for (const row of hits?.results ?? []) add(row.url, url, row.title);
        stages.push('site-search');
      }
    }
  }
  const rows = ranked();
  return {
    engine: args.engine === 'firecrawl' || args.engine === 'llms' ? args.engine : stages.at(-1),
    manifestUrl,
    stages,
    links: rows
      .slice(0, limit)
      .map(({ url, title, description }) => ({ url, ...(title && { title }), ...(description && { description }) })),
    discovered: found.size,
    truncated: limited || rows.length > limit,
    warnings,
  };
}
