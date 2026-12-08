import { isV2exTopic } from './result-identity.mjs';
import { throwIfAborted } from './util.mjs';

const redditHost = /^(?:www\.|old\.)?reddit\.com$/i;
const redditId = /^[a-z0-9]+$/i;
function username(value, prefix) {
  return typeof value === 'string' && value && value !== '[deleted]' ? prefix + value : '';
}
function attributed(content, ...labels) {
  const heading = labels.filter(Boolean).join(' · ');
  return heading ? ['### ' + heading, content].filter(Boolean).join('\n') : content;
}
function redditCommentUrl(permalink, topic, id) {
  if (typeof permalink !== 'string' || !permalink) return;
  let link;
  try { link = new URL(permalink, 'https://www.reddit.com'); } catch { return; }
  const parts = /^\/(?:r\/[\w]+\/)?comments\/([a-z0-9]+)\/[^/]+\/([a-z0-9]+)\/?$/i.exec(link.pathname);
  if (link.protocol === 'https:' && redditHost.test(link.host) && !link.username && !link.password &&
      parts && parts[1] === topic && (!id || parts[2] === id)) return link.href;
}

export function discussionReader(source, withReplies, getJson, callerSignal) {
  const v2ex =
    isV2exTopic(source) &&
    /^\/t\/(\d+)\/?$/.exec(source.pathname);
  if (v2ex)
    return {
      name: 'v2ex',
      run: async (signal) => {
        // #r_ names a particular reply by its database ID. Unlike #replyN
        // on ordinary listing links, it is not just a displayed reply count.
        const targetId = /^#r_([1-9]\d*)$/u.exec(source.hash)?.[1];
        const targetOnly = !!targetId && !withReplies;
        const base = 'https://www.v2ex.com/api/';
        const topics = await getJson(
          base + 'topics/show.json?id=' + v2ex[1],
          signal,
        );
        const topic = topics?.[0];
        if (!topic?.title) throw Error('Topic data unavailable');
        const expected = Number.isSafeInteger(topic.replies) && topic.replies >= 0
          ? topic.replies : undefined;
        let replies = [], partialReason;
        if ((withReplies || targetId) && expected !== 0) {
          try {
            const found = await getJson(base + 'replies/show.json?topic_id=' + v2ex[1], signal);
            if (Array.isArray(found)) replies = found;
            else partialReason = 'reply_endpoint_unavailable';
          } catch (error) {
            throwIfAborted(callerSignal);
            if (error.code === 'BLOCKED_TARGET' || (!signal?.aborted && error.code === 'ABORTED')) throw error;
            // A reply-only fault must not throw away the verified post
            // and start a new round of possibly paid readers.
            partialReason = signal?.aborted ? 'reply_endpoint_timeout' : 'reply_endpoint_unavailable';
          }
        }
        const seen = new Set();
        const messages = [];
        for (const reply of replies) {
          if (typeof reply?.content !== 'string' || !reply.content.trim()) continue;
          const id = (Number.isSafeInteger(reply.id) && reply.id > 0 || typeof reply.id === 'string' && /^[1-9]\d*$/u.test(reply.id))
            ? String(reply.id) : undefined;
          if ((targetOnly && id !== targetId) || (id && seen.has(id))) continue;
          if (id) seen.add(id);
          // The v1 reply ID is the actual #r_<id> HTML anchor, not a floor
          // number. On multi-page topics the API does not specify its HTML page.
          const ref = id && (expected !== undefined && expected <= 100
            ? `[r_${id}](https://www.v2ex.com/t/${v2ex[1]}#r_${id})` : 'r_' + id);
          messages.push(attributed(reply.content, username(reply.member?.username, '@'), ref));
        }
        const missingTarget = !!targetId && !seen.has(targetId);
        if (missingTarget) partialReason ??= 'target_reply_not_returned';
        const post = !targetOnly && attributed(topic.content, username(topic.member?.username, '@'));
        let coverage = 'post_only';
        if (targetOnly) coverage = partialReason ? 'partial' : 'reply_only';
        else if (withReplies) coverage = !partialReason && messages.length === expected ? 'complete' : 'partial';
        return {
          extractor: 'v2ex',
          title: topic.title,
          plain: true,
          finalUrl: source.href,
          text: [topic.title, post, ...messages,
            missingTarget && '未读取到目标回复 r_' + targetId]
            .filter(Boolean)
            .join('\n\n'),
          discussion: {
            ...(expected === undefined ? {} : { expected }),
            ...(targetId && {targetReplyId: targetId}),
            returned: messages.length,
            coverage,
            ...(partialReason ? { partialReason } : {}),
          },
        };
      },
    };
  const reddit =
    redditHost.test(source.hostname) &&
    /^(?<apiPath>\/(?:r\/[\w]+\/)?comments\/(?<topicId>[a-z0-9]+))(?:\/[\w%-]+(?:\/(?<targetId>[a-z0-9]+))?)?\/?$/i.exec(source.pathname)?.groups;
  if (reddit && (withReplies || reddit.targetId))
    return {
      name: 'reddit',
      run: async (signal) => {
        const url = new URL(source);
        const {targetId, topicId, apiPath} = reddit;
        if (targetId) {
          // Documented comments/{article}?comment={id}&context=0 selects
          // this comment as the top-level focus. Keep an upstream sibling or
          // a stale/deleted target from silently substituting a different one.
          url.pathname = apiPath + '.json';
          url.searchParams.set('comment', targetId);
          url.searchParams.set('context', '0');
        } else url.pathname = url.pathname.replace(/\/$/, '') + '.json';
        url.searchParams.set('limit', '100');
        url.searchParams.set('raw_json', '1');
        const data = await getJson(url.href, signal);
        const post = data?.[0]?.data?.children?.[0]?.data;
        if (!post?.title || !Array.isArray(data?.[1]?.data?.children))
          throw Error('Discussion data unavailable');
        const roots = data[1].data.children;
        const focus = targetId && roots.find(row => row.kind === 't1' && row.data?.id === targetId);
        const messages = [], seen = new Set();
        const stack = targetId ? (focus ? [focus] : []) : [...roots].reverse();
        let more = false;
        while (stack.length && messages.length < 150) {
          const row = stack.pop();
          if (row.kind === 'more') {
            more = true;
            continue;
          }
          if (row.kind !== 't1') continue;
          const comment = row.data;
          if (withReplies && Array.isArray(comment?.replies?.data?.children))
            stack.push(...[...row.data.replies.data.children].reverse());
          if (typeof comment?.body !== 'string' || !comment.body.trim()) continue;
          const id = typeof comment.id === 'string' && redditId.test(comment.id) ? comment.id : undefined;
          if (id && seen.has(id)) continue;
          if (id) seen.add(id);
          const link = redditCommentUrl(comment.permalink, topicId, id);
          const ref = link ? `[${id ? 't1_' + id : 'comment'}](${link})` : id && 't1_' + id;
          const parent = typeof comment.parent_id === 'string' && /^t[13]_[a-z0-9]+$/iu.test(comment.parent_id)
            ? '↳ ' + comment.parent_id : '';
          messages.push(attributed(comment.body, username(comment.author, 'u/'), ref, parent));
        }
        const missingTarget = !!targetId && !seen.has(targetId);
        let coverage = 'partial';
        if (!missingTarget && !more && !stack.length) {
          if (targetId) coverage = withReplies ? 'provider_exhausted' : 'reply_only';
          else if (messages.length === post.num_comments) coverage = 'complete';
        }
        return {
          extractor: 'reddit',
          title: post.title,
          text: [post.title, !targetId && attributed(post.selftext, username(post.author, 'u/')), ...messages,
            missingTarget && '未读取到目标回复 t1_' + targetId]
            .filter(Boolean)
            .join('\n\n'),
          plain: true,
          finalUrl: source.href,
          discussion: {
            // num_comments is the size of the whole submission, never the
            // size of the requested subtree.
            ...(targetId ? {targetReplyId:'t1_' + targetId} : {expected:post.num_comments}),
            returned: messages.length,
            ...(missingTarget && {partialReason:'target_reply_not_returned'}),
            coverage,
          },
        };
      },
    };
}
