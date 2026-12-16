import { allowsEquivalentSiteHint, evidenceRequest, explicitSourceLocator, hasExplicitSiteOperator, withinRequestedSource } from './search-evidence.mjs';
import { expandSnippets, snippetOrigin, upstreamExcerpt, upstreamSearchUrls } from './search-excerpts.mjs';
import { commandReference, readCommandReference } from './command-reference.mjs';
import { citationTarget } from './citation-search.mjs';
import { allowsReferencePreference, retrievalProfile } from './search-relevance.mjs';
import { inferIntent, ROUTES, rankGroups, coverage, withVisibleObservations } from './routing.mjs';
import { cleanDisplayUrl, generatedSearchCitation, groupResults, potentiallySyndicated, provenPublicationAddress } from './result-identity.mjs';
import { addCrossWindowDateConflict, additionalPublicationReports, applyPublicationReports } from './publication-dates.mjs';
import { CITATION_VENDOR, SEARCH_VENDORS, VENDOR_ORDER, MAX_RESULTS_LIMIT } from './search-providers.mjs';
import { VendorError, oneLine, withDeadline, throwIfAborted } from './util.mjs';

export { rankResults } from './routing.mjs';
export { parseExaSearchText } from './search-providers.mjs';
export { SEARCH_VENDORS, VENDOR_ORDER, MAX_RESULTS_LIMIT };

/** Defaults merged under the caller's options. */
export const SEARCH_DEFAULTS = Object.freeze({
  maxResults: 8,
  timeoutMs: 15000,
  firstVendor: 'exa',
});

// Only shared, anonymous registry endpoints participate. Explicit provider modes remain caller-controlled.
const retryAfter = new Map();

// A supplement omitted before dispatch is not a provider attempt or failure.
export const officialReferenceBudgetSkipped = Symbol('official reference budget skipped');
export const preserveSearchThrottle = Symbol('preserve observed Full search throttling at deadline');
const confirmedRetryAt = Symbol('deadline after an observed 429');

// On the narrow «document topic, English original please, no Chinese edition»
// shape, do not let /zh override the providers. Extra clauses or quoted
// requirements are outside this ranking exception.
function declinesChineseForEnglishOriginal(query) {
  const shape = query.trim().replace(/[。！？!?]$/u, '');
  const clauses = shape.split(/[，,；;]/u).map(clause => clause.trim());
  if (clauses.length !== 3) return false;
  const [topic, wanted, rejected] = clauses;
  return /^(?:[请請]?(?:查找|找|查|看)\s*)?[A-Za-z][A-Za-z\d ._:/#+()&-]*\s*(?:文[档檔]|手[册冊])$/u.test(topic) &&
    /^(?:[请請]|我)?\s*(?:想[看读讀]|要|只[要看]|给我|給我|找)\s*英文(?:原文|原版)$/u.test(wanted) &&
    /^(?:不要|不需要|请勿|請勿|(?:[请請]\s*)?[别別]|排除)\s*(?:(?:给我|給我|提供|返回)\s*)?(?:[简簡]体|簡體|繁[体體])?中文(?:版本?|文[档檔]|手[册冊])$/u.test(rejected);
}

// Legacy ok flags are routing votes. Count actual batch outcomes separately.
function providerOutcomeCounts(attempts) {
  const counts = { withCandidates: 0, empty: 0, failed: 0 };
  for (const { outcome } of attempts) counts[outcome === 'results' ? 'withCandidates' : outcome]++;
  return counts;
}

const matchesDomain = (host, domain) => host === domain || host.endsWith('.' + domain);
const plainDnsRoot = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;

function equivalentDomainHint(query, include, exclude) {
  // The tool parses structured domains to ASCII. Do not add a hint for any
  // explicitly allowed IDN: an unsegmented query may name a narrower source.
  if (!include?.length || include.some(domain => /(?:^|\.)xn--/u.test(domain))) return;
  const unblocked = [...new Set(include)].filter(domain =>
    !exclude?.some(denied => matchesDomain(domain, denied)));
  const roots = unblocked.filter(domain =>
    !unblocked.some(parent => parent !== domain && matchesDomain(domain, parent)));
  // This is only a retriever hint. A negative child remains a local filter;
  // the caller's actual list still controls scope, ranking and dispatch.
  if (roots.length !== 1 || !plainDnsRoot.test(roots[0])) return;
  const scopes = [...include, ...(exclude ?? [])];
  const relatedHost = host => scopes.some(domain =>
    matchesDomain(host, domain) || matchesDomain(domain, host));
  if (allowsEquivalentSiteHint(query, relatedHost)) return roots[0];
}

/** Rotate the walk order so `first` leads. */
function rotate(order, first) {
  const index = order.indexOf(first);
  if (index <= 0) return order;
  return [...order.slice(index), ...order.slice(0, index)];
}

/**
 * Merge user options with defaults and clamp them to safe ranges.
 *
 * @param {Record<string, unknown>} [options]
 */
export function resolveSearchOptions(options = {}) {
  const maxResults = Number(options.maxResults ?? SEARCH_DEFAULTS.maxResults);
  const timeoutMs = Number(options.timeoutMs ?? SEARCH_DEFAULTS.timeoutMs);
  const firstVendor =
    Object.hasOwn(SEARCH_VENDORS, options.firstVendor)
      ? options.firstVendor
      : SEARCH_DEFAULTS.firstVendor;
  return {
    maxResults: Number.isFinite(maxResults)
      ? Math.min(Math.max(Math.trunc(maxResults), 1), MAX_RESULTS_LIMIT)
      : SEARCH_DEFAULTS.maxResults,
    timeoutMs: Number.isFinite(timeoutMs)
      ? Math.min(Math.max(Math.trunc(timeoutMs), 1000), 60000)
      : SEARCH_DEFAULTS.timeoutMs,
    firstVendor,
    endpoints: options.endpoints && typeof options.endpoints === 'object' ? options.endpoints : {},
  };
}

/**
 * Search the web through the keyless vendor walk.
 *
 * @param {string} query - the user's query.
 * @param {object} [options] - see {@link resolveSearchOptions}.
 * @param {AbortSignal} [signal] - caller cancellation.
 * @returns {Promise<{ results: object[], truncated: boolean, vendor: string, attempts: {vendor: string, ok: boolean, reason?: string}[] }>}
 */
export function webSearch(query, options = {}, signal) {
  return runSearch(query, options, signal, false);
}

export function simpleSearch(query, options = {}, signal) {
  const { endpoints, maxResults, timeoutMs, maxProviders, referenceDispatcher } = options;
  return runSearch(query, { endpoints, maxResults, timeoutMs, maxProviders, referenceDispatcher }, signal, true);
}

async function runSearch(query, options, signal, simple) {
  throwIfAborted(signal);
  const cleanQuery = typeof query === 'string' ? query.trim() : '';
  if (cleanQuery.length === 0) {
    throw new VendorError('Search query must not be empty', {
      code: 'BAD_REQUEST',
      failover: false,
    });
  }
  const config = resolveSearchOptions(options);
  const mode = simple ? 'simple' : options.mode ?? 'auto';
  const profile = retrievalProfile(cleanQuery);
  const automatic = simple || mode === 'auto';
  const evidence = automatic ? evidenceRequest(cleanQuery, profile, simple ? undefined : options.intent,
    Boolean(options.includeDomains?.length || options.excludeDomains?.length)) : undefined;
  const inferred = inferIntent(cleanQuery, simple ? {} : options);
  const intent = !options.intent && inferred === 'fact' && profile?.repository ? 'developer' : inferred;
  const localized = /中文(?:版|文档|手册)|(?:文档|手册)中文|simplified chinese/i.test(cleanQuery);
  const route = simple && intent === 'developer' && evidence.issueAndRelease
    ? ['exa', ...ROUTES.developer.filter(key => key !== 'exa')]
    : !simple && intent === 'developer' && localized
    ? ['parallel', 'exa', 'keenable'] : ROUTES[intent];
  const registry = simple && citationTarget(cleanQuery) ? { ...SEARCH_VENDORS, citation: CITATION_VENDOR } : SEARCH_VENDORS;
  let order = registry !== SEARCH_VENDORS ? ['citation', ...route] : simple ? route : options.providers ?? rotate(VENDOR_ORDER, config.firstVendor);
  if (!['simple', 'auto', 'single', 'merge'].includes(mode) || (!simple && mode === 'simple') ||
      !Array.isArray(order) || !order.length ||
      order.some(key => !Object.hasOwn(registry, key)) ||
      new Set(order).size !== order.length || (mode === 'single' && order.length !== 1) ||
      !Object.hasOwn(ROUTES, intent) ||
      (options.maxProviders !== undefined && (!Number.isInteger(options.maxProviders) || options.maxProviders < 1)) ||
      (options.since && options.until && options.since > options.until)) {
    throw new VendorError('Invalid search options. Single mode requires exactly one provider.', { code: 'BAD_REQUEST' });
  }
  const primary = options.providers ?? (options.firstVendor
    ? [config.firstVendor, ...route.filter(key => key !== config.firstVendor)] : route);
  if (mode === 'auto') order = [...primary, ...VENDOR_ORDER.filter(key => !primary.includes(key))];
  const cooling = new Set(automatic ? order.filter(key =>
    !config.endpoints[key] && (retryAfter.get(key) ?? 0) > Date.now()) : []);
  const available = order.filter(key => !cooling.has(key)).slice(0, options.maxProviders ?? order.length);
  const commandTarget = automatic && intent !== 'recent' && profile?.documents && !profile.locale &&
    !profile.versions.length && !options.providers && !options.maxProviders &&
    !options.since && !options.until && !options.includeDomains?.length && !options.excludeDomains?.length &&
    !evidence?.domain && !options.endpoints && commandReference(cleanQuery);
  if (!available.length && !commandTarget)
    throw Object.assign(new VendorError('All routed providers are in their Retry-After interval', {code:'RATE_LIMIT'}), {attemptCount: 0});
  const deadline = performance.now() + config.timeoutMs;
  const dateWindow = Boolean(options.since || options.until);
  // Count the provider rows that actually reach this filter, before merging URLs.
  const candidateRows = dateWindow ? { considered: 0, inWindow: 0, outsideWindow: 0, withoutUsableDate: 0 } : undefined;
  const filtered = options.includeDomains?.length || options.excludeDomains?.length || dateWindow;
  const queryParts = [cleanQuery];
  const implicitSource = !options.includeDomains?.length && !options.excludeDomains?.length ? evidence : undefined;
  // Only the new visit-ID rule depends on the literal selector independent of
  // mode and domain overrides. Legacy display cleaning follows the applied scope.
  const preserveVisitId = Boolean(automatic ? evidence.sourceLocator : explicitSourceLocator(cleanQuery));
  const identityOptions = { preserveVisitId };
  const cleanLinks = mode === 'auto' && !implicitSource?.sourceLocator;
  if (implicitSource?.searchSite) queryParts.push('site:' + implicitSource.searchSite);
  if (options.includeDomains?.length === 1) queryParts.push('site:' + options.includeDomains[0]);
  else {
    const hint = equivalentDomainHint(cleanQuery, options.includeDomains, options.excludeDomains);
    if (hint) queryParts.push('site:' + hint);
  }

  const canUseResolvedCache = Boolean(
    !simple && mode === 'auto' && options.referenceCache && options.referenceCacheKey &&
    typeof options.referenceCache.remainingTtl === 'function' &&
    cooling.size === 0 && !commandTarget && !dateWindow &&
    !options.includeDomains?.length && !options.excludeDomains?.length &&
    !options.intent && !options.firstVendor && !options.providers,
  );
  const resolvedCacheKey = canUseResolvedCache
    ? 'resolved/' + options.referenceCacheKey + '/' + config.maxResults + '/' + available.join(',')
    : undefined;
  if (resolvedCacheKey) {
    const savedResolved = options.referenceCache.get(resolvedCacheKey);
    if (savedResolved && Array.isArray(savedResolved.providerKeys) &&
        savedResolved.providerKeys.every(k => options.referenceCache.remainingTtl(k + '/' + options.referenceCacheKey) > 0)) {
      const { result, symbols } = savedResolved;
      if (Array.isArray(result?.results) && Array.isArray(symbols)) {
        for (let i = 0; i < result.results.length; i++) {
          const sym = symbols[i];
          if (!sym) continue;
          const row = result.results[i];
          if (sym.upstreamExcerpt !== undefined) row[upstreamExcerpt] = sym.upstreamExcerpt;
          if (sym.snippetOrigin !== undefined) row[snippetOrigin] = sym.snippetOrigin;
          if (sym.upstreamSearchUrls !== undefined) row[upstreamSearchUrls] = sym.upstreamSearchUrls;
          if (sym.generatedSearchCitation) row[generatedSearchCitation] = true;
          if (sym.additionalPublicationReports !== undefined) row[additionalPublicationReports] = sym.additionalPublicationReports;
        }
      }
      return result;
    }
  }

  async function attempt(key, perVendor) {
    const vendor = registry[key];
    const start = performance.now();
    let emptyReason = 'no_matches';
    try {
      const configured = config.endpoints[key];
      const endpoint = typeof configured === 'string' && /^https?:\/\//u.test(configured)
        ? configured.replace(/\/+$/u, '') : undefined;
      const batchKey = options.referenceCache && options.referenceCacheKey && key + '/' + options.referenceCacheKey;
      const saved = batchKey && options.referenceCache.get(batchKey);
      let results;
      if (saved) {
        results = saved.rows;
        results.forEach((row, i) => {
          if (saved.excerpts[i]) row[upstreamExcerpt] = saved.excerpts[i];
        });
      } else {
        const observeThrottle = options[preserveSearchThrottle] && mode === 'auto' && key === 'firecrawl' &&
          options.endpoints === undefined;
        let observedRetryAt = 0;
        results = await withDeadline(s => vendor.search({
          endpoint, query: queryParts.join(' '),
          retainEvidence: true,
          snippetQuery: automatic ? cleanQuery : undefined,
          objective: evidence ? [evidence.objective, ...queryParts.slice(1)].join(' ') : undefined,
          limit: filtered ? MAX_RESULTS_LIMIT : config.maxResults, signal: s,
          ...(observeThrottle && { observeRetryAt: until => { observedRetryAt = until; } }),
        }), signal, perVendor, vendor.label, {
          hard: true,
          ...(observeThrottle && { timeoutError: () => observedRetryAt > Date.now() ?
            Object.assign(new VendorError('Retry-After; body timeout', {
              vendor: vendor.label, code: 'RATE_LIMIT', status: 429,
            }), { [confirmedRetryAt]: observedRetryAt }) : undefined }),
        });
      }
      if (mode === 'auto' && !results.length)
        throw new VendorError('No usable results', { vendor: vendor.label, code: 'EMPTY' });
      const usable = automatic ? results.filter(row => {
        const informative = value => value && value !== row.url && !/^(?:n\/a|null|untitled)$/i.test(value);
        return informative(row.title) || informative(row.snippet);
      }) : results;
      if (results.length && !usable.length)
        throw new VendorError('Provider returned only untitled URLs without evidence', { vendor: vendor.label, code: 'INVALID_RESPONSE' });
      const sourceRows = implicitSource?.domain ? usable.filter(row => withinRequestedSource(row, implicitSource)) : usable;
      if (usable.length && !sourceRows.length) {
        emptyReason = 'source_scope';
        throw new VendorError('No result from the requested source', { vendor: vendor.label, code: 'EMPTY' });
      }
      const dateReports = [];
      const kept = sourceRows.filter(row => {
        const host = new URL(row.url).hostname;
        if (options.includeDomains?.length && !options.includeDomains.some(d => matchesDomain(host,d))) return false;
        if (options.excludeDomains?.some(d => matchesDomain(host,d))) return false;
        if (!dateWindow) return true;
        candidateRows.considered++;
        const ts = Date.parse(row.publishedAt);
        if (!Number.isFinite(ts)) {
          candidateRows.withoutUsableDate++;
          return false;
        }
        const day = new Date(ts).toISOString().slice(0,10);
        const inWindow = (!options.since || day >= options.since) && (!options.until || day <= options.until);
        dateReports.push({url:row.url,date:row.publishedAt,provider:key,kind:'provider_reported',inWindow});
        candidateRows[inWindow ? 'inWindow' : 'outsideWindow']++;
        return inWindow;
      });
      // Cache each source independently. Retry failures normally and let the
      // current routing and ranking policy merge the healthy sources each time.
      if (batchKey && !saved && kept.length)
        options.referenceCache.set(batchKey, { rows: results, excerpts: results.map(row => row[upstreamExcerpt]) });
      return { key, results: kept, dateReports, info: {
        vendor: vendor.label, ok: true, elapsedMs: Math.round(performance.now() - start), count: kept.length,
        ...(saved && { cached: true }),
        ...(kept.length ? { outcome: 'results' }
          : { outcome: 'empty', code: 'EMPTY', emptyReason: sourceRows.length ? 'filters' : emptyReason }),
      } };
    } catch (error) {
      throwIfAborted(signal);
      if (!(error instanceof VendorError) || error.code === 'ABORTED') throw error;
      if (error.code === 'RATE_LIMIT' && !config.endpoints[key]) {
        const until = error[confirmedRetryAt] ?? (error.retryAfterMs && Date.now() + error.retryAfterMs);
        if (until) retryAfter.set(key, Math.max(retryAfter.get(key) ?? 0, until));
      }
      const elapsedMs = Math.round(performance.now() - start);
      if (error.code === 'EMPTY') {
        // Keep the legacy routing vote; a valid empty response is not a failed request.
        const ok = mode !== 'auto';
        return { key, ...(ok ? {} : { error }), results: [], info: {
          vendor: vendor.label, ok, count: 0, code: 'EMPTY', outcome: 'empty', emptyReason, elapsedMs,
          ...(ok ? {} : {reason: oneLine(error.message, 250)}),
        } };
      }
      return { key, error, results: [], info: {
        vendor: vendor.label, ok: false, code: error.code, outcome: 'failed',
        reason: oneLine(error.message, 250), elapsedMs,
      } };
    }
  }

  const batches = [], groups = [];
  let stopReason;
  if (simple) {
    for (const [index, key] of available.entries()) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) { stopReason = 'deadline'; break; }
      const share = Math.floor(remaining / (available.length - index));
      const batch = await attempt(key, Math.max(1, Math.min(key === 'citation' ? 2000 : 6500, share)));
      batches.push(batch);
      if (batch.results.length) { stopReason = 'first_results'; break; }
      if (batch.error && !batch.error.failover) { stopReason = 'terminal_provider_error'; break; }
    }
  }

  // Coverage uses the single-source scope actually enforced by the reader.
  const scoped = Boolean(options.includeDomains?.length === 1 || implicitSource?.domain);
  let covered, dispatchRows;
  const width = mode === 'auto' ? Math.max(1, primary.filter(key => !cooling.has(key)).length) : available.length;
  for (let i = 0; !simple && i < available.length;) {
    if (performance.now() >= deadline) { stopReason = 'deadline'; break; }
    const wave = available.slice(i, i + (i === 0 ? width : 1));
    const remaining = deadline - performance.now();
    const budget = Math.max(1, Math.min(remaining, mode === 'auto' && order.length > 1 ? 6500 : config.timeoutMs));
    const replies = await Promise.all(wave.map(key => attempt(key, budget)));
    batches.push(...replies);
    groupResults(replies, groups, false, identityOptions);
    i += wave.length;
    dispatchRows=rankGroups(groups,MAX_RESULTS_LIMIT).results;
    covered=coverage(dispatchRows,cleanQuery,config.maxResults,scoped,false);
    const preferredFailed = mode === 'auto' && batches.slice(0, width).some(batch => !batch.info.ok);
    const successful = batches.filter(batch => batch.results.length > 0).length;
    const targetProviders = preferredFailed ? Math.min(width, available.length) : 1;
    const expected = Math.max(Math.min(width, available.length), batches.length);
    const succeeded = batches.filter(batch => batch.info.ok).length;
    covered = {...covered, content_sufficient: covered.sufficient,
      provider_coverage: { expected, attempted: batches.length, succeeded, fraction: succeeded / expected },
      successfulProviders: successful, targetProviders};
    if(mode!=='auto'){stopReason='explicit_mode';break;}
    if(batches.some(batch=>batch.error&&!batch.error.failover)){stopReason='terminal_provider_error';break;}
    if(covered.content_sufficient&&successful>=targetProviders){stopReason='candidate_sufficient';break;}
  }
  throwIfAborted(signal);
  // Record the dispatch decision before later ranking can re-assess coverage.
  const skipped = order.filter(key => !batches.some(batch => batch.key === key));
  const skipReasons = Object.fromEntries(skipped.map(key => [key, cooling.has(key) ? 'retry_after' :
    !available.includes(key) ? 'max_providers' : stopReason]));
  const vendorAttempts = batches.map(batch => batch.info);
  const elapsedBudget = deadline - performance.now();
  const enoughReferenceBudget = elapsedBudget >= 200;
  const needsReference = commandTarget &&
      (enoughReferenceBudget || (!simple && options.timeoutMs !== undefined)) &&
      !batches.some(batch => batch.results.some(row => commandTarget.matchesUrl(row.url))) &&
      !batches.some(batch => batch.error && !batch.error.failover);
  if (needsReference && enoughReferenceBudget) {
    const start = performance.now();
    let result;
    let error;
    try {
      result = await withDeadline(
        inner => readCommandReference(commandTarget, cleanQuery, options.referenceDispatcher, inner),
        signal, Math.min(elapsedBudget, 2200), 'Official command reference', { hard: true },
      );
    } catch (failure) {
      throwIfAborted(signal);
      if (!(failure instanceof VendorError)) throw failure;
      error = failure;
    }
    const batch = {
      key: 'official-reference', results: result ? [result] : [],
      info: {
        vendor: 'Official command reference', ok: Boolean(result),
        elapsedMs: Math.round(performance.now() - start), count: Number(Boolean(result)),
        outcome: result ? 'results' : error ? 'failed' : 'empty',
        ...(!result && { code: error?.code ?? 'EMPTY' }),
      },
    };
    batches.push(batch);
    if (!simple && result) groupResults([batch], groups, false, identityOptions);
    if (result) profile.commandTarget = commandTarget;
  }
  if (!available.length && !profile?.commandTarget)
    throw Object.assign(new VendorError('All routed providers are in their Retry-After interval', { code: 'RATE_LIMIT' }),
      { attemptCount: 0 });
  const attempts = batches.map(batch => batch.info);
  const terminal = batches.find(batch => batch.error && !batch.error.failover);
  if (terminal && (simple || !attempts.some(info => info.ok))) throw Object.assign(terminal.error, {attemptCount: attempts.length});
  if (mode === 'single' && batches[0]?.error) throw batches[0].error;
  // Exhausted legitimate zero hits are not ALL_VENDORS_FAILED. A mixed outage
  // and empty lookup keeps the old failure contract rather than claiming absence.
  const allEmpty = vendorAttempts.length > 0 && vendorAttempts.every(info => info.outcome === 'empty');
  if (!allEmpty && !attempts.some(info => info.ok)) {
    const reason = attempts.map(info => `${info.vendor} [${info.code}]: ${info.reason}`).join('; ');
    throw Object.assign(new VendorError(reason || 'Total search deadline reached', {
      code: reason ? 'ALL_VENDORS_FAILED' : 'TIMEOUT', failover: false,
    }), {attemptCount: attempts.length, attempts});
  }
  // Detect shared announcement bodies for ranking and reported evidence,
  // not for dispatch: a stricter count must not implicitly buy another query.
  const deliveryGroups=simple||potentiallySyndicated(groups)?groupResults(batches, [], true, identityOptions):groups;
  if (!simple) {
    // Count post-dedup candidates, not result rows or extra snippets. Shared
    // candidates can still supply new snippets; this is not a relevance metric.
    const counts = new Map(batches.map(({key}) => [key, {exclusive: 0, shared: 0}]));
    for (const group of deliveryGroups) {
      const keys = new Set(group.map(item => item.key));
      for (const key of keys) counts.get(key)[keys.size === 1 ? 'exclusive' : 'shared']++;
    }
    for (const {key,info} of batches) {
      if (info.outcome === 'results') info.candidateEntities = counts.get(key);
    }
  }
  const ranked = rankGroups(deliveryGroups, config.maxResults, {
    diversify: mode === 'auto' && !scoped,
    localized: mode === 'auto' && localized && allowsReferencePreference(cleanQuery) &&
      !declinesChineseForEnglishOriginal(cleanQuery),
    canonicalLinks: !scoped && !options.includeDomains?.length && !options.excludeDomains?.length,
    profile: automatic ? profile : undefined,
    evidence,
    evidenceQuery: batches.length > 1 ? cleanQuery : undefined,
    cleanLinks, preserveVisitId,
  });
  if(dateWindow){
    // Keep disagreements for a returned source without restoring a filtered
    // result's rank, text, URL, or effect on provider dispatch.
    const byUrl = new Map(), inWindowByUrl = new Map(), excludedByPublication = new Map();
    const joinPublicationDates = !hasExplicitSiteOperator(cleanQuery);
    function remember(map, key, report) {
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(report);
    }
    for(const batch of batches)for(const report of batch.dateReports ?? []){
      const {url,inWindow,...date}=report;
      remember(byUrl, url, date);
      if (!joinPublicationDates) continue; // An explicit site/path is not a publication-wide selection.
      if (inWindow) remember(inWindowByUrl, url, date);
      else {
        const publication = provenPublicationAddress(url);
        if (publication) remember(excludedByPublication, publication, date);
      }
    }
    const joinTrackingDates = cleanLinks && !preserveVisitId;
    const aliasesByCitation = new Map();
    if (joinTrackingDates) for (const url of byUrl.keys()) {
      const citation = cleanDisplayUrl(url);
      if (!aliasesByCitation.has(citation)) aliasesByCitation.set(citation, []);
      aliasesByCitation.get(citation).push(url);
    }
    for(const row of ranked.results){
      const dates = new Map();
      for(const value of row.publicationDates ?? [])dates.set(value.provider+'|'+value.date,value);
      const alternates = row.alternateUrls ?? [], originals = row[upstreamSearchUrls];
      const urls = new Set([row.url,...alternates,...(originals ?? [])]);
      if (joinTrackingDates) {
        // Both sides use the same tracking cleanup, applied to actual source
        // addresses. A manufactured canonical link must not widen this join.
        const sources = originals ?? (row[generatedSearchCitation] ? alternates : [...urls]);
        for (const source of sources)
          for (const alias of aliasesByCitation.get(cleanDisplayUrl(source)) ?? []) urls.add(alias);
      }
      for(const url of urls)
        for(const value of byUrl.get(url) ?? [])dates.set(value.provider+'|'+value.date,value);
      applyPublicationReports(row, [...dates.values()]);
      if (!row.dateConflict && excludedByPublication.size) {
        // Only the actual selected URL can anchor a new publication witness.
        // Alternate URLs may have grouped on less conclusive evidence.
        const selected = originals?.[0] ?? (!row[generatedSearchCitation] ? row.url : undefined);
        const retained = inWindowByUrl.get(selected)?.find(report => report.date === row.publishedAt);
        const excluded = retained && excludedByPublication.get(provenPublicationAddress(selected));
        if (excluded) addCrossWindowDateConflict(row, retained, excluded);
      }
    }
  }
  expandSnippets(ranked.results, cleanQuery, automatic);
  if(covered){
    const selected={entities:ranked.results.length,...coverage(ranked.results,cleanQuery,config.maxResults,scoped)};
    const assessment=coverage(deliveryGroups===groups&&!profile?.commandTarget?dispatchRows:rankGroups(deliveryGroups,MAX_RESULTS_LIMIT).results,cleanQuery,config.maxResults,scoped);
    const candidatePool={entities:deliveryGroups.length,evaluated:Math.min(deliveryGroups.length,MAX_RESULTS_LIMIT),...assessment};
    if(stopReason==='candidate_sufficient'&&!assessment.sufficient)stopReason='dispatch_gate_kept';
    covered={...covered,...assessment,basis:'term_overlap',content_sufficient:assessment.sufficient,candidatePool,selected,returned:{...selected},limit:config.maxResults,scoped,stopReason:stopReason??
      (performance.now()>=deadline?'deadline':'provider_limit')};
    // Describe the provider-independent URL filter that actually ran. An issuer
    // name in prose is not a verified publisher, nor is a URL a verified answer.
    const scope = options.includeDomains?.length === 1 ? { host: options.includeDomains[0] } :
      implicitSource?.domain ? { host: implicitSource.domain, pathPrefix: implicitSource.sourcePath, locator: implicitSource.sourceLocator } : undefined;
    covered=withVisibleObservations(covered,ranked.results,cleanQuery,scope);
  }
  const excerptPreview=ranked.results.some(r=>r[upstreamExcerpt]&&
    (r[upstreamExcerpt].truncated||(r[upstreamExcerpt].text!==r.snippet)));
  const truncation={resultLimit:ranked.truncated,responseBudget:false,excerptPreview};
  const finalResult = {
    skipped,
    ...(skipped.length && { skipReasons }),
    ...(dateWindow && { dateFilter: {
      ...(options.since && { since: options.since }), ...(options.until && { until: options.until }),
      basis: 'provider_reported_publishedAt', updatedAt: 'not_assessed', eventDate: 'not_assessed', candidateRows,
    } }),
    ...(cooling.size ? {rateLimitedProviders:[...cooling]} : {}),
    ...ranked,
    attempts, mode, intent, coverage: covered, truncation,
    ...(!simple && vendorAttempts.length && { providerOutcomes: providerOutcomeCounts(vendorAttempts) }),
    // A display-normalized URL can expose the command page even when the
    // stricter pre-ranking match would still allow the supplemental read.
    ...(needsReference && !enoughReferenceBudget &&
      !ranked.results.some(row => commandTarget.matchesUrl(row.url)) &&
      { [officialReferenceBudgetSkipped]: true }),
    vendor: batches.find(batch => batch.results.length)?.info.vendor,
  };
  if (resolvedCacheKey && !needsReference && batches.length > 0 &&
      batches.every(b => b.info.ok && b.results.length > 0)) {
    let minTtl = Infinity;
    for (const b of batches) {
      const ttl = options.referenceCache.remainingTtl(b.key + '/' + options.referenceCacheKey);
      if (ttl < minTtl) minTtl = ttl;
    }
    if (minTtl > 0 && Number.isFinite(minTtl)) {
      const cachedResult = {
        ...finalResult,
        attempts: finalResult.attempts.map(info => ({ ...info, cached: true, elapsedMs: 0 })),
      };
      const symbols = ranked.results.map(row => {
        const sym = {};
        let hasAny = false;
        if (row[upstreamExcerpt] !== undefined) { sym.upstreamExcerpt = row[upstreamExcerpt]; hasAny = true; }
        if (row[snippetOrigin] !== undefined) { sym.snippetOrigin = row[snippetOrigin]; hasAny = true; }
        if (row[upstreamSearchUrls] !== undefined) { sym.upstreamSearchUrls = row[upstreamSearchUrls]; hasAny = true; }
        if (row[generatedSearchCitation]) { sym.generatedSearchCitation = true; hasAny = true; }
        if (row[additionalPublicationReports] !== undefined) { sym.additionalPublicationReports = row[additionalPublicationReports]; hasAny = true; }
        return hasAny ? sym : null;
      });
      options.referenceCache.set(resolvedCacheKey, {
        providerKeys: batches.map(b => b.key),
        result: cachedResult,
        symbols,
      }, minTtl);
    }
  }
  return finalResult;
}
