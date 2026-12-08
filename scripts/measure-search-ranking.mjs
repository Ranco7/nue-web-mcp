// Offline CPU-only A/B, not a measurement of web retrieval latency.
// Usage: node scripts/measure-search-ranking.mjs /path/to/baseline-checkout
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { groupResults } from '../lib/result-identity.mjs';
import { rankGroups } from '../lib/routing.mjs';
import { retrievalProfile } from '../lib/search-relevance.mjs';

const baseline = process.argv[2];
if (!baseline) throw new Error('Provide a baseline checkout containing lib/routing.mjs');
const { rankGroups: before } = await import(pathToFileURL(resolve(baseline, 'lib/routing.mjs')));
const modes = [
  ['fusion', {}],
  ['documentation', { profile: retrievalProfile('Canopy storage manual cold lookup') }],
  ['localized', { localized: true, profile: retrievalProfile('Canopy 存储文档中文版') }],
];

for (const n of [8, 20]) {
  const groups = groupResults(Array.from({ length: 3 }, (_, provider) => ({
    key: 'source' + provider, results: Array.from({ length: n }, (_, i) => {
      const j = (i * 11 + provider * 7) % (n * 2 + 1);
      const prefix = j % 4 === 0 ? 'docs.canopy.example/zh/reference' :
        j % 3 === 0 ? 'docs.canopy.example/en/reference' : 'journal' + (j % 9) + '.example/field';
      return { url: 'https://' + prefix + '/storage/' + j, title: 'Canopy storage notes ' + j };
    }),
  })));
  for (const [mode, profile] of modes) {
    const options = { ...profile, diversify: true };
    assert.deepEqual(rankGroups(groups, 8, options), before(groups, 8, options), mode);
    const sample = (rank, count) => {
      const start = performance.now();
      for (let i = 0; i < count; i++) rank(groups, 8, options);
      return (performance.now() - start) * 1000 / count;
    };
    const algorithms = [before, rankGroups], timings = [[], []];
    for (const rank of algorithms) sample(rank, 75);
    for (let i = 0; i < 11; i++) {
      for (const k of [i % 2, 1 - i % 2]) timings[k].push(sample(algorithms[k], 80));
    }
    const [oldUs, newUs] = timings.map(samples => samples.sort((a, b) => a - b)[5]);
    console.log(JSON.stringify({ mode, candidates: groups.length, oldUs: +oldUs.toFixed(1),
      newUs: +newUs.toFixed(1), speedup: +(oldUs / newUs).toFixed(2) }));
  }
}
