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

const VOLATILE_QUERY =
  /latest|(?<!aria-)current|right now|today|yesterday|recent|breaking|live\b|最新|今天|昨日|实时|本周|直近|今日|actuell?e?|actualité|hoy|aktuell|neueste/iu;
const REFERENCE_QUERY =
  /(?:\b(?:docs?|documentation|manual|reference)\b|文档|手册|ドキュメント)/iu;

export function fullReferenceCacheKey(args, options = {}) {
  // Share only a default automatic route for stable documentation lookups.
  const input = args.query.trim();
  if (
    (args.mode && args.mode !== 'auto') ||
    args.providers ||
    !REFERENCE_QUERY.test(input) ||
    /^https?:\/\//iu.test(input) ||
    VOLATILE_QUERY.test(input) ||
    Object.keys(options ?? {}).some(key => !['maxResults', 'timeoutMs', 'maxProviders'].includes(key))
  )
    return;
  return 'full:' + JSON.stringify([
    input,
    args.limit ?? options?.maxResults ?? 8,
    args.maxProviders ?? options?.maxProviders ?? null,
    args.timeoutMs ?? options?.timeoutMs ?? 15000,
  ]);
}
