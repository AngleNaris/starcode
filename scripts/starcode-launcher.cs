// Windows GUI subsystem launcher. Arguments are quoted with the Windows CRT
// rule and passed directly to CreateProcessW, never to a shell.
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
class StarcodeLauncher {
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI { public int cb; public string reserved,desktop,title; public int x,y,xSize,ySize,xChars,yChars,fill,flags; public short show,reserved2; public IntPtr ptr,input,output,error; }
 [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process,thread; public uint pid,tid; }
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref SI si,out PI pi);
 [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int type);
 [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr p,uint timeout);
 [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr p,out uint code);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr p);
 static string Quote(string arg) {
  var s=new StringBuilder("\""); int slashes=0;
  foreach(char c in arg) { if(c=='\\') { slashes++; continue; } if(c=='"') s.Append('\\',slashes*2+1); else s.Append('\\',slashes); s.Append(c); slashes=0; }
  s.Append('\\',slashes*2); return s.Append('"').ToString();
 }
 static int Main(string[] args) {
  string root=Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,".."));
  string node=Path.Combine(root,"runtime","node.exe"), cli=Path.Combine(root,"dist","cli.js");
  var cmd=new StringBuilder(Quote(node)+" "+Quote(cli)); foreach(string arg in args) cmd.Append(" "+Quote(arg));
  var si=new SI(); si.cb=Marshal.SizeOf(si); si.flags=0x100; si.input=GetStdHandle(-10); si.output=GetStdHandle(-11); si.error=GetStdHandle(-12); PI pi;
  if(!CreateProcess(node,cmd,IntPtr.Zero,IntPtr.Zero,true,0x08000000,IntPtr.Zero,null,ref si,out pi)) return 126;
  try { WaitForSingleObject(pi.process,0xffffffff); uint code; GetExitCodeProcess(pi.process,out code); return unchecked((int)code); }
  finally { CloseHandle(pi.thread); CloseHandle(pi.process); }
 }
}
