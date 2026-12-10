import { Parser } from 'htmlparser2';
import { directPartialStatus } from './direct-representation.mjs';
import { VendorError } from './util.mjs';

const headLimit = 65536;
const metadata = new Set(['base', 'link', 'meta', 'title', 'style', 'script', 'noscript', 'template']);
const trim = value => value?.replace(/^[\t\r\n\f ]+|[\t\r\n\f ]+$/gu, '') ?? '';
const essence = value => trim(value?.split(';', 1)[0]).toLowerCase();
const noFollow = value => /(?:^|[\s,:])(?:nofollow|none)(?=$|[\s,;])/iu.test(value ?? '');

// Recognize an authored metadata link in a bounded, explicitly closed head.
// The tokenizer owns quoting, entities, comments and nesting. Do not infer
// a document, effective base URL or publisher address from incomplete markup.
export function publisherMarkdownAlternate(html, pageUrl, headers) {
  if (headers.has('link') || headers.has('refresh') || headers.has('www-authenticate') ||
      noFollow(headers.get('x-robots-tag'))) return;
  const stack = [];
  let headDepth = 0, accepted = false, candidate;
  const parser = new Parser({
    onopentag(name, attrs, implied) {
      const parent = stack.at(-1);
      stack.push(name);
      if (!headDepth) {
        if (!implied && name === 'html' && parent === undefined) return;
        if (!implied && name === 'head' && (parent === 'html' || parent === undefined)) headDepth = stack.length;
        else parser.pause();
        return;
      }
      if (stack.length !== headDepth + 1) return;
      if (implied || !metadata.has(name)) return parser.pause();
      if (name === 'meta' && (
        trim(attrs['http-equiv']).toLowerCase() === 'refresh' ||
        trim(attrs.name).toLowerCase() === 'robots' && noFollow(attrs.content)
      )) return parser.pause();
      if (name !== 'link' || essence(attrs.type) !== 'text/markdown') return;
      const rel = trim(attrs.rel).toLowerCase().split(/[\t\r\n\f ]+/u);
      if (!rel.includes('alternate') || rel.includes('stylesheet')) return;
      if (candidate || rel.includes('nofollow')) return parser.pause();
      candidate = attrs;
    },
    ontext(value) {
      if ((!headDepth || stack.length === headDepth) && trim(value)) parser.pause();
    },
    onclosetag(name, implied) {
      const depth = stack.length;
      stack.pop();
      if (name === 'head' && depth === headDepth) {
        accepted = !implied;
        parser.pause();
      }
    },
  });
  parser.write(html.slice(0, headLimit));
  if (!accepted || !candidate || trim(candidate.hreflang) ||
      (trim(candidate.media) && trim(candidate.media).toLowerCase() !== 'all')) return;
  const href = trim(candidate.href);
  // Absolute only. A relative reference may use an authored/CSP-dependent
  // document base rather than the response URL, even spelling '/path'.
  if (!URL.canParse(href)) return;
  const target = new URL(href);
  if (target.protocol !== 'https:' || target.origin !== new URL(pageUrl).origin ||
      target.username || target.password || target.href.includes('#') ||
      target.href === pageUrl || target.href.length > 16000) return;
  return target.href;
}

// Attempt only the advertised address. Redirects and explicit negotiation
// retries are ordinary Direct behaviors, not authority for this extra GET.
// Let Direct retain its usual status errors for 401/403/404/429 and others.
export function requirePublisherMarkdown(response) {
  const status = response.status;
  if ((status >= 300 && status < 400) || status === 406 ||
      (response.ok && (status !== 200 || directPartialStatus(status, response.headers) !== undefined ||
       essence(response.headers.get('content-type')) !== 'text/markdown'))) {
    void response.body?.cancel().catch(() => {});
    throw new VendorError('The publisher Markdown alternate did not directly return a complete text/markdown response', {
      vendor: 'direct', code: 'INVALID_RESPONSE', status, failover: false,
    });
  }
}
