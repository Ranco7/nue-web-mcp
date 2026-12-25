import { discussionReader } from './discussion.mjs';
import { readerOrder, recordReader, unreadableReason } from './reader-quality.mjs';
import { READERS, fetchDirect, DIRECT_PARTIAL_SOURCE } from './reader-registry.mjs';
import { publicXPostId, recognizeFxUrl, readTweet, readConversation } from './fxtwitter.mjs';
import { VendorError, withDeadline, throwIfAborted, errorChain, httpErrorCode } from './util.mjs';

// The anonymous Exa reader has one fixed endpoint. Honor its explicit 429
// Retry-After across automatic reads; caller-selected readers still run.
let exaRetryAt = 0;
let exaProbeActive = false;

function plan(context, source, auto, callerSignal) {
  const { options, config } = context;
  const host = source.hostname;
  const selected = options.reader ?? 'auto';
  const raw = config.format === 'raw';
  const directOnly = raw || Boolean(config.encoding);
  const registered = Object.entries(READERS).map(([name, run]) => ({
    name, run: signal => run(context, signal),
  }));
  const discussion = directOnly ? undefined : discussionReader(source, options.replies, async (url, signal) => {
    const page = await fetchDirect(url, signal, config.publicOnly, true, options.dispatcher);
    return JSON.parse(page.text);
  }, callerSignal);
  let candidates;
  if (auto) {
    const primary = registered.filter(reader => reader.name !== 'parallel');
    if (host === 'github.com' || host === 'gist.github.com')
      [primary[0], primary[1]] = [primary[1], primary[0]];
    const ordered = readerOrder(host, primary.map(reader => reader.name));
    candidates = [...(discussion ? [discussion] : []),
      ...ordered.map(name => primary.find(reader => reader.name === name)),
      registered.find(reader => reader.name === 'parallel')];
  } else {
    const name = directOnly ? 'direct' : selected;
    const chosen = registered.find(reader => reader.name === name) ??
      (discussion?.name === name ? discussion : undefined);
    if (!chosen)
      throw new VendorError('Reader is not applicable to this URL or reply selection', { code: 'BAD_REQUEST' });
    candidates = [chosen];
  }
  return candidates.slice(0, options.maxReaders ?? candidates.length);
}

function fxReader({ target, options, config }, source, signal) {
  const post = publicXPostId(source);
  const fxUrl = post
    ? 'https://api.fxtwitter.com/2/' + (options.replies || config.pages > 1 ? 'conversation/' : 'status/') + post
    : target;
  const fx = recognizeFxUrl(fxUrl);
  if (!fx) return undefined;
  const paginated = fx.kind === 'conversation' || fx.kind === 'thread';
  return {
    name: 'fxtwitter',
    budget: config.perExtractorMs * (paginated ? config.pages : 1),
    async run(extractorSignal) {
      const tweet = paginated
        ? await readConversation(fxUrl, fx, { pages: config.pages, callerSignal: signal, bounded: true }, extractorSignal)
        : await readTweet(fxUrl, extractorSignal, options.postCache);
      return { text: tweet.text, title: tweet.title, extractor: 'fxtwitter', tweet: paginated ? {
        id: tweet.tweetId,
        kind: fx.kind,
        cursor: tweet.cursor,
        nextPageUrl: tweet.nextPageUrl,
        pages: tweet.pages,
        cursorExpired: tweet.cursorExpired,
        replyCount: tweet.replyCount,
        partialReason: tweet.partialReason,
        tombstone: tweet.tombstone,
        replyCoverage: fx.kind === 'thread' ? 'not_requested'
          : tweet.partialReason || tweet.cursorExpired ? 'partial'
          : tweet.cursor ? 'more_available' : 'provider_exhausted',
      } : { id: tweet.tweetId, tombstone: tweet.tombstone, replyCoverage: 'not_requested' } };
    },
  };
}

function xLoginPage(page) {
  if (/^(?:log|sign) in to (?:x|twitter)(?:\s*[|/–-].*)?$/iu.test(page.title?.trim() ?? '')) return true;
  if (!page.finalUrl || !URL.canParse(page.finalUrl)) return false;
  const url = new URL(page.finalUrl);
  return /^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/iu.test(url.hostname) &&
    /^\/(?:i\/flow\/)?login\/?$/u.test(url.pathname);
}

export async function readWithPolicy(context, signal) {
  const { target, config } = context;
  const deadline = Date.now() + config.timeoutMs;
  const attempts = [];
  const source = new URL(target);
  const host = source.hostname;
  const auto = config.format !== 'raw' && !config.encoding && (context.options.reader ?? 'auto') === 'auto';
  const fx = auto ? fxReader(context, source, signal) : undefined;
  function* readers() {
    if (fx) yield fx;
    yield* plan(context, source, auto, signal);
  }
  for (const reader of readers()) {
    // A continuation's offsets belong to its original extractor, including
    // internally selected FxTwitter. Do not spend fallback calls on it.
    if (context.options.sourceVersion && !context.options.sourceVersion.startsWith(reader.name + ':')) continue;
    throwIfAborted(signal);
    const started = Date.now();
    const autoExa = auto && reader.name === 'exa';
    if (autoExa && (started < exaRetryAt || exaProbeActive)) {
      attempts.push({ extractor: reader.name, ok: false, skipped: true, code: 'RATE_LIMIT',
        reason: started < exaRetryAt ? 'upstream Retry-After is active' : 'upstream recovery probe in progress', elapsedMs: 0 });
      continue;
    }
    const remaining = deadline - started;
    if (remaining <= 0) {
      attempts.push({ extractor: reader.name, ok: false, code: 'TIMEOUT', reason: 'skipped: total budget spent' });
      continue;
    }
    const regularBudget = auto
      ? Math.min(config.perExtractorMs, Math.max(2500, Math.ceil(config.timeoutMs / 3)))
      : config.perExtractorMs;
    const budget = Math.min(remaining, reader.budget ?? regularBudget);
    const learns = auto && reader !== fx;
    // Only a previously limited reader enters half-open mode. Other pages
    // can fall back immediately instead of waiting for this URL to complete.
    const probeAt = autoExa ? exaRetryAt : 0;
    if (probeAt) exaProbeActive = true;
    try {
      const reasonFor = page => page.image || reader === fx ? undefined : fx && xLoginPage(page)
        ? 'sign-in page instead of the requested public post'
        : unreadableReason(page, config.format === 'raw', { partial: Boolean(page[DIRECT_PARTIAL_SOURCE]) });
      const page = await withDeadline(async inner => {
        let value = await reader.run(inner);
        let reason = reasonFor(value);
        if (reason && value.reusedDocument) {
          // A shared shell/error page is not this URL's own failed acquisition.
          // Give it the direct attempt it would have had, in the same budget.
          value = await fetchDirect(target, inner, config.publicOnly, config.format === 'raw', context.options.dispatcher, {
            previewLimit: context.options.previewLimit,
            rawSvg: config.format === 'raw' && context.options.rawSvg !== false,
            rejectAnubis: config.format === 'raw' && context.options.rejectAnubis === true,
          });
          reason = reasonFor(value);
        }
        if (reason) throw new VendorError(`${reader.name} produced no usable text: ${reason}`, {
          vendor: reader.name, code: 'EMPTY',
        });
        return value;
      }, signal, budget, `${reader.name} extractor`);
      // A new 429 from an explicit/in-flight call takes precedence.
      if (probeAt && exaRetryAt === probeAt) exaRetryAt = 0;
      if (learns && !page.reusedDocument) recordReader(host, reader.name, true);
      attempts.push({ extractor: reader.name, ok: true, elapsedMs: Date.now() - started,
        ...(page.reusedDocument && { reusedDocument: true }) });
      return { ...page, attempts };
    } catch (error) {
      throwIfAborted(signal);
      if (reader.name === 'exa' && error.code === 'RATE_LIMIT' && error.retryAfterMs > 0)
        exaRetryAt = Math.max(exaRetryAt, Date.now() + error.retryAfterMs);
      const terminal = error instanceof VendorError && (
        ['ABORTED', 'BINARY', 'BLOCKED_TARGET', 'POST_ID_MISMATCH'].includes(error.code) ||
        (reader.name === 'direct' && error.code === 'NOT_FOUND') ||
        (error.code === 'AUTH' && error.failover === false)
      );
      if (learns && !terminal) recordReader(host, reader.name, false);
      attempts.push({ extractor: reader.name, ok: false, elapsedMs: Date.now() - started,
        code: error.code === 'FX_HTTP' ? httpErrorCode(error.status) : error.code,
        reason: errorChain(error) });
      if (terminal) throw Object.assign(error, { attempts });
    } finally {
      if (probeAt) exaProbeActive = false;
    }
  }
  const detail = attempts.map(attempt => `${attempt.extractor}: ${attempt.reason}`).join('; ');
  throw Object.assign(new VendorError(`Could not extract readable content from ${target} — ${detail}`, {
    code: 'ALL_EXTRACTORS_FAILED', failover: false,
  }), { attempts });
}
