import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NATIVE_DETAILS_DOCUMENT } from '../lib/reader-quality.mjs';
import { fetchDirect } from '../lib/reader-registry.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const invoke = (name, args) => {
  const def = full.find(tool => tool.name === `nue_mcp_${name}`);
  return callTool(def, def.input.parse(args), { fetch: { publicOnly: true } });
};

const govukUrl = 'https://design-system.service.gov.uk/components/details/default/';
const govukHtml = `<!DOCTYPE html>
<html lang="en" class="govuk-template app-example-page__wrapper">
  <head>
    <meta charset="utf-8">
    <title>Details – Example – GOV.UK Design System</title>
  </head>
  <body class="govuk-template__body app-example-page">
    <script>document.body.className += ' js-enabled';</script>
<details class="govuk-details">
  <summary class="govuk-details__summary">
    <span class="govuk-details__summary-text">
      Help with nationality
    </span>
  </summary>
  <div class="govuk-details__text">
      We need to know your nationality so we can work out which elections you’re entitled to vote in.
  If you cannot provide your nationality, you’ll have to send copies of identity documents through the post.

  </div>
</details>
  <script type="module" src="/javascripts/application-example.js"></script>
  </body>
</html>`;

test('admits standalone native <details>+<summary> pages (GOV.UK example) via private short-page flag without altering page.semantic', async t => {
  let body = govukHtml;
  let contentType = 'text/html; charset=UTF-8';
  t.mock.method(globalThis, 'fetch', async () => new Response(body, {
    status: 200,
    headers: { 'content-type': contentType },
  }));

  // 1. Direct read_pages, Direct fetch, and Local inspect produce exact identical 225-char text & valid UTF-16 offsets.
  const rp = await invoke('read_pages', { urls: [govukUrl], query: 'nationality', reader: 'direct', maxUtf8Bytes: 4000 });
  assert.equal(rp.isError, undefined);
  const row = rp.structuredContent.results[0];
  assert.equal(row.error, undefined);
  assert.equal(row.attempts[0].ok, true);
  assert.ok(row.passages.length >= 1);

  const fetched = await invoke('fetch', { url: govukUrl, reader: 'direct', maxChars: 4000, maxUtf8Bytes: 4000 });
  assert.equal(fetched.isError, undefined);
  assert.equal(fetched.structuredContent.text.length, 225);
  assert.ok(fetched.structuredContent.text.includes('Help with nationality'));
  assert.ok(fetched.structuredContent.text.includes('which elections you’re entitled to vote in.'));
  for (const p of row.passages) {
    assert.equal(fetched.structuredContent.text.slice(p.start, p.end), p.text);
  }

  const inspected = await invoke('inspect_page', { url: govukUrl, engine: 'local', maxChars: 4000, maxUtf8Bytes: 4000 });
  assert.equal(inspected.isError, undefined);
  assert.equal(fetched.structuredContent.text, inspected.structuredContent.text);

  // Private admission flag does NOT broaden page.semantic for other consumers.
  const directPage = await fetchDirect(govukUrl, undefined, true);
  assert.equal(directPage.semantic, false);
  assert.equal(directPage[NATIVE_DETAILS_DOCUMENT], true);

  // 2. Positive valid standalone shapes: open details, direct text, CJK, inline link + prose, decorative svg in summary,
  // sole plain wrapper div, whitespace before '>' in close tags, xhtml, and #140 quoted '>'.
  const positives = [
    ['open + direct text', '<html><body><details open><summary>Shipping notice</summary>Orders placed before noon ship the same business day via tracked courier.</details></body></html>', 'text/html'],
    ['CJK disclosure', '<html><body><details><summary>国籍案内</summary><div>選挙権の確認のため国籍情報が必要です。提出できない場合は本人確認書類の郵送が必要です。</div></details></body></html>', 'text/html'],
    ['inline link + decorative svg + close space', '<html><body><div class="container"><details><summary><svg aria-hidden="true"><path d="M0 0"/></svg>Help&nbsp;with voting</summary ><div>See the <a href="/guide">voting guide</a> to check which elections you&rsquo;re entitled to vote in.</div ></details ></div></body></html>', 'application/xhtml+xml'],
    ['quoted > attribute (#140)', `<html><body><details data-mw='{"x":"a > b"}'><summary title="1 > 0">Help with nationality</summary><div>We need to know your nationality so we can work out which elections you are entitled to vote in.</div></details></body></html>`, 'text/html'],
  ];
  for (const [label, html, ct] of positives) {
    body = html;
    contentType = ct;
    const res = await invoke('read_pages', { urls: ['https://example.org/pos/' + encodeURIComponent(label)], reader: 'direct', maxUtf8Bytes: 4000 });
    assert.equal(res.structuredContent.results[0].attempts[0].ok, true, `expected positive: ${label}`);
  }
});

test('fails closed on hidden siblings, CSS hiding, menus, nav/chrome, malformed markup, shells, soft-503, and non-HTML types', async t => {
  const prose = 'We need to know your nationality so we can verify your voting eligibility cleanly.';
  const detail = `<details><summary>Help with nationality</summary><div>${prose}</div></details>`;
  let body = '';
  let contentType = 'text/html; charset=utf-8';
  t.mock.method(globalThis, 'fetch', async () => new Response(body, {
    status: 200,
    headers: { 'content-type': contentType },
  }));

  const decoys = [
    // Astra R1 counterexample: extra CSS-hidden sibling must NOT be admitted alongside details
    ['extra CSS-hidden sibling', `<html><body>${detail}<div style="display:/**/none">Hidden draft.</div></body></html>`],
    ['extra visible shell sibling', `<html><body><div id="root">Loading...</div>${detail}</body></html>`],
    // Hidden / styled / inert / popover / role / chrome wrappers & root tags
    ['hidden body root', `<html><body hidden>${detail}</body></html>`],
    ['styled html root', `<html style="display:/**/none"><body>${detail}</body></html>`],
    ['hidden wrapper div', `<html><body><div hidden>${detail}</div><span>Loading</span></body></html>`],
    ['CSS-comment-hidden wrapper', `<html><body><div style="display:/**/none">${detail}</div></body></html>`],
    ['CSS-comment-hidden details', `<html><body><details style="display:/**/none"><summary>Help</summary><div>${prose}</div></details></body></html>`],
    ['escaped-colon hidden body', `<html><body><details><summary>Help</summary><div style="display&#58;none">${prose}</div></details></body></html>`],
    ['aria-hidden space details', `<html><body><details aria-hidden=" true "><summary>Help</summary><div>${prose}</div></details><span>Loading</span></body></html>`],
    ['popover details', `<html><body><details popover><summary>Help</summary><div>${prose}</div></details></body></html>`],
    ['inert details', `<html><body><details inert><summary>Help</summary><div>${prose}</div></details></body></html>`],
    ['class hidden details', `<html><body><details class="visually-hidden"><summary>Help</summary><div>${prose}</div></details></body></html>`],
    ['role=navigation wrapper', `<html><body><div role="navigation">${detail}</div></body></html>`],
    ['role=dialog inside body', `<html><body><details><summary>Help</summary><div role="dialog">${prose}</div></details></body></html>`],
    ['role=button inside summary', `<html><body><details><summary><span role="button">Help</span></summary><div>${prose}</div></details></body></html>`],
    // Chrome containers, comments, outside body, scripts
    ['inside nav', `<html><body><nav>${detail}</nav><span>Loading</span></body></html>`],
    ['inside header', `<html><body><header>${detail}</header><span>Loading</span></body></html>`],
    ['inside aside', `<html><body><aside>${detail}</aside><span>Loading</span></body></html>`],
    ['inside template', `<html><body><template>${detail}</template><span>Loading</span></body></html>`],
    ['inside noscript', `<html><body><noscript>${detail}</noscript><span>Loading</span></body></html>`],
    ['inside head (unclosed)', `<html><head><title>App</title>${detail}</html>`],
    ['after closing body', `<html><body><span>Loading</span></body>${detail}</html>`],
    ['commented out details', `<html><body><!-- ${detail} --><span>Loading</span></body></html>`],
    ['quoted attr details', `<html><body><div data-tpl="${detail.replace(/"/g, '&quot;')}">Loading</div></body></html>`],
    // Menus, empty, 1-word toggle, link-heavy, chrome summary labels
    ['empty details', '<html><body><details><summary>Help</summary></details></body></html>'],
    ['1-word toggle', '<html><body><details><summary>More info</summary><div>Close</div></details></body></html>'],
    ['chrome summary Menu', `<html><body><details><summary>Menu</summary><div>${prose}</div></details></body></html>`],
    ['entity-obfuscated Menu', `<html><body><details><summary>Me&#110;&shy;u</summary><div>${prose}</div></details></body></html>`],
    ['dropdown link menu', '<html><body><details><summary>Quick links</summary><ul><li><a href="/docs">Documentation</a></li><li><a href="/login">Sign in</a></li></ul></details></body></html>'],
    ['button dropdown', '<html><body><details><summary>Options</summary><div><button>Light mode theme</button><button>Dark mode theme</button></div></details></body></html>'],
    ['link-heavy body', '<html><body><details><summary>Resources</summary><div>See <a href="/a">Full Documentation Guide</a> and <a href="/b">Enterprise Account Portal</a>.</div></details></body></html>'],
    // Malformed / orphan / nested / depth cap / >32KiB region
    ['orphan details without summary', `<html><body><details><div>${prose}</div></details></body></html>`],
    ['orphan summary', `<html><body><summary>Help</summary><div>${prose}</div></body></html>`],
    ['nested summary in div', `<html><body><details><div><summary>Help</summary>${prose}</div></details></body></html>`],
    ['duplicate summary', `<html><body><details><summary>One</summary><summary>Two</summary><div>${prose}</div></details></body></html>`],
    ['self-closing details', `<html><body><details/><summary>Help</summary><div>${prose}</div></body></html>`],
    ['unclosed details', `<html><body><details><summary>Help</summary><div>${prose}</div></body></html>`],
    ['malformed close tag', `<html><body><details><summary>Help</summary foo><div>${prose}</div></details></body></html>`],
    ['anchor inside summary', `<html><body><details><summary><a href="/x">Help</a></summary><div>${prose}</div></details></body></html>`],
    ['plain div without details (<280c)', `<html><body><div>${prose}</div></body></html>`],
    ['depth > 256 bypass attempt', `<html><body><details><summary>Help</summary>${'<span>'.repeat(260)}<a href="/menu">${prose}</a>${'</span>'.repeat(260)}</details></body></html>`],
    ['region > 32 KiB', `<html><body><details><summary>Help</summary><div>${' '.repeat(33000)}${prose}</div></details></body></html>`],
    // JS shell & soft-503 inside details
    ['SHELL_MARKERS inside details', '<html><body><details><summary>Help</summary><div>You need to enable JavaScript to view this application cleanly.</div></details></body></html>'],
    ['soft 503 inside details', '<html><head><title>Temporary Server Error</title></head><body><details><summary>Error details</summary><div>We\'re sorry, but we cannot provide the page you requested right now. Please try again shortly.</div></details></body></html>'],
  ];

  for (const [label, html] of decoys) {
    body = html;
    contentType = 'text/html; charset=utf-8';
    const res = await invoke('read_pages', { urls: ['https://example.org/neg/' + encodeURIComponent(label)], reader: 'direct', maxUtf8Bytes: 4000 });
    assert.equal(res.structuredContent.results[0].attempts[0].ok, false, `must reject decoy: ${label}`);
    assert.equal(res.structuredContent.results[0].attempts[0].code, 'EMPTY', label);
  }

  // Non-HTML media types must not trigger native HTML details admission.
  body = `<html><body>${detail}</body></html>`;
  for (const ct of ['text/xml', 'application/xml']) {
    contentType = ct;
    const res = await invoke('read_pages', { urls: ['https://example.org/xml/' + encodeURIComponent(ct)], reader: 'direct', maxUtf8Bytes: 4000 });
    assert.equal(res.structuredContent.results[0].attempts[0].ok, false, `must reject non-HTML: ${ct}`);
  }
});
