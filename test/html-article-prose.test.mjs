import assert from 'node:assert/strict';
import test from 'node:test';
import { htmlToText } from '../lib/html-extraction.mjs';

test('compact definition lists keep each term and definition distinct', () => {
  // Reduced from the HTTP message structure glossary. The publisher does not
  // add any source whitespace between </dt> and <dd>.
  const markup = '<dl><dt id="start">Start line</dt><dd>Structured data.</dd>' +
    '<dt>Header fields</dt><dd>Zero or more fields.</dd></dl>After the list.';
  assert.equal(htmlToText(markup).text,
    'Start line\nStructured data.\nHeader fields\nZero or more fields.\nAfter the list.');
});

test('definition lists accept omitted closes and preserve inline text and code examples', () => {
  const markup = '<dl><div><dt title="1 > 0">Nom<dt>Name<dd>In <em>English</em>' +
    '<dd>En français</div></dl><pre>&lt;dt&gt;Literal&lt;dd&gt;Example</pre>';
  const text = htmlToText(markup).text;
  assert.match(text, /Nom\nName\nIn English\nEn français/u);
  assert.match(text, /```\n<dt>Literal<dd>Example\n```/u);
});

test('article headers keep their visible heading and time without product menus', () => {
  // Like the Cloudflare HTTP/3 article: the same header contains the dateline,
  // article h1, and a large index of unrelated product tags.
  const page = '<header><h1>Site name</h1><time>Site clock</time></header>' +
    '<article><header><nav><h2>Explore</h2><time>Menu clock</time></nav>' +
    '<a href="/topics">Tags</a><span hidden><time>Hidden clock</time></span>' +
    '<time datetime="2019-09-26">September 26, 2019</time>' +
    '<h1 id="history">HTTP/3 <em>history</em></h1></header><p>Body.</p></article>' +
    '<header><h2>Other sections</h2></header>';
  const { text } = htmlToText(page, 'https://example.org/story');
  assert.match(text, /September 26, 2019\n+# HTTP\/3 history\[\]\(https:\/\/example\.org\/story#history\)\n+Body\./u);
  assert.doesNotMatch(text, /Site name|clock|Explore|Tags|Other sections/u);
});

test('hidden, inert and ambiguous header prose does not become article content', () => {
  const page = '<article><header hidden><h1>Hidden title</h1></header>' +
    '<header><script>"<time>Script date</time>"</script><a>Unrelated text</a></header>' +
    '<p>Opening.</p><article><header><h2>Nested title</h2></header></article>' +
    '<header><time>Outer date</time></header></article>';
  assert.equal(htmlToText(page).text, 'Opening.\n\n## Nested title\n\nOuter date');
});

test('heading-shaped attributes and example text cannot invent article header facts', () => {
  const page = '<div title="<article>">Before</div><header><h1>Site-only</h1></header>' +
    '<article><header><span title="<time>Wrong date</time>">Not a date</span>' +
    '<textarea><time>Example date</time></textarea><h1>Actual headline</h1></header></article>';
  const text = htmlToText(page).text;
  assert.match(text, /# Actual headline/u);
  assert.doesNotMatch(text, /Site-only|Wrong date|Example date|Not a date/u);
});
