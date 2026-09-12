// Source-level isolated IPC/process regressions. Every external operation is mocked.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url), ts = require('typescript');
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'comfy-ipc-regression-'));
let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`PASS ${name}`); };
function load(file, mocks, globals = {}) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(path.join(project,file),'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  vm.runInNewContext(code,{exports,require(id){if(id in mocks)return mocks[id];throw Error(`Unmocked import ${id}`);},AbortController,Buffer,process:{env:{}},setTimeout:fn=>{fn();return 0;},...globals});
  return exports;
}
const deferred = () => {let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
function fixture() {
  const calls=[], handlers=new Map(); let pending=null;
  const initial={rootDir:owned,proxyHost:'',proxyPort:''};
  const settings={loadSettings:()=>initial,normalizeSettings:s=>({...initial,...s,rootDir:String(s.rootDir).trim()}),saveSettings:s=>calls.push(['save',s])};
  const git={currentRef:async()=>({tag:'old',commit:'a'.repeat(40)}),dirtyFiles:async()=>[],switchTo:async()=>{},stashCount:async()=>0,stashPush:async()=>false,checkoutRef:async()=>calls.push(['checkout']),popOwnedStash:async()=>0};
  const pip={detectTorch:async()=>'',freezeSnapshot:async()=>{},requirementsHash:async()=>null,installRequirements:async()=>{},installSnapshot:async()=>calls.push(['snapshot'])};
  const backup={BackupAbortError:class extends Error{},backupRoot:()=>owned,createGitOnlyBackup:()=> 'bk_test',createBackup:async()=>{backup.readManifests=()=>[{id:'bk_test',type:'full'}];return {id:'bk_test'};},restoreBackup:async()=>calls.push(['restore']),readManifests:()=>[{id:'bk_test',type:'git-only'}],deleteBackup:async()=>{}};
  backup.listCurrentBackups = () => backup.readManifests();
  backup.restoreBackup = async () => {
    calls.push(['restore']);
    const manifest = backup.readManifests().find(b => b.id === 'bk_test');
    if (!manifest) throw Error('missing manifest');
    await git.checkoutRef();
    return { code:'ok', python:manifest.type === 'git-only' ? 'skipped' : 'ok', plugins:'skipped', config:'skipped', success:true, message:'restored', errors:[] };
  };
  const system={getComfyUIServiceState:async()=>({running:false,ready:false,portOccupied:false}),isComfyUIRunning:async()=>({running:false,pids:[]}),closeComfyUIProcesses:async()=>({ok:true,killed:1})};
  const detector={detect:async s=>({rootDir:s.rootDir})};
  const mockFs={existsSync:()=>true,readFileSync:()=>'{"requirementsHash":null}',writeFileSync:()=>{}};
  const state = {readPendingUpdate:()=>pending,writePendingUpdate:(_,p)=>{pending=p;},clearPendingUpdate:()=>{calls.push(['clear']);pending=null;}};
  const recovery=load('src/main/core/recovery.ts',{path,fs:mockFs,'./backup.js':backup,'./pip.js':pip,'./git.js':git,'./updateState.js':state});
  // Resolve current mocks at call time, while executing the real orchestration.
  const realRecovery={recoverOperation:(s,p,l)=>recovery.recoverOperation(s,p,l,{restore:backup.restoreBackup,install:pip.installSnapshot,popStash:git.popOwnedStash,write:state.writePendingUpdate,clear:state.clearPendingUpdate})};
  const api=load('src/main/ipc/handlers.ts',{fs:mockFs,path,electron:{ipcMain:{handle:(n,f)=>handlers.set(n,f),on(){}},dialog:{},BrowserWindow:{}},'../core/recovery.js':realRecovery,'../core/git.js':git,'../core/pip.js':pip,'../core/backup.js':backup,'../core/detector.js':detector,'../core/launcher.js':{launch:async()=>({ok:false,error:'launch mock'})},'../core/settings.js':settings,'../core/finder.js':{},'../core/system.js':system,'../core/updateState.js':{readPendingUpdate:()=>pending,writePendingUpdate:(_,p)=>{pending=p;},clearPendingUpdate:()=>{calls.push(['clear']);pending=null;}}});
  api.registerHandlers();
  return {calls,settings,git,pip,backup,system,detector,mockFs,api,invoke:(n,...args)=>handlers.get(n)({},...args),get pending(){return pending;},set pending(p){pending=p;}};
}
try {
  await check('settings normalize before save and publish',async()=>{const f=fixture();assert.equal(await f.invoke('setSettings',{rootDir:' new '}),true);assert.equal((await f.invoke('getSettings')).rootDir,'new');assert.equal(f.calls[0][1].rootDir,'new');});
  await check('settings save failure preserves memory and cache',async()=>{const f=fixture();const first=await f.invoke('detect');f.settings.saveSettings=()=>{throw Error('disk');};await assert.rejects(f.invoke('setSettings',{rootDir:'new'}),/disk/);assert.equal((await f.invoke('getSettings')).rootDir,owned);assert.equal(await f.invoke('detect'),first);});
  await check('detect rejection clears inflight and retries',async()=>{const f=fixture();f.detector.detect=async()=>{throw Error('detect');};await assert.rejects(f.invoke('detect'),/detect/);f.detector.detect=async()=>({rootDir:'retry'});assert.equal((await f.invoke('detect')).rootDir,'retry');});
  for(const rejectOld of [false,true]) await check(`old detect ${rejectOld?'rejection':'success'} cannot replace new inflight`,async()=>{const f=fixture(),old=deferred(),next=deferred();let count=0;f.detector.detect=()=>++count===1?old.promise:next.promise;const a=f.invoke('detect');const handled=a.catch(()=>null);await f.invoke('setSettings',{rootDir:'new'});const b=f.invoke('detect');if(rejectOld)old.reject(Error('old'));else old.resolve({rootDir:'old'});await handled;const c=f.invoke('detect');assert.equal(count,2);next.resolve({rootDir:'new'});await b;assert.equal((await c).rootDir,'new');assert.equal((await f.invoke('detect')).rootDir,'new');});
  await check('delete awaits completion and propagates rejection',async()=>{const f=fixture(),d=deferred();f.backup.deleteBackup=()=>d.promise;let done=false;const p=f.invoke('deleteBackup','bk_test').then(()=>done=true);await Promise.resolve();assert.equal(done,false);d.resolve();await p;assert.equal(done,true);f.backup.deleteBackup=async()=>{throw Error('delete');};await assert.rejects(f.invoke('deleteBackup','bk_test'),/delete/);});
  for(const fullBackup of [false,true]) await check(`dependency rollback ${fullBackup?'full':'git-only'}`,async()=>{const f=fixture();f.pip.installRequirements=async()=>{throw Error('pip');};const r=await f.invoke('update',{target:'next',withDeps:true,fullBackup});assert.equal(r.success,false);assert.equal(f.calls.filter(c=>c[0]==='snapshot').length,fullBackup?0:1);assert.equal(f.api.isOperationInProgress(),false);});
  for(const failure of ['checkout','restore','snapshot','missingSnapshot']) await check(`failed rollback retains pending ${failure}`,async()=>{const f=fixture();f.pip.installRequirements=async()=>{throw Error('pip');};if(failure==='checkout')f.git.checkoutRef=async()=>{throw Error('git');};if(failure==='restore')f.backup.restoreBackup=async()=>{throw Error('restore');};if(failure==='snapshot')f.pip.installSnapshot=async()=>{throw Error('snapshot');};if(failure==='missingSnapshot')f.mockFs.existsSync=()=>false;assert.equal((await f.invoke('update',{target:'next',withDeps:true,fullBackup:false})).success,false);assert(f.pending);});
  await check('status uses one settings snapshot',async()=>{const f=fixture(),d=deferred();f.detector.detect=()=>d.promise;const p=f.invoke('getStatus');await f.invoke('setSettings',{rootDir:'new'});d.resolve({rootDir:owned});assert.equal((await p).rootDir,owned);});
  await check('update inventory before/after executes and observer failure preserves success',async()=>{const f=fixture();const observed=[];f.api.setUpdateInventoryRecorder(async()=>{observed.push('before');return {directory:owned,finish:async outcome=>{observed.push(outcome);throw Error('observer disk failure');}};});assert.equal((await f.invoke('update',{target:'next',withDeps:false,fullBackup:false})).success,true);assert.deepEqual(observed,['before','success']);assert.equal(f.pending,null);});
  await check('update success clears pending',async()=>{const f=fixture();assert.equal((await f.invoke('update',{target:'next',withDeps:true,fullBackup:false})).success,true);assert.equal(f.pending,null);});
  for(const failure of ['none','restore','snapshot','missingSnapshot','missingManifest','invalidCommit','checkout','unknownProcess']) await check(`pending recovery ${failure}`,async()=>{const f=fixture();f.pending={phase:'deps',beforeCommit:'a'.repeat(40),backupId:'bk_test'};if(failure==='restore')f.backup.restoreBackup=async()=>{throw Error('restore');};if(failure==='snapshot')f.pip.installSnapshot=async()=>{throw Error('snapshot');};if(failure==='missingSnapshot')f.mockFs.existsSync=()=>false;if(failure==='missingManifest')f.backup.readManifests=()=>[];if(failure==='invalidCommit')f.pending={...f.pending,status:'corrupt',error:'invalid commit'};if(failure==='checkout')f.git.checkoutRef=async()=>{throw Error('checkout');};if(failure==='unknownProcess')f.system.isComfyUIRunning=async()=>{throw Error('unknown');};const r=await f.invoke('recoverPendingUpdate');assert.equal(r.success,failure==='none');assert.equal(f.pending===null,failure==='none');if(failure==='none')assert(f.calls.some(c=>c[0]==='snapshot'));});
  for(const type of ['full',undefined]) await check(`full pending ${type} skips snapshot`,async()=>{const f=fixture();f.pending={phase:'deps',beforeCommit:'a'.repeat(40),backupId:'bk_test'};f.backup.readManifests=()=>[{id:'bk_test',type}];assert.equal((await f.invoke('recoverPendingUpdate')).success,true);assert(!f.calls.some(c=>c[0]==='snapshot'));});
  await check('backup-phase pending requires no process operations',async()=>{const f=fixture();f.pending={phase:'backup'};f.system.isComfyUIRunning=()=>{throw Error('must not run');};assert.equal((await f.invoke('recoverPendingUpdate')).code,'skipped');assert.equal(f.pending,null);});
  for(const operation of ['update','restoreBackup']) await check(`${operation} refuses unknown processes`,async()=>{const f=fixture();f.system.isComfyUIRunning=async()=>{throw Error('unknown');};assert.equal((await f.invoke(operation,{target:'next'})).success,false);assert(!f.calls.some(c=>c[0]==='checkout'||c[0]==='restore'));});
  await check('launch and stop IPC preserve failures',async()=>{const f=fixture();assert.equal((await f.invoke('launch','cpu')).ok,false);f.system.closeComfyUIProcesses=async()=>({ok:false,error:'unknown'});assert.equal((await f.invoke('stopComfyUI')).ok,false);f.system.closeComfyUIProcesses=async()=>({ok:true,killed:2});assert.equal((await f.invoke('stopComfyUI')).killed,2);});
  await check('launch refuses occupied port without reporting readiness',async()=>{const f=fixture();f.system.getComfyUIServiceState=async()=>({running:false,ready:false,portOccupied:true});const r=await f.invoke('launch','cpu');assert.equal(r.ok,false);assert.match(r.error,/8188/);});
  await check('missing launcher files rejected before spawn',async()=>{const launcher=load('src/main/core/launcher.ts',{fs:{existsSync:()=>false},path,child_process:{spawn:()=>{throw Error('must not spawn');}}});assert.equal((await launcher.launch({rootDir:owned},'cpu',()=>{})).ok,false);});
  for(const event of ['error','throw','nonzero','signal','success']) await check(`launcher ${event}`,async()=>{const child=new EventEmitter();child.unref=()=>{};let args;const launcher=load('src/main/core/launcher.ts',{fs:{existsSync:()=>true},path,child_process:{spawn:(...a)=>{args=a;if(event==='throw')throw Error('spawn');return child;}}});let done=false;const p=launcher.launch({rootDir:owned},'cpu',()=>{}).then(r=>{done=true;return r;});await Promise.resolve();if(event!=='throw')assert.equal(done,false);if(event==='error')child.emit('error',Error('async spawn'));if(event==='nonzero')child.emit('exit',1,null);if(event==='signal')child.emit('exit',null,'TERM');if(event==='success')child.emit('exit',0,null);assert.equal((await p).ok,event==='success');assert.equal(args[2].cwd,owned);});
  function processMock(outputs) {let kills=0;const exec=(cmd,opts,cb)=>{if(cmd.startsWith('taskkill')){kills++;cb(null,'','');return {};}const result=outputs.shift();if(result instanceof Error)cb(result,'','');else cb(null,result??'','');return {};};exec[require('node:util').promisify.custom]=async(cmd,opts)=>new Promise((resolve,reject)=>exec(cmd,opts,(err,stdout,stderr)=>err?reject(err):resolve({stdout,stderr})));return {api:load('src/main/core/system.ts',{os,path,child_process:{exec},util:require('node:util'),systeminformation:{}}),kills:()=>kills};}
  for(const output of [Error('denied'),'123|','nonsense','0|C:\\python.exe']) await check(`enumeration rejects ${String(output)}`,async()=>{const f=processMock([output]);await assert.rejects(f.api.isComfyUIRunning(owned),/无法确认/);assert.equal(f.kills(),0);});
  await check('empty enumeration confirms stopped',async()=>{const f=processMock(['']);assert.equal((await f.api.closeComfyUIProcesses(owned)).ok,true);assert.equal(f.kills(),0);});
  const running=`123|${path.join(owned,'python_embeded','python.exe')}`;
  await check('stop verifies exit',async()=>{const f=processMock([running,'']);const r=await f.api.closeComfyUIProcesses(owned);assert.equal(r.ok,true);assert.equal(r.killed,1);assert.equal(f.kills(),1);});
  await check('stop poll failure cannot confirm stopped',async()=>{const f=processMock([running,Error('poll denied')]);assert.equal((await f.api.closeComfyUIProcesses(owned)).ok,false);assert.equal(f.kills(),1);});
  await check('stop initial failure does not kill',async()=>{const f=processMock([Error('denied')]);assert.equal((await f.api.closeComfyUIProcesses(owned)).ok,false);assert.equal(f.kills(),0);});
  console.log(`IPC/PROCESS SAFETY: ${passed} passed, 0 failed`);
} finally {
  assert.equal(path.dirname(owned),path.resolve(os.tmpdir()));assert(path.basename(owned).startsWith('comfy-ipc-regression-'));
  function safe(p){const s=fs.lstatSync(p);assert(!s.isSymbolicLink());if(s.isDirectory())for(const n of fs.readdirSync(p))safe(path.join(p,n));}
  safe(owned);fs.rmSync(owned,{recursive:true,force:true});assert(!fs.existsSync(owned));console.log(`CLEANUP ${owned} exists=${fs.existsSync(owned)}`);
}
