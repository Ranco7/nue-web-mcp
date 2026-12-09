import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { keepHtmlparserPackageSideEffects } from '../scripts/htmlparser2-side-effects.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'nue-parser-metadata-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const importer = join(root, 'node_modules/htmlparser2/dist/esm/index.js');
  const target = join(root, 'node_modules/domutils/lib/esm/index.js');
  const parser = join(root, 'node_modules/htmlparser2/package.json');
  const domutils = join(root, 'node_modules/domutils/package.json');
  for (const part of ['htmlparser2/dist/esm','domutils/lib/esm'])
    await mkdir(join(root, 'node_modules', part), {recursive:true});
  const json = (file, value) => writeFile(file, JSON.stringify(value));
  await json(parser, {name:'htmlparser2',dependencies:{domutils:'^3.2.2'}});
  await json(join(root, 'node_modules/domutils/lib/esm/package.json'), {type:'module'});
  let handler, count = 0;
  let resolution = {path:target,namespace:'file',errors:[]};
  keepHtmlparserPackageSideEffects().setup({
    onResolve({filter}, callback) { assert.equal(filter.test('domutils'), true); handler = callback; },
    async resolve(path, options) {
      assert.equal(path, 'domutils');
      assert.equal(options.pluginData.checkingHtmlparser, true);
      count++;
      return resolution;
    },
  });
  const invoke = opts => handler({path:'domutils', importer, kind:'import-statement', ...opts});
  return { root, target, parser, domutils, json, invoke,
    count: () => count, setResult: next => { resolution = next; } };
}

test('the Worker hint reuses the publisher package manifest, not its nested ESM type manifest', async t => {
  const f = await fixture(t);
  assert.equal(await f.invoke(), undefined, 'missing root metadata may not change bundling');
  await f.json(f.domutils, {name:'domutils', sideEffects:false});
  assert.deepEqual(await f.invoke(), {
    path:f.target, namespace:'file', sideEffects:false, watchFiles:[f.parser,f.domutils],
  });
  await writeFile(f.domutils, '{incomplete');
  assert.equal(await f.invoke(), undefined);
  for (const value of [{name:'domutils',sideEffects:true}, {name:'domutils'}, {name:'other',sideEffects:false}]) {
    await f.json(f.domutils,value);
    assert.equal(await f.invoke(), undefined);
  }
  await f.json(f.domutils,{name:'domutils',sideEffects:false});
  await f.json(f.parser,{name:'htmlparser2',dependencies:{}});
  assert.equal(await f.invoke(), undefined, 'a future package that does not depend on domutils may not get the hint');
});

test('unrelated and unresolved module imports use the ordinary resolver', async t => {
  const f = await fixture(t);
  await f.json(f.domutils,{name:'domutils',sideEffects:false});
  const badImports = [{importer:join(f.root,'project/htmlparser2/dist/esm/index.js')},
    {kind:'require-call'}, {pluginData:{checkingHtmlparser:true}}];
  for (const args of badImports) assert.equal(await f.invoke(args), undefined);
  assert.equal(f.count(), 0);
  f.setResult({path:f.target,namespace:'file',external:true,errors:[]});
  assert.equal(await f.invoke(), undefined);
  f.setResult({path:f.target,namespace:'file',errors:[{text:'unresolved'}]});
  assert.equal(await f.invoke(), undefined);
  f.setResult({path:join(f.root,'project/domutils/lib/esm/index.js'),namespace:'file',errors:[]});
  assert.equal(await f.invoke(), undefined);
});
