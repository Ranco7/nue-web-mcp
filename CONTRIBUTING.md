# Contributing to Nue Web MCP

Thank you for helping improve `nue-web-mcp`. This guide lives in the GitHub source repository (not in the npm `files` tarball) and documents the verified local development workflow, repository contracts, and reporting boundaries.

## Prerequisites

- **Technical runtime minimum**: Node.js `>= 20.3.0` (`engines.node` in `package.json` and `package-lock.json`; `lib/server.mjs` uses `AbortSignal.any` on HTTP requests).
- **Recommended maintained runtime & full test suite**: Node.js `22+` (a maintained LTS such as Node.js 22 or 24; Node.js 20 reached EOL in April 2026, and `test/archive-commit.test.mjs` uses `Promise.withResolvers`, which requires Node.js `>= 22.0.0`).
- **Install dependencies from a GitHub source checkout**:

```sh
npm ci
```

## Running tests and local checks

Run the automated test suite from a clean environment without `NUE_PRESET` or `MCP_AUTH_TOKEN` exported (several integration tests inherit process env defaults):

```sh
env -u NUE_PRESET -u MCP_AUTH_TOKEN npm test
```

Targeted test file:

```sh
node --test test/retire-lite-migration.test.mjs
```

Build the Worker bundle locally from a source checkout (writes gitignored `dist/worker.mjs`, does not deploy; `src/worker.mjs` and `scripts/build-worker.mjs` are source-repo files omitted from `package.json` `files`):

```sh
npm run build:worker
```

Preview what an npm package tarball would include:

```sh
npm pack --dry-run
```

> Benchmark comparison scripts under `scripts/` (`compare-web-mcp.mjs`, `compare-web-core.mjs`, `measure-fx-*.mjs`) make live network requests. Some comparison modes in `scripts/compare-web-mcp.mjs` (`reference`, `--feeds`, RSS targets) additionally require Python `uvx`, and proxy-only environments use `NUE_COMPARE_PROXY=1`.

## Repository contracts to preserve

1. **Calendar version sync (`test/version.test.mjs`)**: Release versions use Beijing date format `YYYY.M.D`. Before each deployment, update `lib/version.mjs`, `package.json`, and `package-lock.json` (`version` and `packages[""].version`) to the current Beijing release date; keep the same version for repeat deployments that day (Git commit IDs distinguish them). Run `node --test test/version.test.mjs` before deploying, then verify the version reported by MCP initialization and health after deployment.
2. **Engine floor sync**: Keep `engines.node` in `package.json` and `packages[""].engines.node` in `package-lock.json` aligned without altering dependency resolution.
3. **Public tool names and legacy compatibility (`lib/tool-names.mjs`, `test/catalog-compatibility.test.mjs`, `test/retire-lite-migration.test.mjs`)**: Keep the six `bin` entries in `package.json` intact, keep `NUE_TOOLSET` backward-compatible, and preserve legacy tool-name remapping (`publicToolRequest`).
4. **Node.js vs Worker parity (`src/worker.mjs`, `scripts/build-worker.mjs`)**: Do not import `node:*` built-ins into modules reachable from `src/worker.mjs`. If dependencies bundled into `dist/worker.mjs` change, review `LICENSES.release-heading.txt` and `scripts/htmlparser2-side-effects.mjs`.
5. **Bilingual README parity**: Keep `README.md` (Simplified Chinese) and `README.en.md` (English) aligned on behavior, limits, defaults, and examples.

## Reporting bugs and security issues

- **General bugs and docs issues**: Open an issue at <https://github.com/Ranco7/nue-web-mcp/issues> with your Node.js version (`node -v`), transport (`stdio`, Node HTTP, or Worker), minimal reproduction parameters, and exact error text. Do not paste tokens, private URLs, or secrets into public issues.
- **Security boundaries**: Nue fetches untrusted public URLs, enforces public-network DNS filtering on Node.js (`lib/public-network.mjs`), and supports Bearer auth + `Origin` checks on `/mcp`. Never post live credentials, tokens, or exploit payloads publicly; redact sensitive details or contact the repository maintainer privately through GitHub if reporting a security-sensitive bug.
