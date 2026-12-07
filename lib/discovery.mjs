import { webFetch, normalizeUrl, fetchDirect } from './fetch.mjs';
import { firecrawl, firecrawlDocument } from './firecrawl.mjs';
import { webSearch } from './search.mjs';
import { queryTerms } from './routing.mjs';
import { throwIfAborted, withDeadline } from './util.mjs';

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
  function add(value, base, title = '') {
    const href = resolve(value, base);
    if (href && (!found.has(href) || title))
      found.set(href, title.slice(0, 300));
  }
  function ranked() {
    return [...found]
      .map(([url, title]) => {
        let label = url;
        try {
          label = decodeURI(url);
        } catch {
          /* Preserve malformed escapes. */
        }
        const text = (label + ' ' + title).toLowerCase();
        return {
          url,
          title,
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
  if (args.engine === 'firecrawl') await hosted();
  else {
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
    engine: args.engine === 'firecrawl' ? 'firecrawl' : stages.at(-1),
    stages,
    links: rows
      .slice(0, limit)
      .map(({ url, title }) => (title ? { url, title } : { url })),
    discovered: found.size,
    truncated: limited || rows.length > limit,
    warnings,
  };
}
