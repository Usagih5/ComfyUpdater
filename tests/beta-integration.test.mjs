import { test } from 'node:test';
import { createUpdateInventoryRecorder } from '../src/main/core/updateInventory.ts';
import { createWorkflowBatchService } from '../src/main/core/workflowBatch.ts';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { createBetaIntegration } from '../src/main/core/betaIntegration.ts';
import { createResourceIntegration, createPersistentCatalogCache } from '../src/main/core/resourceIntegration.ts';
import { NODE_MAP_URL } from '../src/main/core/extensionNodeCatalog.ts';

test('workflow batch is ordered, rejects unknown selections, stops on failure and safe cancellation',async()=>{
  const items=['one','two','three'].map(name=>({name,repoUrl:'https://github.com/fixture/'+name,revision:'a'.repeat(40)}));let calls=[],failure=false,cancel=false;
  const service=createWorkflowBatchService({root:()=>'/fixture',analyze:async()=>({groups:items}),confirm:async()=>true,preview:async r=>({id:r.name}),apply:async id=>{calls.push(id);if(cancel)await service.cancel();if(failure)throw Error('injected');}});
  await assert.rejects(service.install('{}',[{...items[0],repoUrl:'https://github.com/unknown/repo'}]),/候选/);
  assert.equal((await service.install('{}',items)).length,3);assert.deepEqual(calls,['one','two','three']);calls=[];failure=true;assert.equal((await service.install('{}',items))[0].status,'failed');assert.deepEqual(calls,['one']);calls=[];failure=false;cancel=true;const result=await service.install('{}',items);assert.equal(result[0].status,'installed');assert.equal(result[1].status,'cancelled');assert.deepEqual(calls,['one']);
});

async function fixture(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'comfy-beta-integration-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  for (const env of ['one','two']) {
    for (const folder of ['ComfyUI/custom_nodes','ComfyUI/models','python_embeded']) await fs.mkdir(join(directory,env,folder),{recursive:true});
    await fs.writeFile(join(directory,env,'ComfyUI/main.py'),'# inert fixture');
    await fs.writeFile(join(directory,env,'python_embeded/python.exe'),'inert non executable');
  }
  await fs.writeFile(join(directory,'one/ComfyUI/custom_nodes/fixture.py'),'# fixture');
  await fs.writeFile(join(directory,'one/ComfyUI/models/model.safetensors'),'fixture');
  let root=join(directory,'one'), busy=false, confirmed=true, settingsFail=false;
  const authorizePath=async path=>{ const rel=relative(directory,path);assert(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep));return path; };
  const service=createBetaIntegration({mode:'isolated',directory:join(directory,'data'),root:()=>root,nodeStorage:root=>join(directory,'stores',root.endsWith('one')?'one':'two'),setRoot:async value=>{if(settingsFail)throw Error('settings failure');root=value;},authorizePath,assertStopped:async()=>{},confirm:async()=>confirmed,trash:async file=>{await authorizePath(file);await fs.rename(file,join(directory,'fake-trash.safetensors'));},openDirectory:async directory=>{await authorizePath(directory);},exclusive:async work=>{if(busy)throw Error('busy');busy=true;try{return await work();}finally{busy=false;}},executor:()=>({execute:async()=>{throw Error('fake executor');}})});
  return {directory,service,get root(){return root;},set confirmed(v){confirmed=v;},set settingsFail(v){settingsFail=v;}};
}
test('whitelist, server roots, node snapshot restore, cancellation and fake install failure',async t=>{
  const f=await fixture(t),a=f.service.api;
  await assert.rejects(f.service.invoke('__proto__','toString',[]),/denied/);
  await assert.rejects(f.service.invoke('nodes','constructor',[]),/denied/);
  const list=await a.nodes.list();assert.equal(list.items[0].name,'fixture.py');
  await a.nodes.setNote('fixture.py','node note');assert(Object.values(await a.nodes.notes()).includes('node note'));await a.nodes.openDirectory('fixture.py');assert.equal((await a.nodes.jointPreflight()).restorable,false);
  f.confirmed=false;let p=await a.nodes.preview({action:'disable',name:'fixture.py'});await assert.rejects(a.nodes.apply(p.id),/cancelled/);assert.equal((await a.nodes.list()).items[0].enabled,true);
  f.confirmed=true;p=await a.nodes.preview({action:'disable',name:'fixture.py'});const r=await a.nodes.apply(p.id);assert.equal((await a.nodes.list()).items[0].enabled,false);await a.nodes.restore(r.id);assert.equal((await a.nodes.list()).items[0].enabled,true);
  p=await a.nodes.preview({action:'install',name:'test',source:'https://github.com/fixture/test',revision:'a'.repeat(40)});await assert.rejects(a.nodes.apply(p.id),/fake executor/);assert.equal((await a.nodes.pending()).length,0);
});
test('workspace switch synchronizes settings; settings failure never publishes new active identity',async t=>{
  const f=await fixture(t),a=f.service.api;const w=await a.workspaces.register({rootDir:join(f.directory,'two'),name:'two',tag:'experimental'});
  f.settingsFail=true;await assert.rejects(a.workspaces.switchTo(w.id,null),/settings failure/);assert.equal((await a.workspaces.list()).activeId,null);assert(f.root.endsWith('one'));
  f.settingsFail=false;await a.workspaces.switchTo(w.id,null);assert.equal(f.root,w.rootDir);assert.equal((await a.workspaces.list()).activeId,w.id);
});
test('model notes and only service-exported YAML can become trusted launch args',async t=>{
  const f=await fixture(t),a=f.service.api,root=join(f.root,'ComfyUI/models');await a.models.scan(root);await a.models.setNote(root,'model.safetensors','fixture note');assert(Object.values(await a.models.notes()).includes('fixture note'));
  const p=await a.modelPaths.preview([{kind:'checkpoints',directory:root}]),file=join(f.directory,'shared.yaml');
  await assert.rejects(a.modelPaths.activate(file,p.sha256),/本服务/);
  await a.modelPaths.exportConfig(p.entries,file,p.sha256);await a.modelPaths.activate(file,p.sha256);const launch=await f.service.launchArgs(f.root);assert.equal(launch[0],'--extra-model-paths-config');assert.equal(await fs.readFile(launch[1],'utf8'),await fs.readFile(file,'utf8'));
  await fs.appendFile(launch[1],'# changed');await assert.rejects(f.service.launchArgs(f.root),/变化/);
  await a.models.openDirectory(root);const removal=await a.models.previewTrash(root,'model.safetensors');f.confirmed=false;await assert.rejects(a.models.trash(root,'model.safetensors',removal.token),/取消/);assert(await fs.stat(join(root,'model.safetensors')));f.confirmed=true;await a.models.trash(root,'model.safetensors',removal.token);assert.equal(await fs.readFile(join(f.directory,'fake-trash.safetensors'),'utf8'),'fixture');
});
test('integrated snapshots restore fixture bytes and update inventory records diff',async t=>{
 const f=await fixture(t);await f.service.api.nodes.list();const snapshot=await f.service.api.snapshots.create();assert.equal(snapshot.atomic,false);await fs.writeFile(join(f.root,'ComfyUI/main.py'),'changed');assert.equal((await f.service.api.snapshots.restore(snapshot.id)).state,'committed');assert.equal(await fs.readFile(join(f.root,'ComfyUI/main.py'),'utf8'),'# inert fixture');
 const recorder=createUpdateInventoryRecorder(()=>f.service.api.nodes.jointMetadata());const record=await recorder(f.root);await fs.writeFile(join(f.root,'ComfyUI/custom_nodes/fixture.py'),'changed node');const result=await record.finish('success');assert.equal(result.changes,1);assert.equal(JSON.parse(await fs.readFile(join(record.directory,'diff.json'),'utf8')).restorable,false);
});

test('catalog cache persists, refresh requires confirmation, isolated missing transport is offline',async t=>{
  const directory=await fs.mkdtemp(join(tmpdir(),'comfy-beta-cache-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));let approved=false,calls=0;
  const service=createResourceIntegration({mode:'isolated',cacheDirectory:directory,confirmRefresh:async()=>approved,transport:async url=>{calls++;return {actualSource:url,text:url===NODE_MAP_URL?JSON.stringify({'https://github.com/fixture/node':[['Known'],{title_aux:'Fixture'}]}):JSON.stringify({custom_nodes:[{title:'Fixture',author:'Fixture',description:'Offline search',reference:'https://github.com/fixture/node',files:['https://github.com/fixture/node'],install_type:'git-clone'}]})};}});
  await assert.rejects(service.refresh(),/cancelled/);assert.equal(calls,0);approved=true;await service.refresh();assert.equal(calls,2);
  const offline=createResourceIntegration({mode:'isolated',cacheDirectory:directory,confirmRefresh:async()=>true});assert.equal((await offline.search('fixture')).items.length,1);assert.equal((await offline.refresh()).extensions.status,'stale');assert.equal((await offline.analyze('{"nodes":[{"type":"Known"},{"type":"Unknown"}]}')).groups.length,1);
  assert.equal((await offline.getMirror()).config.enabled,false);await offline.saveMirror({enabled:true,prefix:'https://mirror.example.com/proxy'});assert.equal((await offline.getMirror()).config.enabled,true);assert.equal((await offline.load()).extensions.status,'unavailable');await offline.saveMirror({enabled:false,prefix:''});assert.equal((await offline.search('fixture')).items.length,1);
  const cache=createPersistentCatalogCache(join(directory,'small.json'),3);await assert.rejects(cache.write('1234'),/Oversized/);
});
