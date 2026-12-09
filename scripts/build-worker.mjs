import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { keepHtmlparserPackageSideEffects } from './htmlparser2-side-effects.mjs';

const notices = await readFile(new URL('../LICENSES.release-heading.txt', import.meta.url), 'utf8');
await build({
  entryPoints: ['src/worker.mjs'],
  outfile: 'dist/worker.mjs',
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  minify: true,
  legalComments: 'eof',
  plugins: [keepHtmlparserPackageSideEffects()],
  footer: { js: '/*!\n' + notices.trimEnd() + '\n*/' },
});
