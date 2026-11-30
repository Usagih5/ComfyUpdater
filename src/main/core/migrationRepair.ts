import { readFile, readdir, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { safePath } from './nodeSafety.js';
import { pathKey } from './workspaces.js';
export interface RepairPreview { token:string; workspaceId:string; targetRoot:string; requirements:{node:string;text:string}[]; blocked:string[]; notice:string }
export interface RepairState { id:string; workspaceId:string; targetRoot:string; status:'running'|'done'|'failed'|'cancelled'|'blocked'; phase:string; results:{step:string;status:'ok'|'failed'|'blocked'|'cancelled';detail:string}[]; cleanup?:{ok:boolean;detail:string}; reportPath?:string; recoveryPath?:string }
export interface RepairOptions { install:boolean; verify:boolean; port?:number }
export interface RepairRuntime { run(root:string, requirements:string[], options:RepairOptions, cancelled:()=>boolean, result:(step:string,status:'ok'|'failed'|'blocked'|'cancelled',detail:string)=>void, guard?:()=>Promise<void>):Promise<{cleanup:{ok:boolean;detail:string};reportPath?:string;recoveryPath?:string}> }
export function parseRepairRequirements(text:string):string[] {
  if(text.length>262144)throw Error('requirements exceeds limit');
  return text.split(/\r?\n/).map(s=>s.replace(/\s+#.*$/,'').trim()).filter(s=>s&&!s.startsWith('#')).map(s=>{
    if(!/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9_,.-]+\])?(?:\s*(?:===|==|~=|!=|<=|>=|<|>)\s*[A-Za-z0-9][A-Za-z0-9.*+!_-]*(?:\s*,\s*(?:==|!=|<=|>=|<|>)\s*[A-Za-z0-9][A-Za-z0-9.*+!_-]*)*)?$/.test(s))throw Error('Only ordinary index requirements are allowed: '+s.slice(0,120));
    return s;
  });
}
export function createMigrationRepairService(d:{ record():Promise<any>; workspaces():Promise<{workspaces:{id:string;rootDir:string}[]}>; authorizePath(p:string):Promise<string>; exclusive<T>(f:()=>Promise<T>):Promise<T>; assertStopped():Promise<void>; confirm(title:string,detail:string):Promise<boolean>; runtime?:RepairRuntime; prepare?(record:any):Promise<string>; guard?(record:any):Promise<void> }) {
 let current:RepairState|null=null; let cancel=false; const previews=new Map<string,RepairPreview>();
 async function preview(workspaceId:string):Promise<RepairPreview>{
  const record=await d.record(); const workspace=(await d.workspaces()).workspaces.find(w=>w.id===workspaceId);
  if(!record||!workspace||record.workspaceId!==workspaceId||!['copied','deps','verified'].includes(record.stage)||pathKey(resolve(record.targetRoot))!==pathKey(resolve(workspace.rootDir)))throw Error('Migration record and registered workspace must match');
  const root=resolve(await d.authorizePath(workspace.rootDir)); await safePath(root);
  const requirements:RepairPreview['requirements']=[]; const blocked:string[]=[]; const nodes=join(root,'ComfyUI','custom_nodes');
  await safePath(nodes); let entries: import('node:fs').Dirent[]; try{entries=await readdir(nodes,{withFileTypes:true});}catch(e:any){if(e.code!=='ENOENT')throw e;entries=[];}
  if(entries.length>2000)throw Error('Too many nodes');
  for(const entry of entries){const p=join(nodes,entry.name);await safePath(p);if(!entry.isDirectory())continue;
   if(await lstat(join(p,'install.py')).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;}))blocked.push(entry.name+': install.py is forbidden (not executed)');
   const file=join(p,'requirements.txt');await safePath(file);try{const stat=await lstat(file);if(!stat.isFile()||stat.nlink!==1||stat.size>262144)throw Error('Unsafe requirements');const text=await readFile(file,'utf8');parseRepairRequirements(text);requirements.push({node:entry.name,text});}catch(e:any){if(e.code!=='ENOENT')blocked.push(entry.name+': '+e.message);}
  }
  const value={workspaceId,targetRoot:root,requirements,blocked,notice:'Trusted third-party Python code executes in the target environment, NOT an OS sandbox. No install.py, source builds, global installs or automatic environment switching. Verification authorizes target startup and imports only; cancellation is cooperative.'};
  const token=createHash('sha256').update(JSON.stringify(value)).digest('hex'); const p={...value,token};previews.set(token,p);return p;
 }
 async function execute(token:string,options:RepairOptions):Promise<RepairState>{return d.exclusive(async()=>{
  if(!options||typeof options.install!=='boolean'||typeof options.verify!=='boolean'||(!options.install&&!options.verify)|| (options.verify&&(!Number.isInteger(options.port)||options.port!<1024||options.port!>65535)))throw Error('Invalid repair scope/port');
  const old=previews.get(token);if(!old)throw Error('Unknown repair preview');const fresh=await preview(old.workspaceId);if(fresh.token!==token)throw Error('Repair preview changed');
  if(!await d.confirm('Confirm target repair / trusted code execution',JSON.stringify({preview:fresh,scope:options},null,2)))throw Error('Cancelled before authorization');
  await d.assertStopped();if((await preview(old.workspaceId)).token!==token)throw Error('Repair inputs changed during confirmation');cancel=false;current={id:randomUUID(),workspaceId:fresh.workspaceId,targetRoot:fresh.targetRoot,status:'running',phase:'authorized',results:[]};const state=current;
  const result=(step:string,status:'ok'|'failed'|'blocked'|'cancelled',detail:string)=>{state.phase=step;state.results.push({step,status,detail});};
  try{if(options.install&&fresh.blocked.length){for(const b of fresh.blocked)result('policy','blocked',b);}else if(!d.runtime)result('adapter','blocked','Controlled repair runtime unavailable');else { const executionRecord=await d.record(); if(d.prepare)state.recoveryPath=await d.prepare(executionRecord); if(cancel)result('cancel','cancelled','Cancelled before execution');else Object.assign(state,await d.runtime.run(fresh.targetRoot,fresh.requirements.flatMap(r=>parseRepairRequirements(r.text)),options,()=>cancel,result,()=>d.guard?.(executionRecord)??Promise.resolve())); }
   state.status=state.results.some(r=>r.status==='failed')?'failed':cancel?'cancelled':state.results.some(r=>r.status==='blocked')?'blocked':'done';
  }catch(e:any){result('repair','failed',e.message);state.status='failed';}return structuredClone(state);
 });}
 return {preview,execute,state:()=>current?structuredClone(current):null,cancel:(id:string)=>{if(!current||current.id!==id)throw Error('Unknown repair task');if(current.status==='running')cancel=true;return structuredClone(current);}};
}
