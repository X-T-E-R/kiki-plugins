import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { satisfies } from 'semver';
import { packageFiles } from './package-files.mjs';
import { validateRegistration } from './validate-registration.mjs';
import { listLocalPlugins, resolveLocalPlugin } from './local-plugin.mjs';
const catalog=JSON.parse(await readFile('plugins/marketplace.json','utf8'));
assert.equal(new Set(catalog.plugins.map(p=>p.id)).size,catalog.plugins.length,'Duplicate catalog id');
for(const p of catalog.plugins){assert.ok(p.author&&p.license&&p.version&&p.source);if(!p.source.startsWith('./official/'))assert.ok(p.compatibility?.status);else assert.equal(p.source,`./official/${p.id}`);}
const selected=process.argv[2];
const packages=selected==='catalog' ? [] : selected ? [await resolveLocalPlugin(selected)] : await listLocalPlugins(catalog);
if(selected==='catalog')console.log(`Validated catalog: ${catalog.plugins.length} entries`);
else await checkPackages();
async function checkPackages(){
  const lock=JSON.parse(await readFile('sdk.lock.json','utf8'));
  assert.equal(createHash('sha256').update(await readFile(lock.artifact)).digest('hex'),lock.sha256);
  const sdk=JSON.parse(await readFile('node_modules/@kiki/plugin-sdk/package.json','utf8'));assert.equal(sdk.version,lock.version);
  await mkdir('.tmp',{recursive:true});
  const runner=resolve(process.env.KIKI_HOST_RUNNER??'.tmp/hostRunner.mjs');
  if(!process.env.KIKI_HOST_RUNNER){
    const response=await fetch(`https://raw.githubusercontent.com/X-T-E-R/kiki/${lock.ref}/packages/agent-core-v2/src/app/plugin/hostRunner.mjs`);
    if(!response.ok)throw new Error('Pinned Host runner fetch: '+response.status);
    await writeFile(runner,Buffer.from(await response.arrayBuffer()));
  }
  assert.equal(createHash('sha256').update(await readFile(runner)).digest('hex'),lock.hostRunnerSha256,'Host runner differs from sdk.lock.json');
  const run=(file,args=[])=>{const r=spawnSync(process.execPath,[file,...args],{stdio:'inherit',env:{...process.env,KIKI_HOST_RUNNER:runner}});if(r.status!==0)throw new Error(`Check failed: ${file} (${r.status})`);};
  for(const p of packages){
    const root=resolve('plugins',p.source),m=JSON.parse(await readFile(resolve(root,'kimi.plugin.json'),'utf8'));
    assert.equal(m.name,p.id);assert.ok(satisfies(lock.pluginEngineVersion,m['x-kiki']?.engines?.kiki??'*'));
    await packageFiles(root);
    const module=m['x-kiki']?.entry ? await import(pathToFileURL(resolve(root,m['x-kiki'].entry))) : undefined;
    await validateRegistration(m,module?.register);
    console.log('Validated package',p.id,m.version);
  }
  if(!selected||packages.some(p=>p.source.startsWith('./official/')))run('scripts/build-media.mjs',['--check']);
  if(!selected||selected==='magpie-bridge')run('scripts/build-magpie.mjs',['--check']);
  run('scripts/sync-panel-kit.mjs',['--check']);
  for(const id of ['kiki-extract','kiki-office','kiki-media','kiki-bilibili','kiki-voice','kiki-qq','kiki-phone','kiki-everything','kiki-cua','kiki-uu-remote','kiki-cloud-runner','kiki-visual-brief','kiki-subtext'])if(!selected||selected===id)run(`plugins/official/${id}/scripts/sync-manifest.mjs`,['--check']);
  if(!selected||selected==='kiki-relay')run('--test',['--test-timeout=15000','test/relay.test.mjs']);
  if(!selected||selected==='kiki-qq'){
    run('plugins/official/kiki-qq/scripts/check-host-contract.mjs',[resolve('node_modules/@kiki/plugin-sdk/dist/im.js'),runner]);
    run('plugins/official/kiki-qq/scripts/check-history-contract.mjs',[resolve('node_modules/@kiki/plugin-sdk/dist/im.js'),runner]);
  }
  if(!selected||selected==='kiki-media') { run('plugins/official/kiki-media/scripts/sync-sources.mjs',['--check']); run('scripts/sync-media-catalog.mjs',['--check']); run('--test',['test/media-3d.test.mjs','test/media-concurrency.test.mjs','test/media-runtime-sync.test.mjs']); }
  if(!selected||selected==='kiki-media'||selected.startsWith('kiki-media-'))run('--test',['plugins/official/media-runtime/test/protocol.test.mjs']);
  const timeouts={'kiki-everything':15000,'kiki-qq':15000,'kiki-cua':30000,'kiki-uu-remote':30000,'kiki-cloud-runner':30000,'kiki-anti-slop':30000,'kiki-visual-brief':30000,'kiki-subtext':20000,'magpie-harness-quota':60000};
  for(const {id,source} of packages){
    const root=resolve('plugins',source);
    if(id==='kiki-mail'){run(resolve(root,'scripts/check.mjs'));continue;}
    if(id==='magpie-harness-quota'||id==='model-dispatch-advisor')run(resolve(root,'scripts/sync-manifest.mjs'),['--check']);
    const testDir=resolve(root,'test');
    if(!existsSync(testDir))continue;
    // phone.test.mjs already imports both of its sibling suites.
    const files=id==='kiki-phone'?['phone.test.mjs']:(await readdir(testDir)).filter(file=>file.endsWith('.test.mjs')).sort();
    const timeout=timeouts[id];
    if(files.length)run('--test',[...(timeout ? [`--test-timeout=${timeout}`] : []),...files.map(file=>resolve(testDir,file))]);
  }
}
