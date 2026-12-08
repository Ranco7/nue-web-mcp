import { EnvHttpProxyAgent } from 'undici';

const registry = 'https://registry.modelcontextprotocol.io/v0.1/servers';
const defaultTerms = [
  'web-search', 'websearch', 'web-fetch', 'web-reader', 'web-extract',
  'web-scrap', 'web-research', 'browser', 'crawl', 'searxng', 'serp',
  'firecrawl', 'playwright', 'puppeteer', 'jina', 'tavily', 'rss', 'atom-feed', 'feed-reader',
];
const tsv = process.argv.includes('--tsv');
const inputs = process.argv.slice(2).filter(arg => arg !== '--tsv');
const terms = [...new Set(inputs.length ? inputs : defaultTerms)];
const dispatcher = process.env.NUE_COMPARE_PROXY === '1' ? new EnvHttpProxyAgent() : undefined;

async function search(term) {
  const records = new Map(), seenCursors = new Set();
  let cursor;
  do {
    const uri = new URL(registry);
    uri.searchParams.set('search', term);
    uri.searchParams.set('limit', '100');
    uri.searchParams.set('version', 'latest');
    if (cursor) uri.searchParams.set('cursor', cursor);
    const reply = await fetch(uri, { dispatcher, signal: AbortSignal.timeout(15000) });
    if (!reply.ok) {
      await reply.body?.cancel();
      throw new Error('HTTP ' + reply.status);
    }
    const page = await reply.json();
    for (const row of page.servers) {
      const metadata = row._meta?.['io.modelcontextprotocol.registry/official'];
      if (metadata?.isLatest === false || metadata?.status === 'deleted') continue;
      const { name, title, description, repository, version, packages, remotes } = row.server;
      if (typeof name !== 'string') continue;
      records.set(name, {
        name, title, description, version, status: metadata?.status,
        repository: repository?.url,
        transports: [...new Set([
          ...(packages ?? []).map(item => item.transport?.type),
          ...(remotes ?? []).map(item => item.type),
        ].filter(Boolean))].sort(),
      });
    }
    cursor = page.metadata?.nextCursor;
    if (cursor && seenCursors.has(cursor)) throw new Error('Registry repeated a cursor');
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  return records;
}

const summary = [], candidates = new Map();
try {
  for (let from = 0; from < terms.length; from += 4) {
    const group = terms.slice(from, from + 4);
    const results = await Promise.allSettled(group.map(search));
    for (const [index, result] of results.entries()) {
      const term = group[index];
      if (result.status === 'rejected') {
        summary.push({ term, error: result.reason.message });
        process.exitCode = 1;
        continue;
      }
      summary.push({ term, candidates: result.value.size });
      for (const [name, server] of result.value) {
        if (!candidates.has(name)) candidates.set(name, { ...server, matchedTerms: [] });
        candidates.get(name).matchedTerms.push(term);
      }
    }
  }
  const ordered = [...candidates.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
  if (tsv) {
    console.log('name\tversion\tstatus\ttransports\tmatched_terms');
    for (const row of ordered)
      console.log([row.name, row.version, row.status, row.transports.join(','), row.matchedTerms.join(',')]
        .map(value => String(value ?? '').replace(/[\t\r\n]/gu, ' ')).join('\t'));
    for (const row of summary) if (row.error) console.error(row.term + ': ' + row.error);
  } else {
    console.log(JSON.stringify({ registry, summary, uniqueCandidates: candidates.size, candidates: ordered }, null, 2));
  }
} finally {
  await dispatcher?.close();
}
