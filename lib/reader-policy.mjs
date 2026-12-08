import { discussionReader } from './discussion.mjs';
import { readerOrder, recordReader, unreadableReason } from './reader-quality.mjs';
import { READERS, fetchDirect } from './reader-registry.mjs';
import { publicXPostId, recognizeFxUrl, readTweet, readConversation } from './fxtwitter.mjs';
import { VendorError, withDeadline, throwIfAborted, errorChain, httpErrorCode } from './util.mjs';

// The anonymous Exa reader has one fixed endpoint. Honor its explicit 429
// Retry-After across automatic reads; caller-selected readers still run.
let exaRetryAt = 0;

function plan(context, source, auto) {
  const { options, config } = context;
  const host = source.hostname;
  const selected = options.reader ?? 'auto';
  const raw = config.format === 'raw';
  const registered = Object.entries(READERS).map(([name, run]) => ({
    name, run: signal => run(context, signal),
  }));
  const discussion = raw ? undefined : discussionReader(source, options.replies, async (url, signal) => {
    const page = await fetchDirect(url, signal, config.publicOnly, true, options.dispatcher);
    return JSON.parse(page.text);
  });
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
    const name = raw ? 'direct' : selected;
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
  const auto = config.format !== 'raw' && (context.options.reader ?? 'auto') === 'auto';
  const fx = auto ? fxReader(context, source, signal) : undefined;
  function* readers() {
    if (fx) yield fx;
    yield* plan(context, source, auto);
  }
  for (const reader of readers()) {
    throwIfAborted(signal);
    const started = Date.now();
    if (auto && reader.name === 'exa' && started < exaRetryAt) {
      attempts.push({ extractor: reader.name, ok: false, skipped: true, code: 'RATE_LIMIT',
        reason: 'upstream Retry-After is active', elapsedMs: 0 });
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
    try {
      const page = await withDeadline(reader.run, signal, budget, `${reader.name} extractor`);
      if (!page.image && reader !== fx) {
        const reason = fx && xLoginPage(page)
          ? 'sign-in page instead of the requested public post'
          : unreadableReason(page, config.format === 'raw');
        if (reason)
          throw new VendorError(`${reader.name} produced no usable text: ${reason}`, {
            vendor: reader.name, code: 'EMPTY',
          });
      }
      if (learns) recordReader(host, reader.name, true);
      attempts.push({ extractor: reader.name, ok: true, elapsedMs: Date.now() - started });
      return { ...page, attempts };
    } catch (error) {
      throwIfAborted(signal);
      if (reader.name === 'exa' && error.code === 'RATE_LIMIT' && error.retryAfterMs > 0)
        exaRetryAt = Math.max(exaRetryAt, Date.now() + error.retryAfterMs);
      const terminal = error instanceof VendorError && (['ABORTED', 'BINARY', 'BLOCKED_TARGET', 'POST_ID_MISMATCH'].includes(error.code) ||
        (reader.name === 'direct' && error.code === 'NOT_FOUND'));
      if (learns && !terminal) recordReader(host, reader.name, false);
      attempts.push({ extractor: reader.name, ok: false, elapsedMs: Date.now() - started,
        code: error.code === 'FX_HTTP' ? httpErrorCode(error.status) : error.code,
        reason: errorChain(error) });
      if (terminal) throw Object.assign(error, { attempts });
    }
  }
  const detail = attempts.map(attempt => `${attempt.extractor}: ${attempt.reason}`).join('; ');
  throw Object.assign(new VendorError(`Could not extract readable content from ${target} — ${detail}`, {
    code: 'ALL_EXTRACTORS_FAILED', failover: false,
  }), { attempts });
}
