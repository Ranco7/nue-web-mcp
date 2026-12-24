import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicAddress } from '../lib/public-network.mjs';

test('publicAddress classifies public unicast, IANA special-purpose ranges, and malformed IPv6 offline', () => {
  const allowed = [
    '1.1.1.1',
    '93.184.216.34',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '::ffff:93.184.216.34',
    // Boundaries immediately outside newly classified IPv6 special-purpose prefixes.
    '3ffe::1',
    '4000::1',
    '5eff::1',
    '5f01::1',
    '64:ff9b:2::1',
  ];
  for (const ip of allowed) {
    assert.equal(publicAddress(ip), true, `expected public unicast: ${ip}`);
  }

  const blocked = [
    // Existing IPv4 special ranges & IPv4-mapped equivalents
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254',
    '172.16.0.1', '192.0.2.1', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:169.254.169.254',
    // Existing IPv6 special ranges (including renamed 2001:10::/28 deprecatedOrchid & zone-indexed link-local)
    '::', '::1', '64:ff9b::1.2.3.4', '100::1', '2001:db8::1', '2001:10::1', '2001:20::1',
    '2002:c000:204::1', 'fc00::1', 'fd12:3456:789a::1', 'fe80::1', 'febf::1', 'fe80::1%en0', 'ff02::1',
    // Newly classified IANA IPv6 special-purpose ranges in ipaddr.js 2.5.0
    '3fff::1', '3fff:0fff:ffff:ffff:ffff:ffff:ffff:ffff', // RFC 9637 documentation
    '5f00::1', '5f00:ffff::1', // RFC 9602 SRv6 SIDs
    '64:ff9b:1::1', '64:ff9b:1:ffff::1', // RFC 8215 local-use IPv4/IPv6 translation
    'fec0::1', 'feff::1', // RFC 3879 deprecated site-local
  ];
  for (const ip of blocked) {
    assert.equal(publicAddress(ip), false, `expected non-unicast blocked: ${ip}`);
  }

  // Strict IPv6 validation (#206): reject >4-digit hextets and :: compressing 0 groups.
  const malformed = [
    '2606:4700:4700::00001',
    '1:2:3:4:5:6:7::8',
    '::1:2:3:4:5:6:7:8',
    '0:0:0:0:0:ffff::127.0.0.1',
  ];
  for (const ip of malformed) {
    assert.throws(() => publicAddress(ip), /neither IPv6 nor IPv4/u, `expected strict reject: ${ip}`);
  }
});
