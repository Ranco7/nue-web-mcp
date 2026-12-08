import { throwIfAborted } from './util.mjs';

// An invocation is one snapshot unless a publisher asks for revalidation or
// declares it already stale. Use the shortest lifetime in a redirect chain.
export function batchReuseUntil({ status, headers }, now = Date.now()) {
  if (![200,301,302,303,307,308].includes(status) || headers.has('set-cookie') ||
      /\bno-cache\b/iu.test(headers.get('pragma') ?? '') ||
      (headers.get('vary') ?? '').split(',').some(key => key.trim() && !/^(?:accept|accept-language|accept-encoding)$/iu.test(key.trim())))
    return 0;
  let lifetime = Infinity;
  // Quoted extension/field values may contain commas that aren't directives.
  const directives = (headers.get('cache-control') ?? '').match(/(?:[^",]|"(?:\\.|[^"\\])*")+/gu) ?? [];
  for (const directive of directives) {
    const [name, ...rest] = directive.trim().split('=');
    const key = name.trim().toLowerCase();
    if (['no-store','no-cache','private'].includes(key)) return 0;
    if (key !== 'max-age' && key !== 's-maxage') continue;
    const match = /^(?:"(\d+)"|(\d+))$/u.exec(rest.join('=').trim());
    if (!match || !Number.isSafeInteger(Number(match[1] ?? match[2]))) return 0;
    lifetime = Math.min(lifetime,Number(match[1] ?? match[2])*1000);
  }
  const date = Date.parse(headers.get('date'));
  const age = headers.get('age') ?? '0';
  if (!/^\d+$/u.test(age) || !Number.isSafeInteger(Number(age))) return 0;
  const ageMs = Math.max(Number(age)*1000,Number.isFinite(date) ? now-date : 0);
  if (Number.isFinite(lifetime)) return now + lifetime - ageMs;
  if (!headers.has('expires')) return Infinity;
  const expires = Date.parse(headers.get('expires'));
  if (!Number.isFinite(expires)) return 0;
  return Number.isFinite(date) ? Math.min(expires,now+(expires-date)-ageMs) : expires;
}
const reusable = doc => doc.batchReuseUntil === undefined || doc.batchReuseUntil > Date.now();

// Fragments never go on the HTTP wire. Reuse only inside this call and only
// for an exact pre-fragment URL shared by two or more requested links.
export function batchDocuments(urls) {
  const groups = new Map(), byUrl = new Map();
  for (const url of urls) {
    const at = url.indexOf('#');
    if (at < 0 || at + 1 === url.length) continue;
    const key = url.slice(0,at);
    const group = groups.get(key);
    if (group) group.push(url);
    else groups.set(key,[url]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    let first, disabled = false;
    async function read(target, signal, load) {
      if (disabled) return {document:await load(),from:target};
      if (!first) {
        // The response headers can rule out reuse before a slow body finishes.
        // Release current waiters immediately; future ones use ordinary reads.
        let release;
        const declined = new Promise(resolve => { release = resolve; });
        const promise = load(() => { disabled = true; release(undefined); });
        first = {target,promise,declined};
        try {
          const document = await promise;
          if (!reusable(document)) { disabled = true; first = undefined; }
          return {document,from:target};
        }
        catch (error) { first = undefined; throw error; }
      }
      const source = first;
      let stop, document;
      try {
        throwIfAborted(signal);
        const stopped = new Promise((_,reject) => {
          stop = () => reject(signal.reason);
          signal.addEventListener('abort',stop,{once:true});
        });
        document = await Promise.race([source.promise,source.declined,stopped]);
        throwIfAborted(signal);
        if (document && reusable(document)) return {document,from:source.target,reused:true};
      } catch {
        // The publisher error or first reader's timeout is not this reader's
        // outcome. Give it its own ordinary attempt within its existing deadline.
        throwIfAborted(signal);
      } finally {
        if (stop) signal.removeEventListener('abort',stop);
      }
      return {document:await load(),from:target};
    }
    for (const url of group) byUrl.set(url,read);
  }
  return byUrl;
}
