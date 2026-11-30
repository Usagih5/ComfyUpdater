import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { promises as mutableFs } from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createMigrationCleanupService} from '../src/main/core/migrationCleanup.ts';
async function fixture(t) {
 const base=await fs.mkdtemp(path.join(tmpdir(),'cleanup-test-')); t.after(()=>fs.rm(base,{recursive:true,force:true}));
 const target=path.join(base,'target'),source=path.join(base,'source'),pkg=path.join(base,'package');
 for(const p of [target,source,pkg]) await fs.mkdir(p);
 await fs.mkdir(path.join(target,'empty')); await fs.writeFile(path.join(target,'manual'),'manual'); await fs.writeFile(path.join(source,'keep'),'source');
 const st=await fs.stat(target); const owner={id:'old',targetRoot:target,sourceRoot:source,token:'migration',dev:st.dev,ino:st.ino};
 await fs.writeFile(path.join(target,'.comfyup-migration-owner.json'),JSON.stringify(owner));
 let record={stage:'planned',phase:'failed',token:'migration',targetRoot:target,sourceRoot:source,packagePath:pkg,ownership:owner};
 const registry={version:1,activeId:null,workspaces:[],transactions:[]}; let calls=0;
 const d={record:async()=>record,clearRecord:async()=>{record=null;},root:()=>source,registry:async()=>registry,assertIdle:async()=>{},targetStopped:async()=>true,exclusive:async f=>f(),confirm:async()=>true,trash:async p=>{calls++; await fs.rename(p,path.join(base,'mock-trash'));}};
 return {target,source,pkg,registry,d,get record(){return record;},get calls(){return calls;},service:()=>createMigrationCleanupService(d)};
}
test('old owner without journal: whole tree goes to mock trash; source unchanged; token single use',async t=>{const f=await fixture(t),s=f.service(),p=await s.previewCleanup();assert.equal(p.allowed,true);assert.equal(p.files,2);assert.equal(p.warnings.length,2);assert.deepEqual(await s.executeCleanup(p.token),{cleaned:true,recordCleared:true});assert.equal((await s.executeCleanup(p.token)).cleaned,false);assert.equal(f.calls,1);assert.equal(await fs.readFile(path.join(f.source,'keep'),'utf8'),'source');});
for(const scenario of ['cancel','no-owner','source','registered','nested','transaction','completed','running','unknown','hardlink','target-change','after-confirm','trash-failure','record-failure','expired','empty-dir-change','owner-change','junction','record-change','registry-after-confirm','running-after-confirm','package-overlap','transaction-block']) test(scenario,async t=>{
 const f=await fixture(t); let clock=0; f.d.now=()=>clock;
 if(scenario==='cancel') f.d.confirm=async()=>false;
 if(scenario==='no-owner') delete f.record.ownership;
 if(scenario==='source') f.d.root=()=>f.target;
 if(scenario==='registered'||scenario==='nested') f.registry.workspaces.push({rootDir:scenario==='nested'?path.join(f.target,'nested'):f.target,previousPaths:[]});
 if(scenario==='transaction') f.registry.transactions.push({target:f.target,status:'complete'});
 if(scenario==='completed') f.record.phase='completed';
 if(scenario==='running') f.d.targetStopped=async()=>false;
 if(scenario==='unknown') delete f.d.targetStopped;
 if(scenario==='hardlink') await fs.link(path.join(f.target,'manual'),path.join(f.target,'linked'));
 if(scenario==='after-confirm') f.d.confirm=async()=>{await fs.writeFile(path.join(f.target,'manual'),'changed');return true;};
 if(scenario==='trash-failure') f.d.trash=async()=>{throw Error('mock trash failure');};
 if(scenario==='record-failure') f.d.clearRecord=async()=>{throw Error('mock record failure');};
 if(scenario==='junction') await fs.symlink(f.source,path.join(f.target,'junction'),'junction');
 if(scenario==='package-overlap') f.record.packagePath=f.target;
 if(scenario==='transaction-block') f.d.assertIdle=async()=>{throw Error('pending');};
 if(scenario==='registry-after-confirm') f.d.confirm=async()=>{f.registry.transactions.push({target:f.target,status:'failed'});return true;};
 if(scenario==='running-after-confirm') f.d.confirm=async()=>{f.d.targetStopped=async()=>false;return true;};
 const s=f.service(),p=await s.previewCleanup();
 if(scenario==='record-change') f.record.phase='different';
 if(scenario==='target-change') await fs.writeFile(path.join(f.target,'manual'),'changed');
 if(scenario==='empty-dir-change') await fs.mkdir(path.join(f.target,'new-empty'));
 if(scenario==='owner-change') await fs.writeFile(path.join(f.target,'.comfyup-migration-owner.json'),'{}');
 if(scenario==='expired') clock=120001;
 const r=await s.executeCleanup(p.token);
 assert.equal(r.cleaned,scenario==='record-failure');assert.equal(r.recordCleared,false);assert.ok(f.record);assert.equal(await fs.readFile(path.join(f.source,'keep'),'utf8'),'source');
});

test('accepted receipt survives internal clock advance beyond TTL and publishes restorable terminal state',async t=>{
 const f=await fixture(t);let clock=0;const events=[];f.d.now=()=>clock;f.d.onProgress=p=>events.push(p);
 const s=f.service(),p=await s.previewCleanup();f.d.assertIdle=async()=>{clock+=130000;};
 assert.equal((await s.executeCleanup(p.token)).cleaned,true);
 assert.equal(s.cleanupState().status,'success');assert.ok(s.cleanupState().elapsedMs>120000);
 assert.ok(events.some(p=>p.phase==='confirm'));assert.equal(events.at(-1).status,'success');
 assert.equal(events[0].filesScanned,0);assert.ok(events.some(p=>p.filesScanned===2));
 const copy=s.cleanupState();copy.status='cancel';assert.equal(s.cleanupState().status,'success');
});
test('expired receipt is classified without confirmation',async t=>{
 const f=await fixture(t);let clock=0;f.d.now=()=>clock;f.d.confirm=async()=>{throw Error('must not confirm');};const s=f.service(),p=await s.previewCleanup();clock=120000;
 assert.equal((await s.executeCleanup(p.token)).status,'expired');assert.equal(s.cleanupState().status,'expired');assert.equal(f.calls,0);
});
test('confirmation timeout consumes receipt and late acceptance never trashes',async t=>{
 const f=await fixture(t);let accept;f.d.confirmTimeoutMs=5;f.d.confirm=()=>new Promise(resolve=>{accept=resolve;});const s=f.service(),p=await s.previewCleanup();
 assert.equal((await s.executeCleanup(p.token)).status,'confirmTimeout');accept(true);await new Promise(resolve=>setTimeout(resolve,20));assert.equal(f.calls,0);assert.equal(s.cleanupState().status,'confirmTimeout');
 assert.equal((await s.executeCleanup(p.token)).status,'expired');
});
test('sparse and many small ordinary files use metadata only with linear stat count',async t=>{
 const f=await fixture(t);const sparse=path.join(f.target,'sparse');const h=await fs.open(sparse,'w');await h.truncate(2**32);await h.close();
 for(let i=0;i<100;i++)await fs.writeFile(path.join(f.target,'small-'+i),'x');
 const originalOpen=mutableFs.open,originalRead=mutableFs.readFile,originalStat=mutableFs.lstat;let stats=0;
 mutableFs.open=async(...args)=>{if(args[0]===sparse||String(args[0]).includes('small-')||args[0]===path.join(f.target,'manual'))throw Error('ordinary content opened');return originalOpen(...args);};
 mutableFs.readFile=async(...args)=>{if(args[0]===sparse||String(args[0]).includes('small-')||args[0]===path.join(f.target,'manual'))throw Error('ordinary content read');return originalRead(...args);};
 mutableFs.lstat=async(...args)=>{stats++;return originalStat(...args);};
 try{const s=f.service(),p=await s.previewCleanup();assert.equal(p.allowed,true);assert.equal(p.files,103);assert.ok(p.bytes>=2**32);assert.ok(stats<500,'stat count '+stats);assert.equal((await s.executeCleanup(p.token)).cleaned,true);}
 finally{mutableFs.open=originalOpen;mutableFs.readFile=originalRead;mutableFs.lstat=originalStat;}
});
test('metadata-only timestamp mutation remains rejected',async t=>{
 const f=await fixture(t),s=f.service(),p=await s.previewCleanup();const file=path.join(f.target,'manual');const st=await fs.stat(file);await fs.utimes(file,st.atime,new Date(st.mtimeMs+10000));
 assert.equal((await s.executeCleanup(p.token)).status,'changed');assert.equal(s.cleanupState().status,'changed');assert.equal(f.calls,0);
});
for(const [kind,status]of [['cancel','cancel'],['trash','trash'],['partial','partial']])test('terminal progress '+status,async t=>{
 const f=await fixture(t);if(kind==='cancel')f.d.confirm=async()=>false;if(kind==='trash')f.d.trash=async()=>{throw Error('mock');};if(kind==='partial')f.d.clearRecord=async()=>{throw Error('mock');};const s=f.service(),p=await s.previewCleanup();assert.equal((await s.executeCleanup(p.token)).status,status);assert.equal(s.cleanupState().status,status);
});

test('caller IDs isolate preview and execute progress; IDs confer no receipt authority',async t=>{
 const f=await fixture(t),events=[];f.d.onProgress=p=>events.push(p);const s=f.service();
 const previewId='11111111-1111-4111-8111-111111111111',executeId='22222222-2222-4222-8222-222222222222';
 const p=await s.previewCleanup(previewId);assert.ok(events.length);assert.ok(events.every(e=>e.operationId===previewId&&e.kind==='preview'));events.length=0;
 assert.equal((await s.executeCleanup('invalid-token',previewId)).status,'expired');assert.equal(f.calls,0);events.length=0;
 assert.equal((await s.executeCleanup(p.token,executeId)).cleaned,true);assert.ok(events.every(e=>e.operationId===executeId&&e.kind==='execute'));assert.equal(s.cleanupState().operationId,executeId);
});
test('invalid correlation IDs reject before changing state or consuming valid token',async t=>{
 const f=await fixture(t),s=f.service(),p=await s.previewCleanup();const before=s.cleanupState();
 for(const id of ['',null,123,{},'x'.repeat(10000),'../../unsafe','11111111-1111-0111-8111-111111111111','11111111-1111-4111-0111-111111111111']){
  await assert.rejects(s.previewCleanup(id),/operationId/);await assert.rejects(s.executeCleanup(p.token,id),/operationId/);assert.deepEqual(s.cleanupState(),before);
 }
 assert.equal(f.calls,0);assert.equal((await s.executeCleanup(p.token)).cleaned,true);
});
test('omitted IDs generate distinct UUIDs and uppercase UUID is preserved',async t=>{
 const f=await fixture(t),s=f.service();await s.previewCleanup();const first=s.cleanupState().operationId;await s.previewCleanup();assert.notEqual(s.cleanupState().operationId,first);
 const id='ABCDEFAB-ABCD-4ABC-8ABC-ABCDEFABCDEF';await s.previewCleanup(id);assert.equal(s.cleanupState().operationId,id);
});
