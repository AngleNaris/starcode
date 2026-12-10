import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const root=process.cwd(), summary=JSON.parse(await fs.readFile(process.argv[2]||'output/skill/build-summary.json','utf8'));
const temp=await fs.mkdtemp(path.join(os.tmpdir(),'starcode portable 空格-'));
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!['path','node_path','node_options','starcode_skill_dev_root'].includes(k.toLowerCase())));
env.PATH='';
let assertions=0;const check=(ok,message)=>{assert.ok(ok,message);assertions++;};
try {
 const archiveBytes=await fs.readFile(summary.archive);check(createHash('sha256').update(archiveBytes).digest('hex')===summary.sha256,'Archive matches external build summary');
 const ps=path.join(process.env.SystemRoot||'C:/Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
 execFileSync(ps,['-NoProfile','-NonInteractive','-Command','Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:STARCODE_TEST_ARCHIVE,$env:STARCODE_TEST_TARGET)'],{windowsHide:true,timeout:30000,env:{...env,STARCODE_TEST_ARCHIVE:summary.archive,STARCODE_TEST_TARGET:temp}});
 const payload=path.join(temp,'payload'),node=path.join(payload,'runtime/node.exe'),cli=path.join(payload,'dist/cli.js');
 const run=(exe,args,cwd=payload)=>execFileSync(exe,args,{cwd,env,encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:4*1024*1024});
 const manifest=JSON.parse(await fs.readFile(path.join(temp,'package-manifest.json'),'utf8'));
 check(createHash('sha256').update(await fs.readFile(path.join(temp,'package-manifest.json'))).digest('hex')===summary.manifestSha256,'Root manifest matches external digest');
 const actual=[];async function visit(dir){for(const e of await fs.readdir(dir,{withFileTypes:true})){const file=path.join(dir,e.name);check(!e.isSymbolicLink(),'No payload symlinks');if(e.isDirectory())await visit(file);else actual.push(path.relative(payload,file).split(path.sep).join('/'));}}
 await visit(payload);check(JSON.stringify(actual.sort())===JSON.stringify(manifest.files.map(f=>f.path).sort()),'Manifest is a complete inventory');
 for(const f of manifest.files){const bytes=await fs.readFile(path.join(payload,f.path));check(bytes.length===f.size&&createHash('sha256').update(bytes).digest('hex')===f.sha256,`Integrity ${f.path}`);}
 const version=JSON.parse(run(node,[cli,'--version','--json']));check(version.name==='starcode','Version probe');
 const result=JSON.parse(run(node,[cli,'--self-test','--json']));check(result.status==='passed'&&result.portable&&result.assertions>0,'Offline bundled runtime');
 const launcher=path.join(payload,'bin/starcode.exe'),pe=await fs.readFile(launcher);check(pe.readUInt16LE(pe.readUInt32LE(0x3c)+92)===2,'GUI subsystem, no launcher console');
 check(JSON.parse(run(launcher,['--self-test','--json'])).status==='passed','GUI launcher forwards output and uses bundled runtime');
 const project=path.join(temp,'项目 with spaces');await fs.mkdir(path.join(project,'notes'),{recursive:true});await fs.writeFile(path.join(project,'package.json'),'{}');await fs.writeFile(path.join(project,'notes/design.md'),'# Preserve original documentation\n');
 const preview=JSON.parse(run(node,[cli,'init','--dry-run','--json'],project));check(preview.authority==='v3'&&preview.documentAccess.documents.some(d=>d.path==='notes/design.md'),'Dry-run maps documents outside docs');
 check(!(await fs.readdir(project)).includes('.starcode'),'Dry-run writes nothing');
 run(launcher,['init','--platform','codex','--yes'],project);
 check(JSON.parse(await fs.readFile(path.join(project,'.starcode/schema.json'),'utf8')).activationState==='v3_active','Core init offline');
 check((await fs.readFile(path.join(project,'notes/design.md'),'utf8'))==='# Preserve original documentation\n','Original unchanged');
 const status=JSON.parse(run(node,[cli,'status','--brief','--json'],project));check(!!status,'Core status offline');
 if(process.argv.includes('--host-kfl')){
   const manifestPath=path.join(project,'audit.json');
   await fs.writeFile(path.join(project,'example.html'),'<!doctype html><html><head><meta charset="utf-8"><title>Example</title></head><body><p>Ready</p></body></html>');
   const state={name:'loaded',kind:'initial',route:'./example.html',viewports:[{width:800,height:600},{width:900,height:700}],themes:['light','dark'],assertions:[{type:'text',selector:'p',equals:'Ready',timeoutMs:200}],screenshot:'screen-{viewport}-{theme}.png'};
   const probeArgs=[cli,'probe-kfl','--manifest','audit.json','--geometry','rounded','--adopt-rules','SCR-1','--json'];
   const manifest={components:[{name:'reader',states:[state]}]};
   await fs.writeFile(manifestPath,JSON.stringify(manifest));
   let receipt;
   try { receipt=JSON.parse(run(node,probeArgs,project)); }
   catch(error) {
     const runs=path.join(project,'.starcode/local/probes');
     for(const id of await fs.readdir(runs)){
       console.error(JSON.parse(await fs.readFile(path.join(runs,id,'result.json'),'utf8')).stderr);
       const diagnostic=JSON.parse((await fs.readFile(path.join(runs,id,'audit.json'),'utf8'))||'{}');
       console.error(JSON.stringify(diagnostic.states?.map(s=>({state:s.state,diagnostic:s.diagnostic,violations:s.violations,assertions:s.assertions}))));
     }
     throw error;
   }
   const report=JSON.parse(await fs.readFile(path.join(project,receipt.report.path),'utf8'));
   check(receipt.skillSource==='host'&&report.schemaVersion===2&&report.states.length===4&&report.exitCode===0,'Real host report v2 across four viewport/theme combinations');
   state.assertions[0].equals='Missing';
   await fs.writeFile(manifestPath,JSON.stringify(manifest));
   let exitCode;try{run(node,probeArgs,project);}catch(error){exitCode=error.status;}
   check(exitCode===1,'Real host rejects failed assertion');
   const probes=path.join(project,'.starcode/local/probes');
   const failed=(await fs.readdir(probes)).find(id=>id!==path.basename(receipt.runDirectory));
   const failedReport=JSON.parse(await fs.readFile(path.join(probes,failed,'audit.json'),'utf8'));
   check(failedReport.exitCode===1 && failedReport.states.some(state=>state.assertions.some(assertion=>assertion.pass===false)),'Failure comes from the observed page assertion');
 }
 const target=path.join(payload,'dist/cli.js'),original=await fs.readFile(target);await fs.writeFile(target,Buffer.concat([original,Buffer.from('\n// integrity mutation\n')]));
 let rejected=false;try{run(node,[cli,'--self-test','--json']);}catch(error){rejected=JSON.parse(error.stdout).status==='failed';}check(rejected,'Tampered package fails self-test');await fs.writeFile(target,original);
 const report={status:'passed',assertions,path:'',archive:summary.archive,version:version.version,pathEnvironment:'empty',guiSubsystem:2};
 await fs.mkdir(path.join(root,'.codex/upgrade'),{recursive:true});await fs.writeFile(path.join(root,'.codex/upgrade/portable-verification.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
} finally {
 const resolved=path.resolve(temp);if(path.dirname(resolved)!==path.resolve(os.tmpdir())||!path.basename(resolved).startsWith('starcode portable '))throw Error('Unsafe portable test cleanup');
 await fs.rm(resolved,{recursive:true,force:true});
}
