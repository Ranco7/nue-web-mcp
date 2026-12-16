// Per-server, successful public results only. Cache JSON data, never promises, abort signals or output cursors.
export function createSearchCache(now = Date.now) {
  const entries = new Map();
  const maxChars = 512 * 1024;
  let size = 0;
  function remove(key) {
    size -= entries.get(key).size;
    entries.delete(key);
  }
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return;
      remove(key);
      if (entry.expires <= now()) return;
      entries.set(key, entry);
      size += entry.size;
      return JSON.parse(entry.data);
    },
    remainingTtl(key) {
      const entry = entries.get(key);
      if (!entry) return 0;
      const left = entry.expires - now();
      if (left <= 0) {
        remove(key);
        return 0;
      }
      return left;
    },
    set(key, value, ttlMs = 60000) {
      const data = JSON.stringify(value);
      const length = data.length + key.length;
      if (length > maxChars) return;
      if (entries.has(key)) remove(key);
      while (entries.size >= 32 || size + length > maxChars)
        remove(entries.keys().next().value);
      entries.set(key, { data, size: length, expires: now() + ttlMs });
      size += length;
    },
  };
}

export function liteCacheKey(query, options = {}) {
  const input = query.trim();
  if (
    options.endpoints ||
    /^https?:\/\//iu.test(input) ||
    /latest|(?<!aria-)current|right now|today|yesterday|recent|breaking|live\b|最新|今天|昨日|实时|本周|直近|今日|actuell?e?|actualité|hoy|aktuell|neueste/iu.test(
      input,
    )
  )
    return;
  return JSON.stringify([
    input,
    options.maxResults ?? 8,
    options.maxProviders ?? null,
    options.timeoutMs ?? 15000,
  ]);
}

export function fullReferenceCacheKey(args, options = {}) {
  // Share only a default automatic route for stable documentation lookups.
  if ((args.mode && args.mode !== 'auto') || args.providers ||
      !/(?:\b(?:docs?|documentation|manual|reference)\b|文档|手册|ドキュメント)/iu.test(args.query) ||
      Object.keys(options ?? {}).some(key => !['maxResults', 'timeoutMs', 'maxProviders'].includes(key))) return;
  const key = liteCacheKey(args.query, {
    maxResults: args.limit ?? options?.maxResults,
    maxProviders: args.maxProviders ?? options?.maxProviders,
    timeoutMs: args.timeoutMs ?? options?.timeoutMs,
  });
  if (key) return 'full:' + key;
}
