import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { listLocalPlugins } from './local-plugin.mjs';
export function changedPackages(paths, packages) {
  const ids=packages.map(p=>p.id);
  const selected=new Set(); let metadataOnly=true;
  for(const p of paths){
    const owner=packages.find(pkg=>p.startsWith('plugins/'+pkg.source.slice(2)+'/'));
    if(p==='plugins/marketplace.json'||p.startsWith('catalog/')||p.endsWith('.md')&&!owner&&!p.startsWith('plugins/official/'))continue;
    metadataOnly=false;
    if(p.startsWith('plugins/official/media-runtime/')){for(const id of ids.filter(id=>id==='kiki-media'||id.startsWith('kiki-media-')))selected.add(id);continue;}
    if(/^plugins\/official\/kiki-media-[^/]+\//.test(p)&&ids.includes('kiki-media'))selected.add('kiki-media');
    if(owner){selected.add(owner.id);continue;}
    if(/^(scripts\/|shared\/|test\/|vendor\/|sdk\.lock|package|\.github\/)/.test(p))for(const id of ids)selected.add(id);
  }
  return {packages:[...selected].sort(),metadataOnly};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const catalog=JSON.parse(await readFile('plugins/marketplace.json','utf8'));
 const packages=await listLocalPlugins(catalog);
 const base=process.env.BASE_SHA;
 let paths;
 try {if(!base||/^0+$/.test(base))throw new Error('initial');paths=execFileSync('git',['diff','--name-only',base,'HEAD']).toString().trim().split('\n');}catch{paths=['package.json'];}
 const result=changedPackages(paths,packages);
 console.log(JSON.stringify({...result,matrix:result.packages.length?result.packages:['catalog']}));
}
