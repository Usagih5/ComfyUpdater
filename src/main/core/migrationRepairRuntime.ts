import { spawn } from 'node:child_process';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, writeFile, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeManagedJson } from './workspaces.js';
import { safePath } from './nodeSafety.js';
import type { RepairRuntime } from './migrationRepair.js';
import type { MigrationRuntime } from './environmentMigrate.js';
export interface RepairCommand { python:string; args:string[]; cwd:string; env:NodeJS.ProcessEnv }
export type RepairExecutor=(command:RepairCommand)=>Promise<string>;
export const executeRepairCommand:RepairExecutor=c=>new Promise((resolve,reject)=>{
 const child=spawn(c.python,c.args,{cwd:c.cwd,env:c.env,windowsHide:true,shell:false});let output='';const timer=setTimeout(()=>child.kill(),180000);child.stdout.on('data',b=>{output+=b;if(output.length>4*1024*1024)child.kill();});child.stderr.on('data',b=>{output+=b;if(output.length>4*1024*1024)child.kill();});child.on('error',e=>{clearTimeout(timer);reject(e);});child.on('close',code=>{clearTimeout(timer);code===0?resolve(output):reject(Error('Controlled Python failed: '+output.slice(-4000)));});
});
// Runs only with -I from an owned directory, never from downloaded files or node directories.
export const wheelLockScript=`import sys, pathlib, zipfile, email, hashlib, re
folder=pathlib.Path(sys.argv[1]); lock=pathlib.Path(sys.argv[2]); rows=[]; names=set()
for p in sorted(folder.iterdir()):
 if not p.is_file() or p.suffix != '.whl' or p.is_symlink(): raise RuntimeError('Non-wheel artifact')
 with zipfile.ZipFile(p) as z:
  seen=set(); total=0
  for info in z.infolist():
   n=info.filename; parts=n.rstrip('/').split('/'); key=n.casefold(); total+=info.file_size
   if not n or n.startswith('/') or '\\\\' in n or ':' in n or any(x in ('','..','.') for x in parts) or key in seen or ((info.external_attr>>16)&0o170000)==0o120000: raise RuntimeError('Unsafe wheel ZIP entry')
   if info.file_size>268435456 or total>1073741824: raise RuntimeError('Wheel expanded size exceeds limit')
   seen.add(key)
  entries=[n for n in z.namelist() if n.endswith('.dist-info/METADATA')]
  if len(entries)!=1: raise RuntimeError('Ambiguous metadata')
  info=z.getinfo(entries[0])
  if info.file_size>1048576: raise RuntimeError('Metadata exceeds limit')
  m=email.message_from_bytes(z.read(info)); name=m['Name']; version=m['Version']
  if not name or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*',name) or not version or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.!+_-]*',version): raise RuntimeError('Invalid wheel identity')
  for dep in m.get_all('Requires-Dist',[]):
   if '@' in dep or '://' in dep or re.search(r'(?i)(git|file|https?):',dep): raise RuntimeError('Direct URL dependency forbidden')
  key=re.sub(r'[-_.]+','-',name).lower()
  if key in names: raise RuntimeError('Duplicate wheel')
  names.add(key)
  if key in ('torch','torchvision','torchaudio','numpy','triton','pip','setuptools','wheel') or any(x in key for x in ('cuda','cudnn','nvidia','tensorrt','directml')): raise RuntimeError('Protected base component: '+key)
  rows.append(name+'=='+version+' --hash=sha256:'+hashlib.sha256(p.read_bytes()).hexdigest())
if not rows: raise RuntimeError('Empty wheel closure')
lock.write_text('\\n'.join(rows)+'\\n',encoding='utf-8')
`;
export function createControlledRepairRuntime(runtime?:MigrationRuntime,executor:RepairExecutor=executeRepairCommand,controlledVerification=false):RepairRuntime{return {async run(root,requirements,options,cancelled,result,guard=async()=>{}){
 await guard();
 const reportDirectory=join(root,'_comfyup_repair_reports');await safePath(reportDirectory);await guard();await mkdir(reportDirectory,{recursive:true});const reportPath=join(reportDirectory,randomUUID()+'.json');const results:{step:string;status:string;detail:string}[]=[];const forward=result;result=(step,status,detail)=>{results.push({step,status,detail});forward(step,status,detail);};
 const parent=join(root,'_comfyup_repair_tasks');await safePath(parent);await guard();await mkdir(parent,{recursive:true});await guard();const task=await mkdtemp(join(parent,'task-'));const identity=await lstat(task);const taskGuard=async()=>{await guard();await safePath(task);const now=await lstat(task);if(!now.isDirectory()||now.dev!==identity.dev||now.ino!==identity.ino)throw Error('Task directory ownership changed');};await taskGuard();const wheels=join(task,'wheels');await mkdir(wheels);const home=join(task,'home');await taskGuard();await mkdir(home);const temp=join(task,'temp');await taskGuard();await mkdir(temp);const cache=join(task,'cache');await taskGuard();await mkdir(cache);
 const env:NodeJS.ProcessEnv={SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,COMSPEC:process.env.COMSPEC,PATH:join(root,'python_embeded'),HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TEMP:temp,TMP:temp,HF_HOME:cache,HUGGINGFACE_HUB_CACHE:cache,TORCH_HOME:cache,XDG_CACHE_HOME:cache,MPLCONFIGDIR:cache,PIP_CACHE_DIR:cache,PIP_CONFIG_FILE:process.platform==='win32'?'NUL':'/dev/null',PYTHONNOUSERSITE:'1'};
 const python=join(root,'python_embeded','python.exe');await safePath(python);let preserveTask=false;let cleanup={ok:false,detail:'Not cleaned'};const run=async(args:string[])=>{await taskGuard();return executor({python,args:['-I','-B',...args],cwd:task,env});};const check=()=>{if(cancelled())throw Error('Cooperative cancellation requested');};
 try{
  check();await run(['-c','import sys,pathlib; expected=pathlib.Path(sys.argv[1]).resolve(); actual=pathlib.Path(sys.prefix).resolve(); assert actual==expected, "Refusing non-target Python prefix"',join(root,'python_embeded')]);
  if(options.install&&requirements.length){check();await taskGuard();await writeFile(join(task,'requirements.txt'),requirements.join('\n'));await run(['-m','pip','--isolated','download','--only-binary=:all:','--no-cache-dir','--index-url','https://pypi.org/simple','--dest',wheels,'-r',join(task,'requirements.txt')]);result('download','ok','Downloaded complete wheel closure; no installed-package reuse');check();await taskGuard();await writeFile(join(task,'lock.py'),wheelLockScript);await run([join(task,'lock.py'),wheels,join(task,'locked.txt')]);check();await run(['-m','pip','--isolated','install','--no-cache-dir','--prefix',join(root,'python_embeded'),'--no-index','--find-links',wheels,'--only-binary=:all:','--require-hashes','--no-deps','--no-compile','-r',join(task,'locked.txt')]);result('install','ok','Installed offline hash-pinned wheel closure');}
  if(options.verify&&controlledVerification){check();await new Promise<void>((resolve,reject)=>{const server=createServer();server.once('error',reject);server.listen(options.port,'127.0.0.1',()=>server.close(()=>resolve()));});let logs='';let exited=false;let exitCode:number|null=null;
   await taskGuard();const stub=join(task,'verify.py');await writeFile(stub,'import sys,runpy,pathlib\nroot=pathlib.Path(sys.argv.pop(1)).resolve()\nsys.path.insert(0,str(root))\nsys.argv[0]=str(root / "main.py")\nrunpy.run_path(sys.argv[0],run_name="__main__")\n');await taskGuard();
   const child=spawn(python,['-I','-B',stub,join(root,'ComfyUI'),'--listen','127.0.0.1','--port',String(options.port),'--disable-auto-launch'],{cwd:task,env,windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']});
   child.stdout.on('data',b=>{logs=(logs+String(b)).slice(-262144);});child.stderr.on('data',b=>{logs=(logs+String(b)).slice(-262144);});child.on('error',e=>{logs+=e.message;exited=true;});child.on('exit',code=>{exited=true;exitCode=code;});
   try{let ready=false;for(let n=0;n<120;n++){check();if(exited)throw Error('Verification process exited '+exitCode);if(/IMPORT FAILED|Cannot import|ModuleNotFoundError|ImportError/i.test(logs))throw Error('importFail: '+logs.slice(-2000));
    ready=await new Promise<boolean>(resolve=>{const req=get(`http://127.0.0.1:${options.port}/queue`,res=>{res.resume();resolve(res.statusCode===200);});req.setTimeout(400,()=>{req.destroy();resolve(false);});req.on('error',()=>resolve(false));});if(ready)break;await new Promise(r=>setTimeout(r,500));}
    if(!ready)throw Error('Verification readiness timeout');result('verify','ok','Authorized target became ready; no observed import failure');
   }finally{if(!exited)child.kill('SIGTERM');for(let n=0;n<40&&!exited;n++)await new Promise(r=>setTimeout(r,100));if(!exited){preserveTask=true;result('stop','failed','stopFail: owned verification process exit not confirmed; task retained at '+task);}else result('stop','ok','Owned verification process exited');}
  }else if(options.verify){check();if(!runtime){result('verify','blocked','Target runtime adapter unavailable');}else{
   let launched=false;let ready=false;let importFail=false;
   try{const before=await runtime.state(root);if(before.running)throw Error('Target already running');check();const answer=await runtime.launch(root,{name:'Authorized repair verification',mode:'gpu',port:options.port!,extraArgs:[]});launched=answer.ok;if(!answer.ok)throw Error(answer.error||'Launch failed');
    for(let n=0;n<60;n++){check();const s=await runtime.state(root);importFail ||= (s.logs??[]).some(line=>/IMPORT FAILED|Cannot import|ModuleNotFoundError|ImportError/i.test(line));if(s.error)throw Error(s.error);if(s.ready){ready=true;break;}if(!s.running)break;await new Promise(r=>setTimeout(r,500));}
    if(!ready||importFail)throw Error(importFail?'Node import failure detected':'Target did not become ready');result('verify','ok','Target ready; no observed import failure');
   }finally{if(launched){const stopped=await runtime.stop(root);const final=await runtime.state(root);if(!stopped.ok||final.running){result('stop','failed','stopFail: target termination not confirmed');}else result('stop','ok','Target stopped');}}
  }}
 }catch(e:any){result(cancelled()?'cancel':'runtime',cancelled()?'cancelled':'failed',e.message);}
 finally{try{if(preserveTask)throw Error('Owned process may still run; temporary task retained: '+task);await taskGuard();await rm(task,{recursive:true,force:false});cleanup={ok:true,detail:'Removed only this task-owned temporary directory'};}catch(e:any){cleanup={ok:false,detail:e.message};result('cleanup','failed',e.message);}}
 await guard();await safePath(reportPath);await writeManagedJson(reportPath,{schema:1,targetRoot:root,scope:options,results,cleanup,notice:'Controlled trusted code execution; not an OS sandbox. No automatic switching.'});
 return {cleanup,reportPath};
}};}
