import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getTools } from '../lib/tools.mjs';
import { toolArguments } from '../lib/tool-budgets.mjs';
import { resolveSearchOptions } from '../lib/search.mjs';

const all = getTools('full');
const advanced = all.find(tool => tool.name === 'nue_mcp_search_web');
const reference = all.find(tool => tool.name === 'nue_mcp_search');
const query = 'identify the original cobalt ledger';

function checked(tool, args) {
  const supplied = tool.input.parse({ query, ...args });
  return toolArguments(tool, supplied);
}

test('only advanced search accepts an explicit time budget', () => {
  assert.equal(reference.input.safeParse({ query, timeoutMs: 1400 }).success, false);
  assert.equal(advanced.input.safeParse({ query, timeoutMs: 1349.9 }).success, false);
  assert.equal(checked(advanced).args.timeoutMs, undefined);
  assert.equal(resolveSearchOptions(checked(advanced).args).timeoutMs, 15000);
});

test('explicit time overrides only the preset time, preserving provider and result caps', () => {
  const routing = { preset: 'fast', mode: 'merge', providers: ['exa', 'firecrawl'], maxProviders: 2, limit: 6 };
  const without = checked(advanced, routing);
  assert.equal(without.args.timeoutMs, 5000);
  const withBudget = checked(advanced, { ...routing, timeoutMs: 1400 });
  assert.deepEqual(withBudget.args, { ...without.args, timeoutMs: 1400 });
  assert.deepEqual(withBudget.adjustments, []);
});

test('explicit time bounds are reported through existing adjustments', () => {
  assert.deepEqual(checked(advanced, { timeoutMs: 9 }).adjustments, [
    { parameter: 'timeoutMs', requested: 9, applied: 1000 },
  ]);
  assert.equal(checked(advanced, { timeoutMs: 90000 }).args.timeoutMs, 60000);
});
