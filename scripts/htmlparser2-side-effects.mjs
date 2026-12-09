import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const importerPath = /[/\\]node_modules[/\\]htmlparser2[/\\]dist[/\\]esm[/\\]index\.js$/u;
const domutilsPath = /[/\\]node_modules[/\\]domutils[/\\]lib[/\\]esm[/\\]index\.js$/u;

async function optionalPackage(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    // This is only advisory metadata; the ordinary resolver remains usable.
    return undefined;
  }
}

export function keepHtmlparserPackageSideEffects() {
  return {
    name: 'htmlparser2-esm-package-side-effects',
    setup(build) {
      build.onResolve({ filter: /^domutils$/ }, async args => {
        if (args.pluginData?.checkingHtmlparser || args.kind !== 'import-statement' ||
            !importerPath.test(args.importer)) return;
        const resolved = await build.resolve(args.path, {
          importer: args.importer, resolveDir: args.resolveDir, kind: args.kind,
          pluginData: { checkingHtmlparser: true },
        });
        if (resolved.errors.length || resolved.external || resolved.namespace !== 'file' ||
            !domutilsPath.test(resolved.path)) return;
        const parserRoot = join(dirname(args.importer), '..', '..', 'package.json');
        const domutilsRoot = join(dirname(resolved.path), '..', '..', 'package.json');
        const [parser, utils] = await Promise.all([
          optionalPackage(parserRoot), optionalPackage(domutilsRoot),
        ]);
        // The nested package.json only sets ESM type. Mirror the verified root
        // declaration so the unused serializer does not survive tree shaking.
        if (parser?.name !== 'htmlparser2' || typeof parser.dependencies?.domutils !== 'string' ||
            utils?.name !== 'domutils' || utils.sideEffects !== false) return;
        return {
          path: resolved.path, namespace: 'file', sideEffects: false,
          watchFiles: [parserRoot, domutilsRoot],
        };
      });
    },
  };
}
