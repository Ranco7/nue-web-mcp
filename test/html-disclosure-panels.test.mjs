import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText } from '../lib/html-extraction.mjs';
import { callTool, getTools } from '../lib/tools.mjs';

const full = getTools('full');
const pageUrl = 'https://docs.example.gov/guide/how-to-use';

async function call(name, args) {
  const def = full.find(tool => tool.name === `nue_mcp_${name}`);
  const r = await callTool(def, def.input.parse(args), { fetch: { publicOnly: true } });
  assert.equal(r.isError, undefined, r.content?.[0]?.text);
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
  return r.structuredContent;
}

test('recovers proven WAI-ARIA body accordion panels while keeping banner, nav, and nested hidden content stripped', async t => {
  const html = `<!DOCTYPE html><html><head><title>Map Guide</title></head><body>
    <section aria-label="Official banner">
      <header>
        <button type="button" aria-expanded="false" aria-controls="gov-banner">Here's how you know</button>
      </header>
      <div id="gov-banner" hidden=""><p>Official government banner text that must stay hidden.</p></div>
    </section>
    <header>
      <nav>
        <h2><button type="button" aria-expanded="false" aria-controls="mobile-nav">Menu</button></h2>
        <div id="mobile-nav" hidden><p>Navigation drawer prose inside header must stay hidden.</p></div>
      </nav>
    </header>
    <main role="main">
      <article>
        <div class="accordion">
          <h2><button type="button" aria-expanded="false" aria-controls="sec-1">Section 1: Overview</button></h2>
          <div id="sec-1" class="usa-accordion__content usa-prose" hidden>
            <div class="field field--label-hidden field__item">
              <p>Zones reflect 30-year average annual extreme minimum temperatures.<br>They do not represent the coldest temperature ever recorded.</p>
            </div>
          </div>
          <h2><button type="button" aria-expanded="false" aria-controls="sec-2" id="btn-2">Section 2: Microclimates</button></h2>
          <section id="sec-2" role="region" aria-labelledby="btn-2" hidden="until-found">
            <h3>Local effects</h3>
            <p>Local microclimates, wind exposure, and drainage affect plant survival beyond zone boundaries.</p>
            <p>${'Detailed guidance paragraph for savedText continuation coordinates. '.repeat(25)}</p>
          </section>
        </div>
      </article>
    </main>
  </body></html>`;

  const { text } = htmlToText(html, pageUrl);
  assert.ok(text.includes('30-year average annual extreme minimum temperatures.'));
  assert.ok(text.includes('Local microclimates, wind exposure, and drainage affect plant survival'));
  assert.ok(!text.includes('Official government banner text'));
  assert.ok(!text.includes('Navigation drawer prose'));

  // Exact Read Pages quotes, UTF-16 coordinates, and #128 savedText continuation.
  t.mock.method(globalThis, 'fetch', async () => new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  }));
  const fullFetch = await call('fetch', { url: pageUrl, reader: 'direct', maxChars: 20000, maxUtf8Bytes: 30000 });
  const rp = await call('read_pages', { urls: [pageUrl], query: '30-year average annual extreme minimum', reader: 'direct', maxUtf8Bytes: 4000 });
  assert.equal(rp.results[0].passages.length, 1);
  const p = rp.results[0].passages[0];
  assert.equal(fullFetch.text.slice(p.start, p.end), p.text);

  const clipped = await call('fetch', { url: pageUrl, reader: 'direct', maxChars: 1000, maxUtf8Bytes: 12000 });
  assert.ok(clipped.metadata.savedText);
  const cont = await call('read_output', { ...clipped.metadata.savedText.arguments, maxOutputChars: 1200 });
  assert.equal(cont.text, fullFetch.text.slice(1000, 1000 + cont.text.length));
});

test('fails closed on standalone hidden, aria-hidden, tabs, dialogs, duplicate IDs, forms, non-prose, promo labels, and non-adjacent panels', () => {
  const html = `<!DOCTYPE html><html><body><main><article>
    <p>Visible baseline paragraph with enough text to anchor the article region cleanly.</p>
    <div id="standalone" hidden><p>STANDALONE_HIDDEN should never appear without a controller.</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="aria-h">Aria Hidden</button></h2>
    <div id="aria-h" hidden aria-hidden="true"><p>ARIA_HIDDEN_PANEL must stay hidden.</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="styled">Styled</button></h2>
    <div id="styled" hidden style="display:none"><p>STYLED_PANEL must stay hidden.</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="tab-1" role="tab">Tab</button></h2>
    <div id="tab-1" role="tabpanel" hidden><p>TABPANEL_TEXT must stay hidden.</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="dlg-1" aria-haspopup="dialog">Dialog</button></h2>
    <div id="dlg-1" role="dialog" hidden><p>DIALOG_TEXT must stay hidden.</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="dup-1">Duplicate</button></h2>
    <div id="dup-1" hidden><p>DUP_ID_TEXT must stay hidden because template duplicates id.</p></div>
    <template><div id="dup-1"><p>Template duplicate</p></div></template>
    <h2><button type="button" aria-expanded="false" aria-controls="form-1">Account access</button></h2>
    <div id="form-1" hidden><p>FORM_PANEL sign in prompt.</p><form><input name="u"></form></div>
    <h2><button type="button" aria-expanded="false" aria-controls="rel-1">Related resources</button></h2>
    <div id="rel-1" hidden><p>RELATED_PROMO_TEXT must stay hidden by nonNoteLabel.</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="links-1">Index</button></h2>
    <div id="links-1" hidden><p><a href="/a">LINK_ONLY_ONE</a> <a href="/b">LINK_ONLY_TWO</a></p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="detached-1">Detached</button></h2>
    <p>Intervening prose breaks immediate adjacency.</p>
    <div id="detached-1" hidden><p>DETACHED_PANEL must stay hidden.</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="dis-1" disabled>Disabled</button></h2>
    <div id="dis-1" hidden><p>DISABLED_PANEL must stay hidden.</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="multi-1 multi-2">Expand all</button></h2>
    <div id="multi-1" hidden><p>MULTI_PANEL must stay hidden.</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="bad-nest">Bad Nest</button></h2>
    <div id="bad-nest" hidden><p>BAD_NEST_PANEL<div hidden>unclosed</div>
    <h2><button type="button" aria-expanded="false" aria-controls="glued-1">Glued Attr</button></h2>
    <div hidden=""id="glued-1"><p>GLUED_ATTR_PANEL_MUST_FAIL_CLOSED_TEXT</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="inner-dlg">Inner Role</button></h2>
    <div id="inner-dlg" hidden><div role="dialog"><p>INNER_DIALOG_ROLE_MUST_STAY_HIDDEN</p></div></div>
    <h2><button type="button" aria-expanded="false" aria-controls="inner-nav">Inner Nav</button></h2>
    <div id="inner-nav" hidden><p>Intro prose long enough for check.</p><nav><nav><a href="/x">x</a></nav><p>SMUGGLED_INNER_NAV</p></nav></div>
    <h2><button type="button" aria-expanded="false" aria-controls="self-span">Self Span</button></h2>
    <div id="self-span" hidden><p>SELF_SPAN_BEFORE_PROSE_TWENTY_CHARS</p><span hidden/>SELF_SPAN_LEAK</span></div>
    <h2><button type="button" aria-expanded="false" aria-controls="cls-hid">Class Hidden</button></h2>
    <div id="cls-hid" class="hidden" hidden><p>CLASS_HIDDEN_PANEL_MUST_STAY_HIDDEN</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="aria-promo" aria-label="Related resources">More</button></h2>
    <div id="aria-promo" hidden><p>ARIA_LABEL_PROMO_MUST_STAY_HIDDEN</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="panel-cookie">Settings</button></h2>
    <div id="panel-cookie" role="region" aria-label="Cookie settings" hidden><p>PANEL_COOKIE_ARIA_LABEL_HIDDEN</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="inner-pop">Popover Inner</button></h2>
    <div id="inner-pop" hidden><p>Visible genuine paragraph enough prose.</p><div popover>POP_PRIVATE_TEXT</div></div>
    <h2><button type="button" aria-expanded="false" aria-controls="inner-bare-style">Bare Style</button></h2>
    <div id="inner-bare-style" hidden><p>Visible genuine paragraph enough prose.</p><div style=display:none>BARE_STYLE_PRIVATE</div></div>
    <h2><button type="button" aria-expanded="false" aria-controls="inner-esc-style">Escaped Style</button></h2>
    <div id="inner-esc-style" hidden><p>Visible genuine paragraph enough prose.</p><p style="display&#58;none">ESCAPED_STYLE_PRIVATE</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="inner-aria-space">Aria Space</button></h2>
    <div id="inner-aria-space" hidden><p>Visible genuine paragraph enough prose.</p><p aria-hidden=" true ">ARIA_SPACE_PRIVATE</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="inner-hidden">Inner Hidden</button></h2>
    <div id="inner-hidden" hidden><p>Visible genuine paragraph enough prose.</p><p hidden>INNER_HIDDEN_PRIVATE</p></div>
    <h2><button type="button" aria-expanded="false" aria-controls="trim-id">Trim ID</button></h2>
    <div id=" trim-id " hidden><p>TRIM_ID_MISMATCH_TEXT must stay hidden.</p></div>
    <a href="#nonbtn-ctrl" aria-controls="nonbtn-ctrl">External controller</a>
    <h2><button type="button" aria-expanded="false" aria-controls="nonbtn-ctrl">Non-Button Ctrl</button></h2>
    <div id="nonbtn-ctrl" hidden><p>NON_BUTTON_CTRL_DUP_TEXT must stay hidden.</p></div>
    <h2><button type="button" id="dup-lbl" aria-expanded="false" aria-controls="dup-lbl-panel">Dup Label</button></h2>
    <div id="dup-lbl-panel" aria-labelledby="dup-lbl" hidden><p>DUP_LABELLEDBY_TEXT must stay hidden.</p></div>
    <span id="dup-lbl">Other label</span>
    <h2><button type="button" aria-expanded="false" aria-controls="trail-txt">Heading</button> trailing text</h2>
    <div id="trail-txt" hidden><p>TRAILING_HEADING_TEXT must stay hidden.</p></div>
  </article></main></body></html>`;

  const { text } = htmlToText(html, pageUrl);
  assert.ok(text.includes('Visible baseline paragraph'));
  for (const forbidden of [
    'STANDALONE_HIDDEN', 'ARIA_HIDDEN_PANEL', 'STYLED_PANEL', 'TABPANEL_TEXT',
    'DIALOG_TEXT', 'DUP_ID_TEXT', 'FORM_PANEL', 'RELATED_PROMO_TEXT',
    'LINK_ONLY_ONE', 'DETACHED_PANEL', 'DISABLED_PANEL', 'MULTI_PANEL', 'BAD_NEST_PANEL',
    'GLUED_ATTR_PANEL', 'INNER_DIALOG_ROLE', 'SMUGGLED_INNER_NAV', 'SELF_SPAN_LEAK',
    'CLASS_HIDDEN_PANEL', 'ARIA_LABEL_PROMO', 'PANEL_COOKIE_ARIA_LABEL',
    'POP_PRIVATE_TEXT', 'BARE_STYLE_PRIVATE', 'ESCAPED_STYLE_PRIVATE', 'ARIA_SPACE_PRIVATE',
    'INNER_HIDDEN_PRIVATE', 'TRIM_ID_MISMATCH_TEXT', 'NON_BUTTON_CTRL_DUP_TEXT',
    'DUP_LABELLEDBY_TEXT', 'TRAILING_HEADING_TEXT',
  ]) {
    assert.ok(!text.includes(forbidden), `must not reveal ${forbidden}`);
  }
});
