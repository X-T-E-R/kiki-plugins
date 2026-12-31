import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, cp, rm, readdir, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { inc } from 'semver';
import yauzl from 'yauzl';
import { packageFiles } from '../scripts/package-files.mjs';
import { retainHistoricalIcons, readArchiveIcon } from '../scripts/historical-icons.mjs';
import { pack, packLocalPlugin } from '../scripts/pack.mjs';
import { changedPackages } from '../scripts/changes.mjs';
import { startPluginMarketplaceServer } from '../scripts/dev-plugin-marketplace-server.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
await mkdir('.tmp',{recursive:true});
test('deterministic ZIPs, complete digest/icon contract, metadata reuse and immutable versions',async()=>{
 const dir=await mkdtemp(resolve('.tmp/pack-test-'));
 try{
  await cp('plugins',join(dir,'plugins'),{recursive:true});
  const opts={pluginsRoot:join(dir,'plugins'),outDir:join(dir,'first'),tag:'batch-1',revision:'a'.repeat(40)};
  const catalog=JSON.parse(await readFile(join(opts.pluginsRoot,'marketplace.json'),'utf8'));
  const packagedIds=['kiki-output-layer','kiki-cloudflare','kiki-relay','kiki-office','kiki-writing','kiki-extract','kiki-notion','kiki-media','kiki-task-board','kiki-work','kiki-pet','kiki-sites','kiki-bilibili','kiki-voice','kiki-phone','kiki-everything','kiki-qq','kiki-mail','kiki-cua','kiki-uu-remote','kiki-cloud-runner','kiki-anti-slop','kiki-visual-brief','kiki-subtext','magpie-bridge'];
  const external=catalog.plugins.filter(p=>!p.source.startsWith('./official/'));
  assert.deepEqual(catalog.plugins.filter(p=>p.source.startsWith('./official/')).map(p=>p.id),packagedIds);
  assert.deepEqual(external.map(p=>p.id),['kimi-datasource','kimi-webbridge','superpowers','vercel-plugin','modern-web-guidance']);
  const first=await pack(opts);assert.deepEqual(first.newPackages.map(p=>p.id),packagedIds);assert.deepEqual(first.index.plugins.map(p=>p.id),catalog.plugins.map(p=>p.id));assert.equal(first.index.plugins.length,30);assert.deepEqual(first.index.plugins.filter(p=>p.id.startsWith('kiki-media')).map(p=>p.id),['kiki-media']);
  const antiSlopFiles=await packageFiles(join(opts.pluginsRoot,'official/kiki-anti-slop'));
  for(const hookFile of ['lib/guardrail-hook.mjs','lib/subagent-start-hook.mjs','lib/subagent-stop-hook.mjs','lib/stop-hook.mjs','skills/anti-slop-bootstrap/SKILL.md','THIRD_PARTY_NOTICES.md'])assert.ok(antiSlopFiles.includes(hookFile),`kiki-anti-slop ZIP missing ${hookFile}`);
  const visualBriefFiles=await packageFiles(join(opts.pluginsRoot,'official/kiki-visual-brief'));
  for(const assetFile of ['entry.mjs','panel.html','lib/definitions.mjs','lib/assets/brief-themes.css','lib/py/render_brief.py','lib/py/pack_screenshots.py'])assert.ok(visualBriefFiles.includes(assetFile),`kiki-visual-brief ZIP missing ${assetFile}`);
  const subtextFiles=await packageFiles(join(opts.pluginsRoot,'official/kiki-subtext'));
  for(const assetFile of ['entry.mjs','panel.html','icon.svg','lib/definitions.mjs','lib/config.mjs','lib/client.mjs','lib/tools.mjs','lib/panel-session.mjs'])assert.ok(subtextFiles.includes(assetFile),`kiki-subtext ZIP missing ${assetFile}`);
  for(const p of external){const entry=first.index.plugins.find(x=>x.id===p.id);for(const field of ['version','source','sha256','license','compatibility'])assert.deepEqual(entry[field],p[field]);}
  assert.deepEqual((await readdir(join(opts.outDir,'assets'))).sort(),['marketplace.json','SHA256SUMS',...first.newPackages.map(p=>p.filename)].sort());
  const second=await pack({...opts,outDir:join(dir,'second')});
  for(const p of first.newPackages){assert.equal(p.sha256,second.newPackages.find(x=>x.id===p.id).sha256);assert.equal(sha(await readFile(join(opts.outDir,'assets',p.filename))),p.sha256);const entry=first.index.plugins.find(x=>x.id===p.id);const manifest=JSON.parse(await readFile(join(opts.pluginsRoot,'official',p.id,'kimi.plugin.json')));assert.equal(entry.engines?.kiki,manifest['x-kiki']?.engines?.kiki);assert.equal(entry.version,manifest.version);if(manifest.icon)assert.ok(entry.icon.endsWith(`/icon-${manifest.version}.svg`));else assert.equal(entry.icon,undefined);}
  const lineEndingFile=join(opts.pluginsRoot,'official/kiki-writing/panel.html');
  await writeFile(lineEndingFile,(await readFile(lineEndingFile,'utf8')).replaceAll('\r\n','\n').replaceAll('\n','\r\n'));
  const oldTz=process.env.TZ;process.env.TZ='Pacific/Honolulu';
  let alternate;try{alternate=await pack({...opts,outDir:join(dir,'alternate-platform')});}finally{if(oldTz===undefined)delete process.env.TZ;else process.env.TZ=oldTz;}
  for(const p of first.newPackages)assert.equal(alternate.newPackages.find(x=>x.id===p.id).sha256,p.sha256);
  const catalogPath=join(opts.pluginsRoot,'marketplace.json');catalog.plugins[0].description='Changed description only';catalog.plugins[0].localizations={zh:{description:'本地办公文档'},'example-locale':{keywords:['fixture']}};await writeFile(catalogPath,JSON.stringify(catalog));
  const reused=await pack({...opts,outDir:join(dir,'reuse'),tag:'batch-2',previous:first.index});assert.equal(reused.newPackages.length,0);for(const p of first.index.plugins)assert.equal(reused.index.plugins.find(x=>x.id===p.id).source,p.source);
  assert.deepEqual(reused.index.plugins[0].localizations,catalog.plugins[0].localizations);
  const panel=join(opts.pluginsRoot,'official/kiki-writing/panel.html');await writeFile(panel,(await readFile(panel,'utf8'))+'\n');
  const writingVersion=first.index.plugins.find(p=>p.id==='kiki-writing').version;
  const immutableError=error=>error.message===`Immutable kiki-writing@${writingVersion} changed; bump its version`;
  await assert.rejects(pack({...opts,outDir:join(dir,'reject'),previous:first.index}),immutableError);
  await assert.rejects(pack({...opts,outDir:join(dir,'reject-retired-version'),previous:{...first.index,plugins:first.index.plugins.filter(p=>p.id!=='kiki-writing')}}),immutableError);
  const manifestPath=join(opts.pluginsRoot,'official/kiki-writing/kimi.plugin.json'),m=JSON.parse(await readFile(manifestPath));m.version=inc(writingVersion,'patch');await writeFile(manifestPath,JSON.stringify(m));
  const update=await pack({...opts,outDir:join(dir,'updated'),tag:'batch-3',previous:first.index});assert.deepEqual(update.newPackages.map(p=>p.id),['kiki-writing']);
  m.icon='../private.svg';await writeFile(manifestPath,JSON.stringify(m));
  await assert.rejects(pack({...opts,outDir:join(dir,'reject-icon-escape')}),/Path escapes root/);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('change mapping includes unified media for every donor and metadata builds no ZIP',()=>{
 const packages=['kiki-writing','kiki-extract','kiki-media','kiki-office','kiki-notion'].map(id=>({id,source:`./official/${id}`}));
 packages.push({id:'kiki-error-pulse',source:'./kiki-error-pulse'});
 assert.deepEqual(changedPackages(['plugins/kiki-error-pulse/lib/scanner.mjs'],packages).packages,['kiki-error-pulse']);
 assert.deepEqual(changedPackages(['plugins/official/media-runtime/runtime.mjs'],packages).packages,['kiki-media']);
 assert.deepEqual(changedPackages(['plugins/marketplace.json'],packages),{packages:[],metadataOnly:true});
 for(const vendor of ['openai','google','ark','xai','minimax','stepfun','novita','agnes','newapi','comfyui']) assert.deepEqual(changedPackages([`plugins/official/kiki-media-${vendor}/src/adapters.mjs`],packages).packages,['kiki-media']);
 assert.equal(changedPackages(['sdk.lock.json'],packages).packages.length,packages.length);
});
test('dev catalog digest matches exactly served immutable bytes and hides dotfiles',async()=>{
 const dir=await mkdtemp(resolve('.tmp/dev-test-'));
 const s=await startPluginMarketplaceServer({outDir:dir});
 try{const index=await(await fetch(s.marketplaceUrl)).json();for(const p of index.plugins.filter(p=>p.id.startsWith('kiki-'))){const response=await fetch(p.source);assert.equal(response.status,200);assert.equal(sha(Buffer.from(await response.arrayBuffer())),p.sha256);}assert.equal((await fetch(new URL('.kimi-plugin-marketplace-build.json',s.marketplaceUrl))).status,403);}finally{await s.close();await rm(dir,{recursive:true,force:true});}
});

test('versioned icons survive a new site build and retired entries without overwrites',async()=>{
 const dir=await mkdtemp(resolve('.tmp/history-test-'));
 try{
  const pluginsRoot=join(dir,'plugins'),root=join(pluginsRoot,'official/kiki-writing');
  await cp('plugins/official/kiki-writing',root,{recursive:true});
  const entry=JSON.parse(await readFile('plugins/marketplace.json')).plugins.find(p=>p.id==='kiki-writing');
  await writeFile(join(pluginsRoot,'marketplace.json'),JSON.stringify({version:'1',plugins:[entry]}));
  const first=await pack({pluginsRoot,outDir:join(dir,'first'),tag:'history-1'});
  const old=first.index.plugins[0],archive=await readFile(join(dir,'first/assets',first.newPackages[0].filename));
  const oldIcon=await readFile(join(root,'icon.svg'));
  await writeFile(join(root,'icon.svg'),oldIcon.toString().replaceAll('\r\n','\n').replaceAll('\n','\r\n'));
  const same=await pack({pluginsRoot,outDir:join(dir,'line-endings'),tag:'history-line-endings',previous:first.index});
  assert.equal(same.newPackages.length,0);
  assert.deepEqual(await readFile(join(dir,'line-endings',`official/kiki-writing/icon-${old.version}.svg`)),oldIcon);
  await retainHistoricalIcons(first.index,join(dir,'line-endings'),async()=>archive);
  const manifestPath=join(root,'kimi.plugin.json'),manifest=JSON.parse(await readFile(manifestPath));
  manifest.version=inc(manifest.version,'patch');await writeFile(manifestPath,JSON.stringify(manifest));
  await writeFile(join(root,'icon.svg'),oldIcon.toString().replace('stroke-width="1.35"','stroke-width="1.4"'));
  const site=join(dir,'site');
  const next=await pack({pluginsRoot,outDir:site,tag:'history-2',previous:first.index});
  assert.equal(next.newPackages.length,1);
  const path=`official/kiki-writing/icon-${old.version}.svg`;
  await assert.rejects(readFile(join(site,path)),{code:'ENOENT'});
  const urls=[];
  const receipts=await retainHistoricalIcons(first.index,site,async url=>{urls.push(url);assert.equal(url,old.source);return archive;});
  assert.equal(receipts.length,1);assert.deepEqual(urls,[old.source]);
  assert.deepEqual(await readFile(join(site,path)),oldIcon);
  assert.deepEqual(await readFile(join(site,`official/kiki-writing/icon-${manifest.version}.svg`)),await readFile(join(root,'icon.svg')));
  assert.equal((await retainHistoricalIcons(first.index,site,async()=>archive)).length,1);
  assert.equal((await retainHistoricalIcons({...first.index,plugins:[]},join(dir,'retired'),async()=>archive)).length,1);
  await assert.rejects(retainHistoricalIcons({plugins:[{...old,sha256:'0'.repeat(64)}]},join(dir,'bad-digest'),async()=>archive),/Historical ZIP checksum mismatch/);
  await assert.rejects(readArchiveIcon(archive,'kiki-writing',manifest.version),/identity mismatch/);
  await assert.rejects(retainHistoricalIcons({plugins:[{...old,icon:'https://example.test/icon.svg'}]},join(dir,'bad-path'),async()=>archive),/Invalid historical icon contract/);
  await writeFile(join(site,path),'different immutable bytes');
  await assert.rejects(retainHistoricalIcons(first.index,site,async()=>archive),/Refusing to overwrite immutable icon/);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('ships settings documents in immutable plugin ZIPs without packaging proofs', async () => {
  const dir = await mkdtemp(resolve('.tmp/settings-pack-test-'));
  try {
    const pluginsRoot = join(dir, 'plugins');
    const root = join(pluginsRoot, 'official/example-settings');
    await mkdir(join(root, 'test'), { recursive: true });
    const html = '<!doctype html><title>Example settings</title>\n';
    const manifest = {
      name: 'example-settings', version: '0.1.0', license: 'MIT',
      'x-kiki': { panels: [{ schemaVersion: 1, id: 'settings', slot: 'settings', path: './settings.html' }] },
    };
    await writeFile(join(root, 'kimi.plugin.json'), JSON.stringify(manifest));
    await writeFile(join(root, 'LICENSE'), 'MIT\n');
    await writeFile(join(root, 'settings.html'), html);
    await writeFile(join(root, 'test/proof.mjs'), 'throw new Error("not a package asset");\n');
    await writeFile(join(pluginsRoot, 'marketplace.json'), JSON.stringify({ version: '1', plugins: [{
      id: manifest.name, tier: 'official', version: manifest.version, author: 'Example', license: 'MIT',
      source: './official/example-settings', displayName: 'Example settings',
    }] }));
    const files = await packageFiles(root);
    assert.ok(files.includes('settings.html'));
    assert.ok(!files.some(file => file.startsWith('test/')));
    const outDir = join(dir, 'first');
    const first = await pack({ pluginsRoot, outDir, tag: 'settings-fixture' });
    const bytes = await readFile(join(outDir, 'assets', first.newPackages[0].filename));
    const entries = await new Promise((resolveEntries, reject) => {
      yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
        if (error) { reject(error); return; }
        const found = new Map();
        zip.on('error', reject);
        zip.on('end', () => resolveEntries(found));
        zip.on('entry', entry => {
          zip.openReadStream(entry, (error, stream) => {
            if (error) { reject(error); zip.close(); return; }
            const chunks = [];
            stream.on('error', reject);
            stream.on('data', chunk => chunks.push(chunk));
            stream.on('end', () => { found.set(entry.fileName, Buffer.concat(chunks)); zip.readEntry(); });
          });
        });
        zip.readEntry();
      });
    });
    assert.deepEqual(entries.get('example-settings/settings.html'), Buffer.from(html));
    assert.ok(![...entries.keys()].some(name => name.includes('/test/')));
    await writeFile(join(root, 'settings.html'), html + '<p>Changed setting</p>\n');
    await assert.rejects(pack({ pluginsRoot, outDir: join(dir, 'second'), tag: 'settings-fixture-2', previous: first.index }), /Immutable example-settings@0.1.0 changed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('packs a non-catalog OAuth plugin as a standalone install ZIP', async () => {
  const dir = await mkdtemp(resolve('.tmp/local-pack-test-'));
  try {
    const id = 'example-oauth';
    const pluginsRoot = join(dir, 'plugins');
    const root = join(pluginsRoot, id);
    const outDir = join(dir, 'local');
    await mkdir(join(root, 'test'), { recursive: true });
    const source = { schemaVersion: 1, id, label: 'Example OAuth', engineIds: ['agy-cli'] };
    await writeFile(join(root, 'kimi.plugin.json'), JSON.stringify({ name: id, version: '0.1.0', license: 'MIT', 'x-kiki': {
      engines: { kiki: '>=0.4.2' }, entry: './entry.mjs', harnessAccountSources: [source],
    } }));
    await writeFile(join(root, 'entry.mjs'), `export function register(api) { api.registerHarnessAccountSource(${JSON.stringify(source)}, { list() {}, prepare() {}, release() {} }); }\n`);
    await writeFile(join(root, 'LICENSE'), 'MIT\n');
    await writeFile(join(root, 'test/private.mjs'), 'throw new Error("not a package asset");\n');
    const options = { id, pluginsRoot, outDir };
    const file = await packLocalPlugin(options);
    assert.equal(file, join(outDir, `${id}-0.1.0.zip`));
    const names = await new Promise((resolveEntries, reject) => {
      yauzl.open(file, { lazyEntries: true }, (error, zip) => {
        if (error) { reject(error); return; }
        const found = [];
        zip.on('error', reject);
        zip.on('end', () => resolveEntries(found));
        zip.on('entry', entry => { found.push(entry.fileName); zip.readEntry(); });
        zip.readEntry();
      });
    });
    assert.deepEqual(names, [`${id}/LICENSE`, `${id}/entry.mjs`, `${id}/kimi.plugin.json`]);
    assert.deepEqual(await readdir(outDir), [`${id}-0.1.0.zip`]);
    await assert.rejects(packLocalPlugin(options), /Output already exists/);
    await assert.rejects(packLocalPlugin({ ...options, outDir: root }), /outside the plugin source/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('packs magpie-harness-quota and model-dispatch-advisor cleanly without leaking tests or scripts', async () => {
  const outDir = await mkdtemp(resolve('.tmp/local-dispatch-pack-'));
  try {
    for (const [id, version] of [['magpie-harness-quota', '0.1.6'], ['model-dispatch-advisor', '0.1.2']]) {
      const zipFile = await packLocalPlugin({ id, outDir });
      assert.equal(zipFile, join(outDir, `${id}-${version}.zip`));
      const names = await new Promise((resolveEntries, reject) => {
        yauzl.open(zipFile, { lazyEntries: true }, (error, zip) => {
          if (error) { reject(error); return; }
          const found = [];
          zip.on('error', reject);
          zip.on('end', () => resolveEntries(found));
          zip.on('entry', entry => { found.push(entry.fileName); zip.readEntry(); });
          zip.readEntry();
        });
      });
      assert.ok(names.includes(`${id}/kimi.plugin.json`));
      assert.ok(names.includes(`${id}/entry.mjs`));
      assert.ok(names.includes(`${id}/LICENSE`));
      assert.ok(names.includes(`${id}/README.md`));
      assert.ok(names.some(name => name.startsWith(`${id}/lib/`)));
      assert.ok(!names.some(name => name.includes('/test/') || name.includes('/scripts/')));
    }
  } finally { await rm(outDir, { recursive: true, force: true }); }
});
