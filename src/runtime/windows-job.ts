import { type ChildProcess, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

// CREATE_SUSPENDED closes the spawn/assignment race. The non-inheritable job
// handle has KILL_ON_JOB_CLOSE, including if the helper itself is terminated.
const script = String.raw`
param([string]$Directory)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
public static class StarcodeJob {
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct STARTUPINFO {
  public int cb; public string reserved, desktop, title; public int x,y,xSize,ySize,xChars,yChars,fill,flags; public short show,reserved2; public IntPtr reservedPtr,input,output,error;
 }
 [StructLayout(LayoutKind.Sequential)] struct PROCESSINFO { public IntPtr process,thread; public uint pid,tid; }
 [StructLayout(LayoutKind.Sequential)] struct ACCOUNTING { public long user,kernel,periodUser,periodKernel; public uint faults,total,active,terminated; }
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attrs,string name);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,IntPtr info,uint size);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,out ACCOUNTING info,uint size,IntPtr returned);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref STARTUPINFO si,out PROCESSINFO pi);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
 [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
 [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle,uint ms);
 [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
 [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job,uint code);
 [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process,uint code);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
 static void Check(bool ok) { if(!ok) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
 public static int Run(string command,string cwd,string directory,int parentPid,int timeoutMs) {
  var parent=System.Diagnostics.Process.GetProcessById(parentPid);
  DateTime expires=DateTime.UtcNow.AddMilliseconds(timeoutMs);
  IntPtr job=CreateJobObject(IntPtr.Zero,null); Check(job!=IntPtr.Zero);
  PROCESSINFO pi=new PROCESSINFO(); bool assigned=false;
  try {
   IntPtr limits=Marshal.AllocHGlobal(144);
   try { for(int i=0;i<144;i++) Marshal.WriteByte(limits,i,0); Marshal.WriteInt32(limits,16,0x2000); Check(SetInformationJobObject(job,9,limits,144)); }
   finally { Marshal.FreeHGlobal(limits); }
   if(File.Exists(Path.Combine(directory,"cancel"))) return 125;
   STARTUPINFO si=new STARTUPINFO(); si.cb=Marshal.SizeOf(si); si.flags=0x100; si.input=GetStdHandle(-10); si.output=GetStdHandle(-11); si.error=GetStdHandle(-12);
   Check(CreateProcess(null,new StringBuilder(command),IntPtr.Zero,IntPtr.Zero,true,0x08000004,IntPtr.Zero,cwd,ref si,out pi));
   Check(AssignProcessToJobObject(job,pi.process)); assigned=true;
   File.WriteAllText(Path.Combine(directory,"job-started.json"),"{\"pid\":"+pi.pid+"}");
   if(ResumeThread(pi.thread)==0xffffffff) throw new Exception("resume failed");
   while(WaitForSingleObject(pi.process,25)==258) { if(File.Exists(Path.Combine(directory,"cancel")) || parent.HasExited || DateTime.UtcNow>=expires) break; }
   uint code; GetExitCodeProcess(pi.process,out code);
   Check(TerminateJobObject(job,125));
   DateTime deadline=DateTime.UtcNow.AddSeconds(3); ACCOUNTING accounting;
   do { Check(QueryInformationJobObject(job,1,out accounting,(uint)Marshal.SizeOf(typeof(ACCOUNTING)),IntPtr.Zero)); if(accounting.active==0) break; Thread.Sleep(10); } while(DateTime.UtcNow<deadline);
   if(accounting.active!=0) throw new Exception("job cleanup unconfirmed");
   return unchecked((int)code);
  } finally {
   if(pi.process!=IntPtr.Zero && !assigned) { TerminateProcess(pi.process,125); WaitForSingleObject(pi.process,3000); }
   CloseHandle(job); if(pi.thread!=IntPtr.Zero) CloseHandle(pi.thread); if(pi.process!=IntPtr.Zero) CloseHandle(pi.process);
  }
 }
}
'@
try {
 $request = Get-Content -LiteralPath (Join-Path $Directory 'job-request.json') -Encoding UTF8 -Raw | ConvertFrom-Json
 $code = [StarcodeJob]::Run($request.command, $request.cwd, $Directory, $request.parentPid, $request.timeoutMs)
 @{exitCode=$code;cleanupConfirmed=$true} | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $Directory 'job-result.json') -Encoding UTF8
} catch {
 [Console]::Error.WriteLine($_.Exception.Message)
 @{exitCode=1;cleanupConfirmed=(!(Test-Path -LiteralPath (Join-Path $Directory 'job-started.json')));error=$_.Exception.Message} | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $Directory 'job-result.json') -Encoding UTF8
 exit 1
}
`;

export function quoteWindowsArgument(arg: string): string {
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`;
}

export async function spawnWindowsJob(
  directory: string,
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ChildProcess> {
  const helper = path.join(directory, 'job.ps1');
  await writeFile(helper, script, 'utf8');
  await writeFile(
    path.join(directory, 'job-request.json'),
    JSON.stringify({
      command: argv.map(quoteWindowsArgument).join(' '),
      cwd,
      parentPid: process.pid,
      timeoutMs,
    }),
  );
  return spawn(
    path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32/WindowsPowerShell/v1.0/powershell.exe',
    ),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      helper,
      directory,
    ],
    { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

export async function windowsJobResult(directory: string): Promise<{
  cleanupConfirmed: boolean;
  exitCode: number;
  started: boolean;
}> {
  const result = JSON.parse(
    (await readFile(path.join(directory, 'job-result.json'), 'utf8')).replace(
      /^\uFEFF/,
      '',
    ),
  );
  const started = await readFile(path.join(directory, 'job-started.json')).then(
    () => true,
    () => false,
  );
  return { ...result, started };
}

export async function cancelWindowsJob(directory: string): Promise<boolean> {
  await writeFile(path.join(directory, 'cancel'), 'cancel');
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    try {
      return (await windowsJobResult(directory)).cleanupConfirmed === true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  return false;
}
