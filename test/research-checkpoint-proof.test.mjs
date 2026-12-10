import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acquiredSectionLocation, cloneResearchCheckpoint, decodeResearchCheckpoint, encodeResearchCheckpoint,
  hasSectionAcquisition, withSectionAcquisition,
} from '../lib/research-checkpoint-proof.mjs';

const target = 'https://example.org/library#measurement';
const text = '確認済み🌙。';
const quote = { start: 6, end: 6 + text.length, text, queryMatch: 'exact' };
const passage = { url: target, query: 'target', passages: [quote] };
const group = { ...passage };
const other = { ...group, query: 'later' };
const scope = { kind: 'fragment', start: 0, end: 30 };
const publisher = 'https://publisher.example.org/redirected-report';

test('proof is private, snapshot-bound and not shared by acquisitions with the same request URL', () => {
  const job = { used: { pages: 8 }, sources: [
    withSectionAcquisition({ ...passage, passageScope: scope,
      relatedPassages: [withSectionAcquisition({ ...group }, 6, true),
        withSectionAcquisition({ ...group, query: 'independent' }, undefined, publisher)],
      pendingPassages: [{ ...other, query: 'unsaved' }, withSectionAcquisition({ ...other }, 4, true)],
    }, 3),
    { ...passage, passageScope: scope, relatedPassages: [{ ...group }], pendingPassages: [{ ...other }] },
  ] };
  const raw = encodeResearchCheckpoint(job), old = JSON.parse(raw);
  const ledger = old.sectionAcquisitionLedger;
  assert.deepEqual(ledger.slots, [[0,0,0,3,null], [0,1,0,6,true], [0,1,1,0,publisher], [0,2,1,4,true]]);
  assert.deepEqual(JSON.parse(JSON.stringify(job)).sources, old.sources);
  assert.ok(old.sources.every(source => [...source.relatedPassages, ...source.pendingPassages]
    .every(record => Object.keys(record).length === 3)));
  assert.equal(encodeResearchCheckpoint(decodeResearchCheckpoint(raw)), raw);
  for (const restored of [cloneResearchCheckpoint(job), decodeResearchCheckpoint(raw)]) {
    assert.equal(hasSectionAcquisition(restored.sources[0]), true);
    assert.equal(hasSectionAcquisition(restored.sources[0].relatedPassages[0]), true);
    assert.equal(hasSectionAcquisition(restored.sources[0].relatedPassages[1]), false);
    assert.equal(acquiredSectionLocation(restored.sources[0].relatedPassages[1]), publisher);
    assert.equal(hasSectionAcquisition(restored.sources[0].pendingPassages[0]), false);
    assert.equal(hasSectionAcquisition(restored.sources[0].pendingPassages[1]), true);
    assert.equal(hasSectionAcquisition(restored.sources[1]), false);
    assert.equal(hasSectionAcquisition(restored.sources[1].relatedPassages[0]), false);
  }

  // Older writers may drop the ledger or keep it after moving/appending
  // records. The shifted positions and same URL are not proof of identity.
  const dropped = { ...old };
  delete dropped.sectionAcquisitionLedger;
  old.used.pages++;
  old.sources[0].pendingPassages.shift();
  old.sources[1].relatedPassages.push({ ...group });
  for (const baseline of [dropped, old]) {
    const rebuilt = decodeResearchCheckpoint(JSON.stringify(baseline));
    assert.ok(rebuilt.sources.every(source => [source, ...source.relatedPassages, ...source.pendingPassages]
      .every(record => !hasSectionAcquisition(record) && acquiredSectionLocation(record) === undefined)));
    assert.equal(JSON.parse(encodeResearchCheckpoint(rebuilt)).sectionAcquisitionLedger, undefined);
  }
});

test('old inline hints remain usable as historical locations without proposing a new proof', () => {
  const legacy = {
    used: { pages: 3 }, sources: [{ ...passage, passageScope: scope, sectionAcquisitionVerified: true,
      relatedPassages: [
        { ...group, verifiedFragment: true, sectionAcquisitionVerified: true },
        { ...other, documentUrl: publisher },
      ],
    }],
  };
  const loaded = decodeResearchCheckpoint(JSON.stringify(legacy));
  const latest = JSON.parse(encodeResearchCheckpoint(loaded));
  assert.deepEqual(latest.sectionAcquisitionLedger.slots, [[0,1,0,0,true], [0,1,1,0,publisher]]);
  const [a,b] = loaded.sources[0].relatedPassages;
  assert.equal(hasSectionAcquisition(a), false);
  assert.equal(acquiredSectionLocation(a), true);
  assert.equal(acquiredSectionLocation(b), publisher);
  assert.deepEqual(latest.sources, [{ ...passage, passageScope: scope, relatedPassages: [group, other] }]);
});
