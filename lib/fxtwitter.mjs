/**
 * FxTwitter adapter: turn a tweet-API JSON blob into readable text.
 *
 * FxTwitter and its mirrors (vx/fixupx) expose a JSON view of a tweet at
 * `https://api.fxtwitter.com/2/status/<id>`. That is the easiest way to read a
 * tweet without a Twitter account, which is why people paste those links into a
 * chat — but the response is a dense envelope, and a model reading it raw burns
 * context on field names.
 *
 * The schema below follows the **official FxEmbed OpenAPI spec**
 * (<https://docs.fxembed.com/api/twitter/operations/2statusid/>), not a guess
 * from one sample response. Two consequences matter:
 *
 * - `status` is a discriminated union: it is either a real post (`type:
 *   'status'`) or a **tombstone** (`type: 'tombstone'`, with `reason` one of
 *   deleted/suspended/private/blocked/unavailable). A tombstone has no `text`,
 *   no `author`, no engagement — it must be reported as such, not rendered as an
 *   empty tweet.
 * - `quote` can be either a full recursive post *or* a tombstone, so the quoted
 *   block is rendered through the same union check.
 *
 * @module fxtwitter
 */

import { readBoundedBytes, throwIfAborted, userAgent, VendorError } from './util.mjs';

const maxResponseBytes = 12 * 1024 * 1024;
const decoder = new TextDecoder();

/**
 * Hosts that serve the FxTwitter-style tweet JSON.
 *
 * Kept to the documented API hosts: a regular `x.com` URL is HTML and belongs to
 * the generic extractors.
 */
const FX_HOSTS = new Set([
  'api.fxtwitter.com',
  'api.vxtwitter.com',
  'api.fixupx.com',
  'api.d.fxtwitter.com',
]);

/** `GET /2/status/{id}` — the documented v2 path. */
const V2_STATUS_PATH = /^\/2\/status\/(\d{2,20})\/?$/u;
/** Legacy `/:handle/status/:id` path, still supported for compatibility. */
const LEGACY_STATUS_PATH = /^\/(?:[^/]+\/)?status(?:es)?\/(\d{2,20})\/?$/u;
/** `GET /2/conversation/{id}` — a post plus other users' replies, paginated. */
const V2_CONVERSATION_PATH = /^\/2\/conversation\/(\d{2,20})\/?$/u;
/** `GET /2/thread/{id}` — the author's unrolled thread; no pagination needed. */
const V2_THREAD_PATH = /^\/2\/thread\/(\d{2,20})\/?$/u;

export function publicXPostId(url) {
  if (!/^(?:(?:www|mobile)\.)?(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com)$/iu.test(url.hostname))
    return undefined;
  return /^\/(?:[\w]+|i\/web)\/status\/(\d{2,20})(?:\/(?:photo|video)\/[1-9]\d?)?\/?$/u.exec(url.pathname)?.[1];
}

/** Documented `reason` values for an unavailable post. */
const TOMBSTONE_REASONS = Object.freeze({
  deleted: '该推文已被删除',
  suspended: '该账号已被封禁',
  private: '该账号已设为私密',
  blocked: '该账号屏蔽了访问',
  unavailable: '该推文当前不可用',
});

/**
 * Decide whether a URL should be handled by this adapter.
 *
 * Three documented endpoints are recognized, and they differ in what they
 * return, so the kind has to travel with the match:
 *
 * - `status` — a single post.
 * - `thread` — the author's unrolled chain. Complete in one response.
 * - `conversation` — a post plus other users' replies, **paginated** via
 *   `cursor.bottom`; the caller decides whether to walk further.
 *
 * @param {string} rawUrl
 * @returns {{ host: string, tweetId: string, version: 'v2' | 'legacy', kind: 'status' | 'thread' | 'conversation', cursor: string } | undefined}
 */
export function recognizeFxUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (!FX_HOSTS.has(parsed.hostname) || !['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password)
    return undefined;

  // A caller-supplied cursor lets `fetch` resume a conversation page without
  // having to rebuild the URL itself.
  const cursor = parsed.searchParams.get('cursor') ?? '';
  const rankingMode = parsed.searchParams.get('ranking_mode');
  const base = { host: parsed.hostname, cursor, ...(rankingMode ? { rankingMode } : {}) };

  const conversation = V2_CONVERSATION_PATH.exec(parsed.pathname);
  if (conversation !== null) {
    return { ...base, tweetId: conversation[1], version: 'v2', kind: 'conversation' };
  }
  const thread = V2_THREAD_PATH.exec(parsed.pathname);
  if (thread !== null) {
    return { ...base, tweetId: thread[1], version: 'v2', kind: 'thread' };
  }
  const v2 = V2_STATUS_PATH.exec(parsed.pathname);
  if (v2 !== null) {
    return { ...base, tweetId: v2[1], version: 'v2', kind: 'status' };
  }
  const legacy = LEGACY_STATUS_PATH.exec(parsed.pathname);
  if (legacy !== null) {
    return { ...base, tweetId: legacy[1], version: 'legacy', kind: 'status' };
  }
  return undefined;
}

/**
 * Parse an FxTwitter response body and decide whether it carries a post.
 *
 * The endpoint has three traps, all documented or observed:
 *
 * 1. A bad path still answers **HTTP 200** with `{ code: 200, message: 'OK' }`
 *    and no `status` key.
 * 2. Some error paths answer HTTP 200 with an **HTML** page instead of JSON.
 * 3. Per the spec, `code` mirrors upstream errors *inside* a 200 response, so
 *    `status: { type: 'tombstone' }` is a well-formed error, not a post.
 *
 * @param {string} body
 * @returns {{ envelope: object, post: object } | { envelope: object, tombstone: object } | undefined}
 */
export function parseFxPayload(body) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (payload === null || typeof payload !== 'object') return undefined;
  const status = payload.status ?? payload.tweet ?? normalizeVxPost(payload);
  if (!isObject(status)) return undefined;
  if (status.type === 'tombstone') return { envelope: payload, tombstone: status };
  if (status.type !== undefined && status.type !== 'status') return undefined;
  if (typeof status.id !== 'string' && typeof status.id !== 'number') return undefined;
  return { envelope: payload, post: status };
}

function postId(id) {
  if (typeof id === 'number' && Number.isSafeInteger(id)) id = String(id);
  return typeof id === 'string' && /^\d{2,20}$/u.test(id) ? id.replace(/^0+(?=\d)/u, '') : undefined;
}

function normalizeVxPost(payload) {
  if (!postId(payload.tweetID) || typeof payload.text !== 'string') return undefined;
  return {
    id: payload.tweetID, url: payload.tweetURL, text: payload.text, lang: payload.lang,
    author: { name: payload.user_name, screen_name: payload.user_screen_name },
    created_timestamp: payload.date_epoch,
    created_at: payload.date, likes: payload.likes, replies: payload.replies,
    reposts: payload.retweets,
    media: Array.isArray(payload.media_extended) ? { all: payload.media_extended.filter(isObject) } : undefined,
  };
}

function matchesPost(post, expectedId) {
  if (!expectedId || !post) return true;
  if (post.type === 'tombstone' && post.id == null) return true;
  return postId(post.id) === postId(expectedId);
}

/** Format an integer with thousands separators, or `''` when absent. */
function count(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '';
}

/** True when a value is a usable object (not null, not an array). */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Format an FxTwitter timestamp into ISO-8601 UTC.
 *
 * `created_timestamp` is the Unix-seconds value and is authoritative;
 * `created_at` (the old `Mon Oct 19 14:33:17 +0000 2026` format) is the
 * fallback for the rare response that omits the numeric field.
 *
 * @param {object} post
 * @returns {string} ISO string, or `''` when neither field is usable.
 */
export function formatTimestamp(post) {
  const stamp = post?.created_timestamp;
  if (typeof stamp === 'number' && Number.isFinite(stamp) && stamp > 0) {
    const fromUnix = new Date(stamp * 1000);
    if (!Number.isNaN(fromUnix.getTime())) return fromUnix.toISOString();
  }
  const createdAt = post?.created_at;
  if (typeof createdAt === 'string' && createdAt.length > 0) {
    const parsed = new Date(createdAt);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return '';
}

/**
 * Describe one media item across every documented shape.
 *
 * The spec has four distinct media shapes: `photos[]` / `videos[]` items,
 * `all[]` (the union of both), `external` (an outbound link preview), and
 * `mosaic` (an image collage). `altText` is worth surfacing: it is often the
 * only machine-readable description of an image.
 *
 * @param {object} media
 * @returns {string[]} one or more description lines.
 */
function describeMedia(media) {
  const lines = [];
  const type = typeof media?.type === 'string' ? media.type : 'media';

  if (type === 'mosaic_photo') {
    const variants = isObject(media?.formats) ? Object.entries(media.formats) : [];
    const urls = variants
      .filter(([, url]) => typeof url === 'string' && url.length > 0)
      .map(([format, url]) => `${format}: ${url}`);
    lines.push(`- mosaic (多图拼接)${media?.width && media?.height ? ` ${media.width}x${media.height}` : ''}`);
    for (const url of urls) lines.push(`  ${url}`);
    return lines;
  }

  if (type === 'external') {
    const url = typeof media?.url === 'string' ? media.url : '';
    const thumb = typeof media?.thumbnail_url === 'string' ? media.thumbnail_url : '';
    lines.push(`- external (外链卡片): ${url}`);
    if (thumb.length > 0) lines.push(`  缩略图: ${thumb}`);
    return lines;
  }

  const isVideo = type === 'video' || (Array.isArray(media?.formats) && type !== 'gif');
  const size = [media?.width, media?.height]
    .filter((value) => typeof value === 'number')
    .join('x');
  const dimensions = size.length > 0 ? ` ${size}` : '';
  const label = type === 'gif' ? 'gif' : isVideo ? 'video' : 'photo';
  const url = typeof media?.url === 'string' ? media.url : '';
  const duration = typeof media?.duration === 'number' ? ` (${media.duration}s)` : '';
  lines.push(`- ${label}${dimensions}${duration}: ${url}`);

  const thumbnail = typeof media?.thumbnail_url === 'string' ? media.thumbnail_url : '';
  if (isVideo && thumbnail.length > 0) lines.push(`  缩略图: ${thumbnail}`);

  const alt = typeof media?.altText === 'string' ? media.altText.trim() : '';
  if (alt.length > 0) lines.push(`  替代文本: ${alt}`);

  return lines;
}

/**
 * Collect every media item from the documented containers, de-duplicated.
 *
 * `all` is the union of photos and videos, so it is preferred when present;
 * `external` and `mosaic` are separate slots that may coexist with it.
 *
 * @param {object} post
 * @returns {object[]}
 */
export function collectMedia(post) {
  const media = post?.media;
  if (!isObject(media)) return [];
  const candidates = Array.isArray(media.all)
    ? [...media.all]
    : [
        ...(Array.isArray(media.photos) ? media.photos : []),
        ...(Array.isArray(media.videos) ? media.videos : []),
      ];
  if (isObject(media.external)) candidates.push(media.external);
  if (isObject(media.mosaic)) candidates.push(media.mosaic);

  const seen = new Set();
  const items = [];
  for (const item of candidates) {
    const key =
      (typeof item?.url === 'string' ? item.url : '') ||
      (typeof item?.id === 'string' ? `id:${item.id}` : '') ||
      JSON.stringify(item).slice(0, 80);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  return items;
}

/**
 * Render a tombstone (unavailable post) as one line.
 *
 * @param {object} tombstone
 * @returns {string}
 */
function renderTombstone(tombstone) {
  const reason = typeof tombstone?.reason === 'string' ? tombstone.reason : 'unavailable';
  const human = TOMBSTONE_REASONS[reason] ?? '该推文不可用';
  const message = typeof tombstone?.message === 'string' ? tombstone.message.trim() : '';
  const url = typeof tombstone?.url === 'string' ? tombstone.url : '';
  return [
    `**推文不可用**：${human}（reason: ${reason}）`,
    ...(message.length > 0 ? [`说明: ${message}`] : []),
    ...(url.length > 0 ? [`链接: ${url}`] : []),
  ].join('\n');
}

// v2 supplies the parent handle and status ID independently. Never infer a
// parent from an @mention or from a reply's position in the ranked listing.
function replyTarget(post) {
  const parent = post.replying_to;
  if (!isObject(parent)) return '';
  const handle = typeof parent.screen_name === 'string' && parent.screen_name ? '@' + parent.screen_name : '';
  const id = postId(parent.status);
  return [handle, id && '父推文 ' + id].filter(Boolean).join(' · ');
}

function postLocation(post, label = '链接') {
  if (typeof post.url === 'string' && post.url) return label + ': ' + post.url;
  const id = postId(post.id);
  return id ? '推文 ID: ' + id : '';
}

/**
 * Render a quoted post, handling both the recursive-post and tombstone shapes.
 *
 * @param {object} quote
 * @returns {string[]}
 */
function renderQuote(quote) {
  if (!isObject(quote)) return [];
  const lines = ['', '## 引用推文', ''];
  if (quote.type === 'tombstone') {
    lines.push(renderTombstone(quote));
    return lines;
  }
  const author = isObject(quote.author) ? quote.author : {};
  const name = typeof author.name === 'string' ? author.name : '';
  const handle = typeof author.screen_name === 'string' ? `@${author.screen_name}` : '';
  const who = [name, handle].filter((part) => part.length > 0).join(' ');
  if (who.length > 0) lines.push(`作者: ${who}`);
  if (typeof quote.text === 'string' && quote.text.length > 0) lines.push('', quote.text);
  if (typeof quote.url === 'string' && quote.url.length > 0) lines.push('', `链接: ${quote.url}`);
  for (const item of collectMedia(quote)) lines.push(...describeMedia(item));
  return lines;
}

/**
 * Render a poll, which the spec exposes as `poll.choices[]`.
 *
 * @param {object} poll
 * @returns {string[]}
 */
function renderPoll(poll) {
  if (!isObject(poll) || !Array.isArray(poll.choices)) return [];
  const lines = ['', `## 投票（共 ${count(poll.total_votes) || '?'} 票）`, ''];
  for (const choice of poll.choices) {
    const label = typeof choice?.label === 'string' ? choice.label : '?';
    const percentage = typeof choice?.percentage === 'number' ? `${choice.percentage}%` : '';
    const votes = typeof choice?.count === 'number' ? `${count(choice.count)} 票` : '';
    lines.push(`- ${label}: ${[percentage, votes].filter((part) => part.length > 0).join(' / ')}`);
  }
  if (typeof poll.ends_at === 'string' && poll.ends_at.length > 0) {
    lines.push('', `结束时间: ${poll.ends_at}`);
    if (typeof poll.time_left_en === 'string' && poll.time_left_en.length > 0) {
      lines.push(`剩余: ${poll.time_left_en}`);
    }
  }
  return lines;
}

/**
 * Render the whole FxTwitter payload as compact Markdown.
 *
 * Output is flat and label-prefixed on purpose: it is read by a language model,
 * so stable labels matter more than pretty layout. Every optional block is
 * guarded by a type check — the envelope is a union, and a missing field must
 * degrade to "absent", never to the string `undefined`.
 *
 * @param {{ post?: object, tombstone?: object, envelope: object }} parsed
 * @returns {string}
 */
export function renderTweet(parsed) {
  if (parsed.tombstone !== undefined) {
    return `# 推文不可用\n\n${renderTombstone(parsed.tombstone)}`;
  }

  const post = parsed.post;
  const author = isObject(post.author) ? post.author : {};
  const lines = [];

  const name = typeof author.name === 'string' ? author.name : '';
  const handle = typeof author.screen_name === 'string' ? `@${author.screen_name}` : '';
  const who = [name, handle].filter((part) => part.length > 0).join(' ');
  lines.push(`# ${who.length > 0 ? who : 'Tweet'}`, '');

  if (who.length > 0) {
    const verified = author.verification?.verified === true;
    const kind = typeof author.verification?.type === 'string' ? author.verification.type : '';
    lines.push(`作者: ${who}${verified ? ` ✓${kind.length > 0 ? ` (${kind})` : ''}` : ''}`);
  }
  if (typeof author.followers === 'number') lines.push(`关注者: ${count(author.followers)}`);
  if (typeof author.description === 'string' && author.description.trim().length > 0) {
    lines.push(`简介: ${author.description.replace(/\s+/gu, ' ').trim().slice(0, 200)}`);
  }

  const timestamp = formatTimestamp(post);
  if (timestamp.length > 0) lines.push(`发布时间: ${timestamp}`);
  if (typeof post.lang === 'string' && post.lang.length > 0) lines.push(`语言: ${post.lang}`);

  // Per the spec `text` is required and already display-ready; `raw_text.text`
  // keeps entity links inline and is only a fallback for odd responses.
  const bodyText =
    (typeof post.text === 'string' && post.text.length > 0 ? post.text : undefined) ??
    (typeof post.raw_text?.text === 'string' ? post.raw_text.text : '');
  if (bodyText.length > 0) {
    lines.push('', '## 正文', '', bodyText);
  } else {
    lines.push('', '## 正文', '', '(该推文没有文本内容，可能只有媒体)');
  }

  const engagement = [
    typeof post.views === 'number' ? `浏览 ${count(post.views)}` : '',
    typeof post.likes === 'number' ? `赞 ${count(post.likes)}` : '',
    typeof post.reposts === 'number' ? `转发 ${count(post.reposts)}` : '',
    typeof post.replies === 'number' ? `回复 ${count(post.replies)}` : '',
    typeof post.quotes === 'number' ? `引用 ${count(post.quotes)}` : '',
    typeof post.bookmarks === 'number' ? `书签 ${count(post.bookmarks)}` : '',
  ].filter((part) => part.length > 0);
  if (engagement.length > 0) lines.push('', `互动: ${engagement.join(' · ')}`);

  const media = collectMedia(post);
  if (media.length > 0) {
    lines.push('', `## 媒体 (${media.length})`, '');
    for (const item of media) lines.push(...describeMedia(item));
  }

  lines.push(...renderPoll(post.poll));

  const parent = replyTarget(post);
  if (parent) lines.push('', '回复: ' + parent);

  // Only present when the request asked for `?lang=`.
  if (isObject(post.translation)) {
    const translated = typeof post.translation.text === 'string' ? post.translation.text : '';
    const targetLang = typeof post.translation.target_lang === 'string' ? post.translation.target_lang : '';
    if (translated.length > 0) {
      lines.push('', `## 译文${targetLang.length > 0 ? `（${targetLang}）` : ''}`, '', translated);
    }
  }

  // A community note lives on the post itself; quote it when present.
  if (isObject(post.community_note) && typeof post.community_note.text === 'string') {
    const note = post.community_note.text.trim();
    if (note.length > 0) lines.push('', '## 社区笔记', '', note);
  }

  if (isObject(post.quote)) lines.push(...renderQuote(post.quote));

  if (post.is_note_tweet === true) lines.push('', '（这是一条长推文 note tweet）');
  if (post.possibly_sensitive === true) lines.push('敏感内容标记: 是');

  const location = postLocation(post, '原始链接');
  if (location) lines.push('', location);

  return lines.join('\n').replace(/\n{3,}/gu, '\n\n').trim();
}

/**
 * Fetch a tweet through the FxTwitter API host and render it.
 *
 * @param {string} url - an `api.fxtwitter.com`-style URL.
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<{ text: string, title: string, raw: string, tweetId: string, tombstone: boolean }>}
 * @throws {Error} when the endpoint does not return a post envelope.
 */
export async function readTweet(url, signal, cache) {
  signal?.throwIfAborted();
  const endpoint = new URL(url);
  const expectedId = recognizeFxUrl(url)?.tweetId;
  const key = cache && expectedId && endpoint.protocol === 'https:' && !endpoint.port &&
    !endpoint.search && !endpoint.hash && 'fx:' + endpoint.href;
  const saved = key && cache.get(key);
  if (saved) return saved;
  const { text: body, reuseMs } = await requestFx(url, signal, false, maxResponseBytes);
  const parsed = parseFxPayload(body);
  if (parsed === undefined) {
    const error = new Error(
      'FxTwitter did not return a post envelope (the post may not exist, or the URL shape is wrong)',
    );
    error.code = 'FX_NO_POST';
    throw error;
  }

  const tombstone = parsed.tombstone !== undefined;
  const post = parsed.post;
  if (!matchesPost(post ?? parsed.tombstone, expectedId)) {
    throw new VendorError('FxTwitter returned a different post ID', {
      code: 'POST_ID_MISMATCH', failover: false,
    });
  }
  const author = isObject(post?.author) ? post.author : {};
  const handle = typeof author.screen_name === 'string' ? `@${author.screen_name}` : '';
  const result = {
    text: renderTweet(parsed),
    title: tombstone
      ? `Unavailable post (${parsed.tombstone.reason ?? 'unknown reason'})`
      : `Post by ${handle.length > 0 ? handle : 'unknown author'}`,
    raw: body,
    tweetId: String(post?.id ?? parsed.tombstone?.id ?? expectedId ?? ''),
    tombstone,
  };
  if (key && reuseMs > 0 && !tombstone && !author.protected) cache.set(key, result, reuseMs);
  return result;
}

/**
 * Parse a conversation or thread response body.
 *
 * Both endpoints share the same envelope — `{ status, thread[], replies?,
 * author, cursor? }` — and differ only in whether `replies` is populated and
 * whether a `cursor` is returned. A tombstone root is still a valid response:
 * the thread and replies may exist even when the root post cannot be shown.
 *
 * @param {string} body
 * @returns {{ status?: object, thread: object[], replies: object[], cursor?: object } | undefined}
 */
export function parseConversationPayload(body) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (payload === null || typeof payload !== 'object') return undefined;
  const status = payload.status;
  const thread = Array.isArray(payload.thread) ? payload.thread : [];
  const replies = Array.isArray(payload.replies) ? payload.replies : [];
  // A valid conversation has at least a root post or thread content. The
  // `{ code: 200, message: 'OK' }` trap has neither.
  const hasRoot =
    status !== null &&
    typeof status === 'object' &&
    (status.type === 'tombstone' || typeof status.id === 'string' || typeof status.id === 'number');
  if (!hasRoot && thread.length === 0 && replies.length === 0) return undefined;
  return {
    ...(isObject(status) ? { status } : {}),
    thread,
    replies,
    ...(isObject(payload.cursor) ? { cursor: payload.cursor } : {}),
  };
}

/**
 * Render one post from a conversation as a compact block.
 *
 * Replies use the same shape as a standalone post, so the existing media and
 * engagement helpers apply directly. Each entry is collapse-rendered to a few
 * lines: a conversation page can carry dozens of replies, and reproducing the
 * full digest for each would drown the root post.
 *
 * @param {object} post
 * @param {number} index - 1-based position, used as a stable label.
 * @returns {string[]}
 */
function renderCompactPost(post, index) {
  if (post.type === 'tombstone') return [`### ${index}. ${renderTombstone(post)}`];
  const author = isObject(post.author) ? post.author : {};
  const name = typeof author.name === 'string' ? author.name : '';
  const handle = typeof author.screen_name === 'string' ? `@${author.screen_name}` : '';
  const who = [name, handle].filter((part) => part.length > 0).join(' ');
  const lines = [`### ${index}. ${who.length > 0 ? who : 'unknown'}`];

  const parent = replyTarget(post);
  if (parent) lines.push('回复: ' + parent);
  const timestamp = formatTimestamp(post);
  if (timestamp.length > 0) lines.push(`发布时间: ${timestamp}`);

  const text = typeof post.text === 'string' ? post.text.trim() : '';
  if (text.length > 0) {
    lines.push('', text);
  } else {
    lines.push('', '(无文本，可能只有媒体)');
  }

  const engagement = [
    typeof post.likes === 'number' ? `赞 ${count(post.likes)}` : '',
    typeof post.replies === 'number' ? `回复 ${count(post.replies)}` : '',
    typeof post.views === 'number' ? `浏览 ${count(post.views)}` : '',
  ].filter((part) => part.length > 0);
  if (engagement.length > 0) lines.push('', `互动: ${engagement.join(' · ')}`);

  const media = collectMedia(post);
  if (media.length > 0) {
    lines.push('');
    for (const item of media) lines.push(...describeMedia(item));
  }

  const location = postLocation(post);
  if (location) lines.push('', location);
  return lines;
}

/**
 * Render a conversation or thread payload as Markdown.
 *
 * The layout puts the root post first (full digest), then the author's own
 * thread continuation, then other users' replies. Pagination state is reported
 * explicitly, including the cursor itself, so the caller can resume without
 * re-deriving it.
 *
 * @param {ReturnType<typeof parseConversationPayload>} payload
 * @param {{ kind: 'conversation' | 'thread', nextCursor: string }} meta
 * @returns {string}
 */
export function renderConversation(payload, meta) {
  const lines = [];
  const root = payload.status;
  const isThreadEndpoint = meta.kind === 'thread';

  if (isObject(root)) {
    if (root.type === 'tombstone') {
      lines.push('# 推文不可用', '', renderTombstone(root), '');
    } else {
      // Render the root with the full single-post digest: it is the anchor of
      // the whole page and deserves the detail the compact form drops.
      lines.push(renderTweet({ post: root }), '');
    }
  }

  // A link can point into the middle of a chain. Drop only the selected
  // status already rendered above, not the chain's first post.
  const selectedId = postId(root?.id);
  const thread = (payload.thread ?? []).filter(entry => !selectedId || postId(entry.id) !== selectedId);
  if (thread.length) {
    lines.push(`## 作者连载（另 ${thread.length} 条）`, '');
    thread.forEach((entry, index) => lines.push(...renderCompactPost(entry, index + 1), ''));
  }

  const replies = payload.replies ?? [];
  if (replies.length > 0) {
    lines.push(`## 回复（本页 ${replies.length} 条）`, '');
    replies.forEach((entry, index) => {
      lines.push(...renderCompactPost(entry, index + 1), '');
    });
  } else if (!isThreadEndpoint) {
    lines.push('## 回复', '', '(本页没有其他用户的回复)', '');
  }

  if (isThreadEndpoint) {
    lines.push('（thread 端点一次返回完整链条，没有分页）');
  } else if (meta.cursorExpired === true) {
    // FxTwitter issues a cursor and then answers 404 when it is sent back
    // (verified against unrelated posts). Say so plainly: the caller must not
    // conclude the link was misused.
    lines.push(
      '## 翻页',
      '',
      '**无法翻页**：FxTwitter 返回的 cursor 被服务端以 HTTP 404 拒绝。这是 FxTwitter 侧的缺陷，',
      '不是参数错误（同一个 cursor 无论放在 query、去掉排序参数，结果都是 404；而无效 cursor 反而返回第一页）。',
      '上面是本页已取到的内容。想看更多回复，可以直接打开原始链接：',
      '',
      `原始链接: ${meta.baseUrl}`,
    );
  } else if (meta.nextCursor.length > 0) {
    lines.push('## 翻页', '');
    if (meta.initialCursorExpired === true) {
      lines.push('**初始 cursor 已失效**：传入的 cursor 被 FxTwitter 以 HTTP 404 拒绝，已从第 1 页重新抓取。', '');
    }
    // The cursor is echoed verbatim: it is opaque and may be long, but without
    // it the caller cannot resume at all.
    lines.push(
      '还有更多回复。把下面的 cursor 原样附加到同一个 URL 的 `cursor` 查询参数上再抓一次：',
      '',
      `cursor: ${meta.nextCursor}`,
      '',
      `完整 URL: ${meta.baseUrl}${meta.baseUrl.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(meta.nextCursor)}`,
    );
  } else {
    if (meta.initialCursorExpired === true) {
      lines.push(
        '## 翻页',
        '',
        '**初始 cursor 已失效**：传入的 cursor 被 FxTwitter 以 HTTP 404 拒绝，已从第 1 页重新抓取。',
        '',
      );
    }
    lines.push('（没有更多页：响应未返回 cursor）');
  }

  return lines.join('\n').replace(/\n{3,}/gu, '\n\n').trim();
}

function fetchFx(url, signal) {
  return fetch(url, {
    redirect: 'follow',
    headers: {
      accept: 'application/json',
      // FxTwitter asks API clients to identify themselves.
      'user-agent': userAgent(),
    },
    signal,
  });
}

// Reuse only anonymous responses and honor any shorter publisher lifetime.
function statusReuseMs(headers) {
  if (['expires', 'set-cookie', 'pragma'].some(name => headers.has(name)) ||
      !(headers.get('vary') ?? '').split(',').every(name => /^(?:accept-encoding|user-agent)?$/iu.test(name.trim()))) return 0;
  const control = headers.get('cache-control');
  if (control === null) return headers.has('age') ? 0 : 10000;
  const seconds = /^max-age=(\d+)$/iu.exec(control.trim())?.[1];
  const age = headers.get('age') ?? '0';
  if (!seconds || !/^\d+$/u.test(age)) return 0;
  const date = Date.parse(headers.get('date'));
  const elapsed = Math.max(Number(age) * 1000, Number.isFinite(date) ? Date.now() - date : 0);
  return Math.max(0, Math.min(10000, Number(seconds) * 1000 - elapsed));
}

// A rejected cursor can be retried once from the first page when requested.
async function requestFx(url, signal, paginated, remainingBytes, retryExpired = paginated) {
  let response = await fetchFx(url, signal);
  const cursorExpired = response.status === 404 && paginated;
  if (cursorExpired) {
    // The retry depends on the status, not completion of the rejected body.
    void response.body?.cancel().catch(() => {});
    if (!retryExpired) return { text: '', bytes: 0, cursorExpired: true, reuseMs: 0 };
    const first = new URL(url);
    first.searchParams.delete('cursor');
    response = await fetchFx(first, signal);
  }
  if (!response.ok) {
    // The HTTP status is enough; don't make fallback wait for a discarded body.
    void response.body?.cancel().catch(() => {});
    const error = new Error('FxTwitter returned HTTP ' + response.status);
    error.code = 'FX_HTTP';
    error.status = response.status;
    throw error;
  }
  const bytes = await readBoundedBytes(response, remainingBytes, 'FxTwitter');
  const reuseMs = !paginated && !response.redirected && response.status === 200
    ? statusReuseMs(response.headers) : 0;
  return { text: decoder.decode(bytes), bytes: bytes.length, cursorExpired, reuseMs };
}

/**
 * Build the conversation/thread URL for a given endpoint and cursor.
 *
 * @param {{ host: string, tweetId: string, kind: string, cursor: string }} target
 * @param {string} cursor
 * @returns {string}
 */
function buildConversationUrl(target, cursor) {
  const path = target.kind === 'thread' ? 'thread' : 'conversation';
  const url = new URL(`https://${target.host}/2/${path}/${target.tweetId}`);
  if (target.rankingMode) url.searchParams.set('ranking_mode', target.rankingMode);
  if (cursor.length > 0) url.searchParams.set('cursor', cursor);
  return url.toString();
}

/**
 * Read a conversation or thread URL.
 *
 * Only **one page** is fetched. `pages > 1` walks further using the returned
 * cursor, and stops early when Fx answers 404 to a cursor it just issued —
 * reporting the partial result rather than throwing, because a failed page must
 * not discard the pages that already succeeded.
 *
 * @param {string} url - the conversation/thread URL as given by the caller.
 * @param {{ host: string, tweetId: string, kind: 'conversation' | 'thread', cursor: string }} target
 * @param {object} [options]
 * @param {number} [options.pages] - how many pages to request (default 1).
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<{ text: string, title: string, raw: string, tweetId: string, cursor: string, pages: number, cursorExpired: boolean, replyCount: number }>}
 */
export async function readConversation(url, target, options = {}, signal) {
  const maxPages = Math.min(Math.max(Math.trunc(Number(options.pages) || 1), 1), 10);
  const pages = [];
  let cursor = target.cursor;
  let initialCursorExpired = false;
  let tailCursorExpired = false;
  const replyIds = new Set();
  let totalReplies = 0;
  let firstRaw = '';
  const seenCursors = new Set();
  let partialReason;
  let remainingBytes = maxResponseBytes;

  for (let page = 0; page < maxPages; page += 1) {
    if (!remainingBytes) {
      partialReason = 'FxTwitter conversation response byte budget reached';
      break;
    }
    const requestUrl = buildConversationUrl(target, cursor);
    let result;
    try {
      result = await requestFx(requestUrl, signal, cursor.length > 0, remainingBytes, page === 0);
    } catch (error) {
      if (page === 0 || options.callerSignal?.aborted || (signal?.aborted && !options.bounded)) throw error;
      partialReason = error.message;
      break;
    }
    // On page 1+ the first page is already collected; stop instead of
    // re-fetching and discarding it (or masking cursorExpired if that retry fails).
    if (result.cursorExpired && page > 0) {
      throwIfAborted(options.callerSignal);
      if (!options.bounded) throwIfAborted(signal);
      tailCursorExpired = true;
      break;
    }
    remainingBytes -= result.bytes;
    if (page === 0) firstRaw = result.text;

    const parsed = parseConversationPayload(result.text);
    if (parsed === undefined || !matchesPost(parsed.status, target.tweetId)) {
      if (page === 0) {
        if (parsed !== undefined)
          throw new VendorError('FxTwitter returned a different conversation root ID', {
            code: 'POST_ID_MISMATCH', failover: false,
          });
        const error = new Error('FxTwitter did not return a conversation envelope');
        error.code = 'FX_NO_CONVERSATION';
        throw error;
      }
      partialReason = parsed === undefined ? 'Invalid continuation response' : 'Continuation root did not match the requested post';
      break;
    }

    // A cursor that comes back unchanged would loop forever.
    const nextCursor = typeof parsed.cursor?.bottom === 'string' ? parsed.cursor.bottom : '';

    // On page 0 the caller supplied the rejected cursor, so keep the retried
    // first page while flagging that the initial cursor was rejected.
    if (result.cursorExpired) initialCursorExpired = true;

    parsed.replies = parsed.replies.filter(reply => {
      const id = postId(reply?.id);
      if (!id) return true;
      if (replyIds.has(id)) return false;
      replyIds.add(id); return true;
    });
    pages.push(parsed);
    totalReplies += parsed.replies.length;
    if (!nextCursor) break;
    // If any page echoes the initial cursor that already returned 404, stop
    // immediately instead of exposing it or issuing a second 404 request.
    if (initialCursorExpired && nextCursor === target.cursor) {
      tailCursorExpired = true;
      break;
    }
    if (seenCursors.has(nextCursor)) {
      partialReason = 'Repeated continuation cursor';
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  // Merge pages: the root and thread come from page 1, replies accumulate.
  const first = pages[0];
  const merged = {
    ...(first.status === undefined ? {} : { status: first.status }),
    thread: first.thread,
    replies: pages.flatMap((entry) => entry.replies),
  };
  const cursorExpired = initialCursorExpired || tailCursorExpired;
  // Keep single-page page-0 restart as blocked pagination; once a later page
  // runs, only an actual continuation 404 or repeated cursor clears nextCursor.
  const paginationExpired = tailCursorExpired || (initialCursorExpired && pages.length === 1 && !partialReason);
  const lastCursor = pages.at(-1)?.cursor?.bottom;
  const remainingCursor = paginationExpired || partialReason === 'Repeated continuation cursor'
    ? '' : (typeof lastCursor === 'string' ? lastCursor : '');
  const baseUrl = buildConversationUrl(target, '');
  const body = renderConversation(merged, {
    kind: target.kind,
    nextCursor: remainingCursor,
    baseUrl,
    cursorExpired: paginationExpired,
    initialCursorExpired,
  });

  const author = isObject(first.status?.author) ? first.status.author : {};
  const handle = typeof author.screen_name === 'string' ? `@${author.screen_name}` : '';
  const label = target.kind === 'thread' ? 'Thread' : 'Conversation';
  const parts = [`${label}${handle.length > 0 ? ` on ${handle}` : ''}`];
  if (totalReplies > 0) parts.push(`${totalReplies} replies`);

  return {
    text: body,
    title: parts.join(', '),
    partialReason,
    raw: firstRaw,
    tweetId: target.tweetId,
    cursor: remainingCursor,
    ...(remainingCursor && { nextPageUrl: buildConversationUrl(target, remainingCursor) }),
    pages: pages.length,
    cursorExpired,
    replyCount: totalReplies,
    tombstone: first.status?.type === 'tombstone',
  };
}
