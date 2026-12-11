import fs from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { satisfies } from 'semver';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const args=process.argv.slice(2);
const options=new Map();
for(let i=0;i<args.length;i++) {
 const name=args[i];
 if(!['--out','--node','--node-license','--replace'].includes(name)||options.has(name))
  throw Error('Invalid pack:skill option: '+name);
 const value=name==='--replace'?true:args[++i];
 if(value!==true && (!value?.trim() || value.startsWith('-')))
  throw Error('Invalid pack:skill value for '+name);
 options.set(name,value);
}
const option=(name,fallback)=>options.get(name)??fallback;
const output=path.resolve(option('--out',path.join(root,'output/skill')));
const node=realpathSync(option('--node',process.execPath));
const run=(exe,argv,options={})=>execFileSync(exe,argv,{cwd:root,windowsHide:true,timeout:120000,encoding:'utf8',...options});
if(process.platform!=='win32'||process.arch!=='x64') throw Error('Windows x64 packer requires a real Windows x64 build host');
const runtime=JSON.parse(run(node,['-p','JSON.stringify({version:process.versions.node,platform:process.platform,arch:process.arch})']));
if(runtime.platform!=='win32'||runtime.arch!=='x64'||!satisfies(runtime.version,'>=22.5.0')) throw Error('Expected Windows x64 Node >=22.5.0');
if(!existsSync(path.join(root,'dist/cli.js'))) throw Error('Run npm run build before pack:skill');
const packageJson=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
const archiveName=`starcode-${packageJson.version}-windows-x64-skill`;
await fs.mkdir(output,{recursive:true});
// Never recursively delete a caller-supplied output path. Each build owns a new directory.
const stage=await fs.mkdtemp(path.join(output,'stage-'));
const payload=path.join(stage,'payload');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function copyPlain(source,target) {
 const info=await fs.lstat(source);
 if(info.isSymbolicLink()) throw Error(`Source link is not a distributable file: ${source}`);
 if(info.isDirectory()) { await fs.mkdir(target,{recursive:true}); for(const entry of await fs.readdir(source)) if(entry!=='node_modules') await copyPlain(path.join(source,entry),path.join(target,entry)); }
 else if(info.isFile()) { await fs.mkdir(path.dirname(target),{recursive:true}); await fs.copyFile(source,target); }
 else throw Error(`Non-regular payload: ${source}`);
}
try {
 await copyPlain(path.join(root,'skills/starcode'),payload);
 await copyPlain(path.join(root,'dist'),path.join(payload,'dist'));
 await copyPlain(node,path.join(payload,'runtime/node.exe'));
 await copyPlain(path.join(root,'LICENSE'),path.join(payload,'LICENSE'));
 await fs.writeFile(path.join(payload,'package.json'),JSON.stringify({...packageJson,scripts:undefined,devDependencies:undefined},null,2));
 const copied=new Set();
 async function dependencies(metadata,from) {
  for(const name of Object.keys({...metadata.dependencies,...metadata.optionalDependencies})) {
   let dir=from,source;
   while(true) { const candidate=path.join(dir,'node_modules',name); if(existsSync(path.join(candidate,'package.json'))) {source=candidate;break;} const parent=path.dirname(dir); if(parent===dir)break;dir=parent; }
   if(!source) {if(metadata.optionalDependencies?.[name])continue;throw Error(`Missing production dependency ${name}`);}
   if(copied.has(source))continue;
   const dependency=JSON.parse(await fs.readFile(path.join(source,'package.json'),'utf8'));
   if(dependency.os && !dependency.os.includes('win32') && !dependency.os.includes('any'))continue;
   if(dependency.cpu && !dependency.cpu.includes('x64') && !dependency.cpu.includes('any'))continue;
   const relative=path.relative(root,source); if(relative.startsWith('..')||path.isAbsolute(relative))throw Error('Dependency outside build root');
   copied.add(source);await copyPlain(source,path.join(payload,relative));await dependencies(dependency,source);
  }
 }
 await dependencies(packageJson,root);
 const cachedLicense=path.join(root,'assets/node-licenses',`v${runtime.version}`,'LICENSE.txt');
 const licenseOverride=option('--node-license',null);
 if(licenseOverride) await copyPlain(path.resolve(licenseOverride),path.join(payload,'runtime/LICENSE.txt'));
 else if(existsSync(cachedLicense)) {
   const provenance=JSON.parse(await fs.readFile(path.join(path.dirname(cachedLicense),'provenance.json'),'utf8'));
   const bytes=await fs.readFile(cachedLicense);
   if(provenance.version!==runtime.version||provenance.sha256!==hash(bytes))throw Error('Cached Node license integrity mismatch');
   await fs.writeFile(path.join(payload,'runtime/LICENSE.txt'),bytes);
 } else {
   const licenseResponse=await fetch(`https://raw.githubusercontent.com/nodejs/node/v${runtime.version}/LICENSE`,{signal:AbortSignal.timeout(30000)});
   if(!licenseResponse.ok)throw Error(`Node license unavailable: ${licenseResponse.status}; provide --node-license for this runtime version`);
   await fs.writeFile(path.join(payload,'runtime/LICENSE.txt'),await licenseResponse.text());
 }
 const csc=path.join(process.env.SystemRoot??'C:/Windows','Microsoft.NET/Framework64/v4.0.30319/csc.exe');
 await fs.mkdir(path.join(payload,'bin'),{recursive:true});
 run(csc,['/nologo','/target:winexe','/optimize+',`/out:${path.join(payload,'bin/starcode.exe')}`,path.join(root,'scripts/starcode-launcher.cs')]);
 await fs.writeFile(path.join(payload,'bin/starcode.cmd'),'@echo off\r\n"%~dp0..\\runtime\\node.exe" "%~dp0..\\dist\\cli.js" %*\r\nexit /b %errorlevel%\r\n');
 await fs.writeFile(path.join(payload,'skill-bundle.json'),JSON.stringify({schemaVersion:1,platform:'windows-x64',runtimes:[{id:'node',version:runtime.version,path:'runtime/node.exe'}],entrypoints:{starcode:{executable:'runtime/node.exe',script:'dist/cli.js'}}},null,2));
 const manifest={schemaVersion:1,productId:'starcode',productVersion:packageJson.version,packageId:'skill',packageVersion:packageJson.version,buildCommit:run('git',['rev-parse','HEAD']).trim(),builtAt:new Date().toISOString(),licensePath:'LICENSE',files:[]};
 manifest.buildDirty=!!run('git',['status','--porcelain']).trim();
 async function inventory(dir) { const files=[];for(const name of (await fs.readdir(dir)).sort()) {const file=path.join(dir,name),info=await fs.lstat(file);if(info.isSymbolicLink())throw Error('Payload contains link');if(info.isDirectory())files.push(...await inventory(file));else {const bytes=await fs.readFile(file);files.push({path:path.relative(payload,file).split(path.sep).join('/'),size:bytes.length,sha256:hash(bytes)});}}return files; }
 manifest.files=await inventory(payload);
 manifest.sourceDigest=hash(Buffer.from(JSON.stringify(manifest.files)));
 await fs.writeFile(path.join(payload,'package-manifest.json'),JSON.stringify(manifest,null,2));
 // Archive manifest covers the embedded manifest too; the inner integrity list
 // excludes only itself to avoid a self-hash cycle after skills installation.
 const archiveManifest={...manifest,files:await inventory(payload)};
 archiveManifest.sourceDigest=hash(Buffer.from(JSON.stringify(archiveManifest.files)));
 await fs.writeFile(path.join(stage,'package-manifest.json'),JSON.stringify(archiveManifest,null,2));
 const archive=path.join(output,`${archiveName}.zip`);
 const ps=path.join(process.env.SystemRoot??'C:/Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
 const candidate=path.join(stage,'..',path.basename(stage)+'.zip');
 const entries=Number(run(ps,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(root,'scripts/write-skill-archive.ps1'),stage,candidate,path.join(root,'dist')]).trim());
 const destination=path.join(output,archiveName);
 const previous=await fs.mkdtemp(path.join(output,'previous-'));
 const moved=[],installed=[];
 const targets=[archive,destination,path.join(output,'build-summary.json')];
 try {
  for (const target of targets) {
   if(!existsSync(target)) continue;
   if(!options.has('--replace')) throw Error('Output exists; use --replace to rebuild this release');
   await fs.rename(target,path.join(previous,path.basename(target))); moved.push(target);
  }
  await fs.rename(candidate,archive);installed.push(archive);
  await fs.rename(stage,destination);installed.push(destination);
 const summary={archive,entries,archiveSourceDigest:archiveManifest.sourceDigest,distDigest:hash(Buffer.from(JSON.stringify(manifest.files.filter(f=>f.path.startsWith("dist/"))))),skillRoot:path.join(destination,'payload'),files:archiveManifest.files.length,bytes:(await fs.stat(archive)).size,sha256:hash(await fs.readFile(archive)),manifestSha256:hash(Buffer.from(JSON.stringify(archiveManifest,null,2))),node:runtime.version,buildCommit:manifest.buildCommit,buildDirty:manifest.buildDirty,sourceDigest:manifest.sourceDigest};
 await fs.writeFile(path.join(previous,'next-summary.json'),JSON.stringify(summary,null,2));await fs.rename(path.join(previous,'next-summary.json'),path.join(output,'build-summary.json'));console.log(JSON.stringify(summary,null,2));
 } catch(error) {
  for(const target of installed.reverse()) await fs.rename(target,target===archive?candidate:stage);
  for(const target of moved.reverse()) await fs.rename(path.join(previous,path.basename(target)),target);
  await fs.rmdir(previous); throw error;
 }
 await fs.rm(previous,{recursive:true});
} catch(error) {
 const resolved=path.resolve(stage);if(path.dirname(resolved)!==output||!path.basename(resolved).startsWith('stage-'))throw Error('Unsafe stage cleanup');
 await fs.rm(stage+'.zip',{force:true});
 await fs.rm(resolved,{recursive:true,force:true});throw error;
}
