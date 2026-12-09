import { z } from 'zod';

const ranges = new WeakMap();

// Keep numbers intact through SDK/Worker schema validation so the caller can see both values.
export function boundedInt(min, max = Number.MAX_SAFE_INTEGER) {
  const schema = z
    .number()
    .int()
    .describe(
      max === Number.MAX_SAFE_INTEGER
        ? `Values below ${min} are adjusted to ${min}.`
        : `Automatically adjusted to the inclusive range ${min}–${max}.`,
    );
  ranges.set(schema, [min, max]);
  return schema;
}

export const presets = {
  fast: {
    limit: 4,
    maxProviders: 1,
    timeoutMs: 5000,
    researchProviders: 1,
    maxPages: 1,
  },
  normal: {
    limit: 8,
    maxProviders: 2,
    timeoutMs: 15000,
    researchProviders: 4,
    maxPages: 4,
  },
  deep: {
    limit: 12,
    maxProviders: 3,
    timeoutMs: 24000,
    researchProviders: 8,
    maxPages: 8,
  },
  max: {
    limit: 20,
    maxProviders: 4,
    timeoutMs: 40000,
    researchProviders: 12,
    maxPages: 12,
  },
};
export const jobCaps = { maxProviders: 16, maxPages: 48 }; // Four subqueries, each with four engines and twelve candidates.

export function toolArguments(def, supplied) {
  const args = { ...supplied },
    adjustments = [];
  const research = def.name === 'nue_mcp_research';
  const preset = args.preset && presets[args.preset];
  if (preset && research && args.action !== 'status') {
    args.maxProviders ??= preset.researchProviders;
    args.maxPages ??= preset.maxPages;
  } else if (preset && !research) {
    args.limit ??= preset.limit;
    if (def.name !== 'nue_mcp_search_web' || args.timeoutMs === undefined)
      args.timeoutMs = preset.timeoutMs;
    args.maxProviders ??= args.providers?.length || preset.maxProviders;
  }
  for (const [name, schema] of Object.entries(def.input.shape)) {
    const range = ranges.get(schema.unwrap?.() ?? schema);
    if (!range || args[name] === undefined) continue;
    if (!Number.isSafeInteger(args[name]))
      throw Error(`BAD_REQUEST: ${name} must be a safe integer`);
    const [min, upper] = range;
    const max =
      research && Object.hasOwn(jobCaps, name) && args.action !== 'resume'
        ? 12
        : upper;
    const applied = Math.max(min, Math.min(max, args[name]));
    if (applied !== args[name]) {
      adjustments.push({ parameter: name, requested: args[name], applied });
      args[name] = applied;
    }
  }
  return { args, adjustments };
}
