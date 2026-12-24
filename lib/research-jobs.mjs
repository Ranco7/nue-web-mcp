import {
  mkdir,
  link,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { jobCaps } from './tool-budgets.mjs';
import { adjacentAnchorDocuments } from './batch-documents.mjs';
import { webSearch } from './search.mjs';
import { normalizeUrl, SOURCE_EVIDENCE_REGION, SOURCE_TEXT_FORMAT, webFetch } from './fetch.mjs';
import { evidenceFragment, findEvidencePassages, findPassages, quotedEvidenceQuery } from './passages.mjs';
import { DIRECT_COMPLETE_RESPONSE, DIRECT_PARTIAL_SOURCE } from './reader-registry.mjs';
import { directObservationLabel } from './direct-representation.mjs';
import { RESEARCH_SECTION_PROOF, verifiedResearchPassage, visibleResearchText } from './research-evidence.mjs';
import {
  acquiredSectionLocation, cloneResearchCheckpoint, decodeResearchCheckpoint, encodeResearchCheckpoint,
  hasSectionAcquisition, withSectionAcquisition,
} from './research-checkpoint-proof.mjs';
import { pageIdentity, samePage } from './result-identity.mjs';
import { unscopedDocumentUrl } from './page-url.mjs';
import { VendorError } from './util.mjs';

const active = new Map(),
  starting = new Set();
const defaultRoot = join(
  process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
  'chatgpt-web-tools',
  'research',
);
const day = 86400000;
const researchReadChars = 20000;
const limits = (a) => ({
  maxProviders: a.maxProviders ?? 4,
  maxPages: a.maxPages ?? 4,
});
const file = (root, id) => join(root, id + '.json');
function alive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    if (e.code === 'EPERM') return true;
    throw e;
  }
}

// Install a complete owner record atomically. Skip abandoned generations after a crash.
async function claim(root, id) {
  const temp = file(root, id) + '.' + crypto.randomUUID() + '.tmp';
  await writeFile(temp, String(process.pid), { flag: 'wx', mode: 0o600 });
  try {
    for (let generation = 0; ; generation++) {
      const path = file(root, id) + '.claim.' + generation;
      try {
        await link(temp, path);
        return path;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      try {
        if (alive(Number(await readFile(path, 'utf8')))) return;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        generation--;
      }
    }
  } finally {
    await rm(temp, { force: true });
  }
}
async function persist(root, job) {
  job.updatedAt = new Date().toISOString();
  const path = file(root, job.threadId);
  const temp = path + '.' + crypto.randomUUID() + '.tmp';
  await writeFile(temp, encodeResearchCheckpoint(job), { mode: 0o600 });
  await rename(temp, path);
}
async function load(root, id) {
  if (!/^[a-f0-9-]{36}$/i.test(id ?? ''))
    throw Error('BAD_REQUEST: valid threadId required');
  try {
    return decodeResearchCheckpoint(await readFile(file(root, id), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') throw Error('THREAD_NOT_FOUND');
    throw e;
  }
}
function topics(row) {
  return row.queries ?? [row.query];
}

const retryableCodes = new Set(['RATE_LIMIT', 'TIMEOUT', 'NETWORK', 'UPSTREAM']);

function pendingFailures(job) {
  return {
    searches: job.errors.filter(row => row.retryable && row.query !== undefined),
    pages: job.errors.filter(row => row.retryable && row.url !== undefined),
  };
}

function recordOutcome(job, key, value, error) {
  const previous = job.errors.find(row => row[key] === value);
  job.errors = job.errors.filter(row => row[key] !== value);
  if (!error) return;
  const retryable = retryableCodes.has(error.code) ||
    error.attempts?.some(attempt => retryableCodes.has(attempt.code));
  job.errors.push({
    [key]: value,
    error: error.message.slice(0, 400),
    ...(error.code ? { code: error.code } : {}),
    ...(retryable ? { retryable: true, failedAttempts: previous ? (previous.failedAttempts ?? 1) + 1 : 1 } : {}),
  });
}

function coverage(job, pending = pendingFailures(job)) {
  return job.queries.map((query, index) => {
    const rows = job.queue.filter(r => topics(r).includes(query));
    const read = job.queue.slice(0, job.nextPage).filter(r => topics(r).includes(query)).length;
    const matching = job.sources.filter(r => topics(r).includes(query));
    const sources = matching.length;
    const quotedSources = matching.filter(r => (r.query === query && r.passages?.length) ||
      r.relatedPassages?.some(group => group.query === query && group.passages.length)).length;
    const searched = index < job.nextQuery;
    const unread = rows.length - read;
    const searchPending = pending.searches.some(row => row.query === query);
    const searchFailed = job.errors.some(row => row.query === query);
    const pagesPending = pending.pages.some(failure => rows.some(row => row.url === failure.url));
    const gap = !searched ? 'not_searched' : searchPending ? 'search_retry_pending'
      : searchFailed ? 'search_failed' : !rows.length ? 'no_candidates' : pagesPending ? 'read_retry_pending'
      : !sources ? (unread ? 'no_source_yet' : 'no_readable_source')
      : unread ? 'unread_candidates' : undefined;
    return { query, searched, candidates: rows.length, pagesAttempted: read, sources, quotedSources, unread, ...(gap ? { gap } : {}),
      ...(sources && !quotedSources ? { evidenceGap: 'no_recorded_matching_passage' } : {}) };
  });
}

function selectNextPage(job) {
  const pending = coverage(job).filter(row => row.unread > 0);
  pending.sort((a, b) => a.pagesAttempted - b.pagesAttempted);
  const selected = job.queue.findIndex((row, i) => i >= job.nextPage && topics(row).includes(pending[0].query));
  // Keep the finished prefix intact, including in pre-0.5.4 checkpoints.
  if (selected !== job.nextPage) {
    const [row] = job.queue.splice(selected, 1);
    job.queue.splice(job.nextPage, 0, row);
  }
  return job.queue[job.nextPage];
}

function hasQuote(source, query) {
  return Boolean(source.query === query && source.passages?.length ||
    source.relatedPassages?.some(group => group.query === query && group.passages.length));
}

function attachRelated(source, group) {
  if (!group.passages.length || hasQuote(source, group.query)) return;
  (source.relatedPassages ??= []).push(group);
}

function unresolvedQueries(job) {
  return new Set([...job.queries.slice(job.nextQuery), ...pendingFailures(job).searches.map(x => x.query)]);
}

// Page limits charge an attempt before I/O. The finished candidate prefix does
// not advance on retries, nor while the first read of a candidate is pending.
function pageProgress(job) {
  const charged = job.used.pages;
  // A rolling downgrade can leave the optional fields present but stale if
  // an older worker resumes this job. Do not turn those gaps into retries.
  const ledgerComplete = job.settledPageAttempts !== undefined &&
    job.queue.reduce((n, row) => n + (row.chargedPageAttempts ?? 0), 0) === charged;
  return {
    chargedAttempts: charged,
    remainingAttempts: job.budget.maxPages - charged,
    ...(ledgerComplete ? {
      settledAttempts: job.settledPageAttempts,
      unconfirmedAttempts: charged - job.settledPageAttempts,
      retryAttempts: charged - job.queue.filter(row => row.chargedPageAttempts).length,
    } : {}),
    processedCandidates: job.nextPage,
    pendingCandidates: job.queue.length - job.nextPage,
    deduplicatedSources: job.sources.length,
  };
}

function checkpointPendingLocation(source, group) {
  if (group.url !== source.url || acquiredSectionLocation(group)) return group;
  // A legacy pending group on its exact acquisition URL can borrow that
  // row's proof, but not a merged page's coordinates or redirect.
  const scope = source.passageScope;
  if (scope?.kind === 'fragment' && group.passages.every(p => verifiedResearchPassage(scope, p)))
    return withSectionAcquisition({ ...group }, undefined, true);
  const documentUrl = unscopedDocumentUrl(group.url, source.finalUrl, source.reader);
  return documentUrl ? withSectionAcquisition({ ...group }, undefined, documentUrl) : group;
}

function researchReference(record, documentUrl, sectionProof) {
  if (documentUrl)
    return { ...record, url: documentUrl, requestedUrl: record.url, fragmentStatus: 'unresolved' };
  // Non-enumerable, so neither the public state nor its JSON archive gains
  // a field solely used to rank passages in this response.
  if (sectionProof) Object.defineProperty(record, RESEARCH_SECTION_PROOF, { value: sectionProof });
  return record;
}

function researchSourceView(record) {
  const { fingerprintText, searchTitle, pendingPassages, relatedPassages, ...source } = record;
  // source.url also links the durable page queue to this acquired
  // representation. Only the outward view switches to a citation address.
  const documentUrl = source.contentKind !== 'image' && source.passageScope?.kind !== 'fragment' &&
    unscopedDocumentUrl(source.url, source.finalUrl, source.reader);
  // Old Direct records have no completeness attestation. Keep their text,
  // coordinates and citation, but do not give them the verified rank bonus.
  const rankSection = hasSectionAcquisition(record) || (source.reader && source.reader !== 'direct');
  const view = researchReference(source, documentUrl, rankSection && source.passageScope);
  if (documentUrl) view.finalUrl = source.reader === 'direct' && source.finalUrl ? documentUrl : undefined;
  if (relatedPassages) view.relatedPassages = relatedPassages.map(savedGroup => {
    const location = acquiredSectionLocation(savedGroup);
    const verified = location === true;
    const document = verified ? undefined : location ?? unscopedDocumentUrl(savedGroup.url);
    return researchReference({ ...savedGroup }, document, verified && hasSectionAcquisition(savedGroup));
  });
  return view;
}

function state(job) {
  const unfinished = ['budget_exhausted', 'interrupted', 'retry_pending'].includes(job.status);
  const pending = pendingFailures(job);
  const byQuery = coverage(job, pending);
  const partial = unfinished || (['completed', 'no_evidence'].includes(job.status) &&
    byQuery.some(row => !row.quotedSources));
  let nextAction;
  if (unfinished) {
    const searchLeft = job.queries.length - job.nextQuery + pending.searches.length;
    const pagesLeft = job.queue.length - job.nextPage + pending.pages.length;
    const candidate = { action: 'resume', threadId: job.threadId };
    if (searchLeft && job.used.providers >= job.budget.maxProviders && job.budget.maxProviders < jobCaps.maxProviders)
      candidate.maxProviders = Math.min(jobCaps.maxProviders, job.used.providers + searchLeft);
    if ((pagesLeft || searchLeft) && job.used.pages >= job.budget.maxPages && job.budget.maxPages < jobCaps.maxPages)
      candidate.maxPages = Math.min(jobCaps.maxPages, job.used.pages + Math.max(1, Math.min(4, pagesLeft || searchLeft)));
    const canSearch = searchLeft && (candidate.maxProviders || job.used.providers < job.budget.maxProviders);
    const canRead = pagesLeft && (candidate.maxPages || job.used.pages < job.budget.maxPages);
    if (canSearch || canRead || job.status === 'interrupted') nextAction = candidate;
  }
  return {
    threadId: job.threadId,
    status: job.status,
    phase: job.phase,
    partial, resumable: Boolean(nextAction), coverage: byQuery,
    ...(nextAction ? { nextAction } : {}),
    budget: job.budget,
    used: job.used,
    pageProgress: pageProgress(job),
    queries: job.queries,
    nextQuery: job.nextQuery,
    sources: job.sources.map(researchSourceView),
    updatedAt: job.updatedAt,
    remainingPages: job.queue.length - job.nextPage,
    ...(pending.searches.length || pending.pages.length ? {
      pendingRetries: { searches: pending.searches.length, pages: pending.pages.length },
    } : {}),
    errors: job.errors,
  };
}
async function run(root, job, config, resume) {
  const retry = resume ? pendingFailures(job) : { searches: [], pages: [] };
  // A run owns its snapshot: retries and later resume calls must read anew.
  const documents = adjacentAnchorDocuments();

  async function searchOne(query, searchesLeft) {
    const remaining = job.budget.maxProviders - job.used.providers;
    const reserve = Math.min(4, Math.ceil(remaining / searchesLeft));
    job.used.providers += reserve;
    await persist(root, job);
    try {
      const found = await webSearch(query, {
        ...config.search,
        maxProviders: reserve,
        mode: 'auto',
        maxResults: 12,
        timeoutMs: 12000,
      });
      job.used.providers -= reserve - found.attempts.length;
      const identities = job.queue.map(pageIdentity);
      for (const r of found.results) {
        const identity = pageIdentity(r);
        const existing = identities.findIndex(other => samePage(other, identity));
        if (existing >= 0) {
          const shared = job.queue[existing];
          shared.queries = [...new Set([...topics(shared), query])];
          const source = job.sources.find(r => r.url === (shared.sourceUrl ?? shared.url));
          if (source) {
            source.queries = [...new Set([...topics(source), query])];
            const recorded = source.pendingPassages?.find(group => group.query === query);
            if (recorded) attachRelated(source, checkpointPendingLocation(source, recorded));
          }
          continue;
        }
        identities.push(identity);
        job.queue.push({ url: r.url, title: r.title, snippet: r.snippet, publishedAt: r.publishedAt, query });
      }
      recordOutcome(job, 'query', query);
    } catch (e) {
      if (Number.isInteger(e.attemptCount)) job.used.providers -= reserve - e.attemptCount;
      recordOutcome(job, 'query', query, e);
    }
  }

  async function readOne(row, retrying = false) {
    const independent = retrying || row.chargedPageAttempts > 0;
    const attempt = ++job.used.pages;
    // Older checkpoints cannot reconstruct an interrupted reservation or a
    // completed retry. Only publish the breakdown for jobs tracked from start.
    const tracked = job.settledPageAttempts !== undefined;
    if (tracked) row.chargedPageAttempts = (row.chargedPageAttempts ?? 0) + 1;
    await persist(root, job);
    let successfulAnchor = false;
    try {
      const anchored = Boolean(evidenceFragment(row.url));
      const batchDocument = documents.forAnchor(anchored && !independent &&
        config.fetch?.format !== 'raw' && !config.fetch?.sourceVersion ? row.url : undefined);
      const page = await webFetch(normalizeUrl(row.url, true), {
        ...config.fetch,
        batchDocument,
        publicOnly: true,
        apiKey: undefined,
        maxReaders: 2,
        maxChars: researchReadChars,
        maxPartialChars: researchReadChars,
        reportDirectPartial: true,
        captureSource: anchored,
        captureEvidenceRegion: anchored,
        timeoutMs: 12000,
      });
      const observedStatus = page[DIRECT_PARTIAL_SOURCE];
      if (!page.image && observedStatus) {
        // An observation may begin inside markup and cannot supply passage
        // offsets, a section proof, or a dedup fingerprint.
        const reason = observedStatus === 206 ? 'Direct reader returned only an HTTP 206 fragment' :
          `Direct reader received ${directObservationLabel(observedStatus)}`;
        throw new VendorError(reason + '; source passages were not verified', {
          vendor: 'direct', code: 'PARTIAL_RESPONSE',
          ...(typeof observedStatus === 'number' && { status: observedStatus }), failover: false,
        });
      }
      const region = page[SOURCE_EVIDENCE_REGION];
      const scoped = region?.kind === 'fragment';
      const proofAttempt = scoped && (page.extractor !== 'direct' || page[DIRECT_COMPLETE_RESPONSE]) ? attempt : undefined;
      const passageScope = scoped && { kind: region.kind, start: region.start, end: region.end };
      const text = scoped ? region.text : page.text.slice(0, researchReadChars);
      // Rank or verify against visible text, but keep the literal reader
      // representation and its UTF-16 offsets in every returned passage.
      const rightClipped = !scoped && (page.truncated || text.length < page.text.length);
      const visible = visibleResearchText(text, page[SOURCE_TEXT_FORMAT], rightClipped);
      const passages = query => (scoped || quotedEvidenceQuery(query) !== undefined
        ? findEvidencePassages(text, query, scoped ? region.start : 0, visible)
        : findPassages(text, query, true, visible)).slice(0, 2);
      const documentUrl = !scoped && unscopedDocumentUrl(row.url, page.finalUrl, page.extractor);
      // Related hits can come from a different acquisition than their
      // enclosing source. Keep that acquisition's proof through later merges
      // and resumes. Old groups without proof can only cite a document.
      const groupFor = (query, hits = passages(query)) => withSectionAcquisition({
        query, url: row.url, passages: hits,
      }, proofAttempt, scoped ? true : documentUrl);
      const source = withSectionAcquisition({
        url: row.url, query: row.query, queries: topics(row),
        ...(page.finalUrl && page.finalUrl !== row.url ? { finalUrl: page.finalUrl } : {}),
        ...(passageScope && { passageScope }),
        title: page.title,
        reader: page.extractor,
        contentKind: page.image
          ? 'image'
          : page.extractor === 'parallel'
            ? 'excerpts'
            : 'text',
        preview: text.slice(0, 500),
        passages: passages(row.query),
        truncated: page.truncated || text.length < page.text.length,
        ...(topics(row).length > 1 ? { relatedPassages: topics(row).filter(q => q !== row.query)
          .map(query => groupFor(query)) } : {}),
      }, proofAttempt);
      // A later query may discover this same page after we've already spent
      // its read budget. Retain only short focused quotes for pending queries,
      // hidden until a later search actually links that query to the page.
      const pendingPassages = [...unresolvedQueries(job)].filter(q=>!topics(row).includes(q))
        .map(query => groupFor(query))
        .filter(group=>group.passages.length);
      const material = pageIdentity({...row, title: row.title || page.title, matchText: page.text.slice(0, 3200)});
      const known = job.sources.find(s => samePage(material, pageIdentity({
        ...s, title: s.searchTitle || s.title, matchText: s.fingerprintText || s.preview,
      })));
      if (known) {
        row.sourceUrl = known.url;
        known.queries = [...new Set([...topics(known), ...topics(row)])];
        attachRelated(known, groupFor(source.query, source.passages));
        for(const group of source.relatedPassages ?? [])attachRelated(known, group);
        for(const group of pendingPassages) {
          if(!known.pendingPassages?.some(p=>p.query===group.query))
            (known.pendingPassages ??= []).push(group);
        }
      } else job.sources.push(Object.assign(source, {searchTitle:row.title, publishedAt:row.publishedAt,
        fingerprintText:page.text.slice(0,3200), ...(pendingPassages.length ? {pendingPassages} : {})}));
      recordOutcome(job, 'url', row.url);
      successfulAnchor = scoped && page.extractor === 'direct' && !page.truncated;
    } catch (e) {
      recordOutcome(job, 'url', row.url, e);
    } finally {
      documents.complete(successfulAnchor);
    }
    if (tracked) job.settledPageAttempts++;
  }

  try {
    while (job.nextQuery < job.queries.length && job.used.providers < job.budget.maxProviders) {
      await searchOne(job.queries[job.nextQuery], job.queries.length - job.nextQuery + retry.searches.length);
      job.nextQuery++;
      await persist(root, job);
    }
    for (const [index, { query }] of retry.searches.entries()) {
      if (job.used.providers >= job.budget.maxProviders) break;
      await searchOne(query, retry.searches.length - index);
      await persist(root, job);
    }

    job.phase = 'reading';
    const retryByUrl = new Map(retry.pages.map(row => [row.url, row]));
    const retryPages = new Set(job.queue.slice(0, job.nextPage).filter(row => retryByUrl.has(row.url)));
    // Give each uncovered query a chance to recover a known candidate before
    // spending the new budget on more candidates. Prefer only the first
    // retry of a page so repeated failures can't starve unread candidates.
    const uncovered = new Set(coverage(job).filter(row => !row.quotedSources).map(row => row.query));
    for (const row of retryPages) {
      if (job.used.pages >= job.budget.maxPages || !uncovered.size) break;
      if ((retryByUrl.get(row.url).failedAttempts ?? 1) > 1 ||
          !topics(row).some(query => uncovered.has(query))) continue;
      for (const query of topics(row)) uncovered.delete(query);
      retryPages.delete(row);
      await readOne(row, true);
      await persist(root, job);
    }
    while (job.nextPage < job.queue.length && job.used.pages < job.budget.maxPages) {
      await readOne(selectNextPage(job));
      job.nextPage++;
      await persist(root, job);
    }
    for (const row of retryPages) {
      if (job.used.pages >= job.budget.maxPages) break;
      await readOne(row, true);
      await persist(root, job);
    }

    const pending = pendingFailures(job);
    const unresolved = unresolvedQueries(job);
    for(const source of job.sources) if(source.pendingPassages){
      source.pendingPassages = source.pendingPassages.filter(group=>unresolved.has(group.query));
      if(!source.pendingPassages.length)delete source.pendingPassages;
    }
    job.status =
      job.nextQuery < job.queries.length || job.nextPage < job.queue.length
        ? 'budget_exhausted'
        : pending.searches.length || pending.pages.length
          ? 'retry_pending'
          : job.sources.length
            ? 'completed'
            : 'no_evidence';
  } catch (e) {
    job.status = 'interrupted';
    job.errors.push({ error: e.message.slice(0, 400) });
  }
  await persist(root, job);
}
async function makeRoom(root) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  let count = 0;
  for (const name of await readdir(root)) {
    if (!/^[a-f0-9-]{36}\.json(?:\.[a-f0-9-]+\.tmp|\.claim\.\d+)?$/i.test(name))
      continue;
    const path = join(root, name);
    try {
      if (
        (await stat(path)).mtimeMs < Date.now() - day &&
        !active.has(name.slice(0, 36))
      )
        await rm(path, { force: true });
      else if (name.endsWith('.json')) count++;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  if (count >= 128) throw Error('RESEARCH_BUSY: checkpoint storage is full');
}
export async function researchJob(args, config) {
  const root = config.researchDir ?? defaultRoot;
  if (args.action === 'plan')
    return {
      status: 'planned',
      budget: limits(args),
      unit: 'provider searches and page reads',
      maxReadersPerPage: 2,
      maxQueries: 4,
      hostedAgentCredits: 0,
    };
  if (args.action === 'status') {
    const orphaned = job => job.status === 'running' &&
      !active.has(job.threadId) && !starting.has(job.threadId) &&
      (job.owner === process.pid || !alive(job.owner));
    let job = await load(root, args.threadId);
    if (orphaned(job)) {
      // readFile can finish with the old inode after an atomic replacement.
      // A finished writer drops its lease after persisting, so re-read before
      // calling a stale 'running' observation an interruption.
      job = await load(root, args.threadId);
      if (orphaned(job)) job.status = 'interrupted';
    }
    return state(job);
  }
  const id = args.action === 'start' ? crypto.randomUUID() : args.threadId;
  const finishing = active.get(id);
  if (finishing) {
    const snapshot = await load(root, id);
    if (snapshot.status === 'running') return state(snapshot);
    // The final checkpoint can be visible just before its writer releases the lease.
    await finishing;
  }
  if (starting.has(id)) return state(await load(root, id));
  if (active.size + starting.size >= 2)
    throw Error('RESEARCH_BUSY: two jobs are already running');
  starting.add(id);
  let lease;
  try {
    let job;
    if (args.action === 'start') {
      const queries = [
        ...new Set([args.query, ...(args.queries ?? [])].filter(Boolean)),
      ];
      if (!queries.length || queries.length > 4)
        throw Error('BAD_REQUEST: supply one to four queries');
      await makeRoom(root);
      job = {
        threadId: id,
        status: 'running',
        phase: 'searching',
        queries,
        nextQuery: 0,
        nextPage: 0,
        queue: [],
        sources: [],
        used: { providers: 0, pages: 0 },
        settledPageAttempts: 0,
        budget: limits(args),
        errors: [],
      };
    } else {
      await load(root, id);
      lease = await claim(root, id);
      job = await load(root, id);
      if (!lease) return state(job);
      if (['completed', 'no_evidence'].includes(job.status)) return state(job);
      job.budget.maxPages = Math.max(job.budget.maxPages, args.maxPages ?? 0);
      job.budget.maxProviders = Math.max(
        job.budget.maxProviders,
        args.maxProviders ?? 0,
      );
      job.status = 'running';
      job.phase = job.nextQuery < job.queries.length || pendingFailures(job).searches.length
        ? 'searching' : 'reading';
    }
    lease ??= await claim(root, id);
    job.owner = process.pid;
    await persist(root, job);
    const response = state(cloneResearchCheckpoint(job));
    const acquired = lease;
    const task = run(root, job, config, args.action === 'resume')
      .finally(() => rm(acquired, { force: true }))
      .catch((e) =>
        console.error('Research checkpoint write failed:', e.message),
      )
      .finally(() => active.delete(id));
    active.set(id, task);
    lease = undefined;
    return response;
  } finally {
    if (lease) await rm(lease, { force: true });
    starting.delete(id);
  }
}
