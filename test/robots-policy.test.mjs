import assert from 'node:assert/strict';
import { test } from 'node:test';
import { robotsPolicy } from '../lib/robots-policy.mjs';

test('REP matches normalized octets, end anchors and allow-on-tie', () => {
  const allow = robotsPolicy([
    'User-agent: *',
    'Disallow: /articles/*/draft$',
    'Disallow: /literal%2A',
    'Disallow: /café?$',
    'Disallow: /same',
    'Allow: /same',
  ].join('\n'), 'nue-web-mcp');
  const url = path => new URL(path, 'https://example.org/');
  assert.equal(allow(url('/articles/one/draft')), false);
  assert.equal(allow(url('/articles/one/draft?approved=1')), true);
  assert.equal(allow(url('/literal%2a')), false);
  assert.equal(allow(url('/literal-born')), true);
  assert.equal(allow(url('/same')), true);
  assert.equal(allow(url('/caf%C3%A9?')), false);
  assert.equal(allow(url('/caf%C3%A9?show=all')), true);
  const accent = robotsPolicy('User-agent: *\nDisallow: /café', 'nue-web-mcp');
  assert.equal(accent(url('/caf%C3%A9?show=all')), false);
});
