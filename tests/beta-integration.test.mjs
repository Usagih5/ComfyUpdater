import { test } from 'node:test';
import { createUpdateInventoryRecorder } from '../src/main/core/updateInventory.ts';
import { createWorkflowBatchService } from '../src/main/core/workflowBatch.ts';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { createBetaIntegration } from '../src/main/core/betaIntegration.ts';
import { createMigrationService } from '../src/main/core/environmentMigrate.ts';
import { createResourceIntegration, createPersistentCatalogCache } from '../src/main/core/resourceIntegration.ts';
import { NODE_MAP_URL } from '../src/main/core/extensionNodeCatalog.ts';

test('workflow batch is ordered, rejects unknown selections, stops on failure and safe cancellation',async()=>{
  const items=['one','two','three'].map(name=>({name,repoUrl:'https://github.com/fixture/'+name,revision:'a'.repeat(40)}));let calls=[],failure=false,cancel=false;
  const service=createWorkflowBatchService({root:()=>'/fixture',analyze:async()=>({groups:items}),confirm:async()=>true,preview:async r=>({id:r.name}),apply:async id=>{calls.push(id);if(cancel)await service.cancel();if(failure)throw Error('injected');}});
  await assert.rejects(service.install('{}',[{...items[0],repoUrl:'https://github.com/unknown/repo'}]),/候选/);
  assert.equal((await service.install('{}',items)).length,3);assert.deepEqual(calls,['one','two','three']);calls=[];failure=true;assert.equal((await service.install('{}',items))[0].status,'failed');assert.deepEqual(calls,['one']);calls=[];failure=false;cancel=true;const result=await service.install('{}',items);assert.equal(result[0].status,'installed');assert.equal(result[1].status,'cancelled');assert.deepEqual(calls,['one']);
});

async function fixture(t, overrides = {}) {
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
  const service=createBetaIntegration({mode:'isolated',directory:join(directory,'data'),root:()=>root,nodeStorage:root=>join(directory,'stores',root.endsWith('one')?'one':'two'),setRoot:async value=>{if(settingsFail)throw Error('settings failure');root=value;},authorizePath,assertStopped:async()=>{},confirm:async()=>confirmed,trash:async file=>{await authorizePath(file);await fs.rename(file,join(directory,'fake-trash.safetensors'));},openDirectory:async directory=>{await authorizePath(directory);},exclusive:async work=>{if(busy)throw Error('busy');busy=true;try{return await work();}finally{busy=false;}},executor:()=>({execute:async()=>{throw Error('fake executor');}}),...overrides});
  return {directory,service,get root(){return root;},set confirmed(v){confirmed=v;},set settingsFail(v){settingsFail=v;}};
}
test('persisted migration plans fail closed before side effects, preserve legacy history and survive restart',async t=>{
  const f=await fixture(t,{freeBytes:async()=>1e15});
  for(const folder of ['input','output','user'])await fs.mkdir(join(f.root,'ComfyUI',folder),{recursive:true});
  const pkg=join(f.directory,'package');
  await fs.mkdir(join(pkg,'ComfyUI'),{recursive:true});await fs.mkdir(join(pkg,'python_embeded'),{recursive:true});
  await fs.writeFile(join(pkg,'ComfyUI/main.py'),'# fixture');await fs.writeFile(join(pkg,'python_embeded/python.exe'),'inert');
  const target=join(f.directory,'target'),file=join(f.directory,'data/migration.json');
  const preview=await f.service.api.migrate.plan(pkg,target,{models:'skip'});
  const original=JSON.parse(await fs.readFile(file,'utf8'));
  original.preflight.nodes.push({name:'legacy',hasRequirements:false,hasInstallScript:false,usesRembg:false,gitDeps:[],pinConflicts:[]});
  const {createMigrationService}=await import('../src/main/core/environmentMigrate.ts');
  let effects=0;
  const restarted=()=>createMigrationService({root:()=>f.root,recordPath:file,authorizePath:async p=>p,assertStopped:async()=>{effects++;},confirm:async()=>{effects++;return true;},registerWorkspace:async()=>{effects++;return {id:'fixture'};}});
  const mutations=[r=>delete r.preflight.nodes[0].pinConflicts,r=>delete r.preflight.dbMigrations.losses,r=>delete r.preflight,r=>r.preflight=null,r=>r.preflight.nodes=null,r=>r.preflight.nodes[0].pinConflicts='bad',r=>r.preflight.dbMigrations.losses={},r=>r.preflight.dbMigrations=null,r=>r.preflight.versionSpan='bad'];
  for(const mutate of mutations){
    const r=structuredClone(original);mutate(r);const bytes=JSON.stringify(r);await fs.writeFile(file,bytes);
    assert.equal((await restarted().state()).token,preview.token);
    await assert.rejects(restarted().execute(preview.token,'fixture','experimental'),/重新生成/);
    assert.equal(await fs.readFile(file,'utf8'),bytes);assert.equal(effects,0);
    await assert.rejects(fs.stat(target+'.partial'),{code:'ENOENT'});await assert.rejects(fs.stat(target),{code:'ENOENT'});
  }
  for(const stage of ['copied','deps','verified']){const r={...original,stage};delete r.preflight;await fs.writeFile(file,JSON.stringify(r));assert.equal((await restarted().state()).stage,stage);}
  for(const bad of [null,{}, {...original,items:null},{...original,items:[null]}]){await fs.writeFile(file,JSON.stringify(bad));await assert.rejects(restarted().state(),/记录损坏/);}
  await fs.writeFile(file,JSON.stringify(original));
  assert.equal((await restarted().execute(preview.token,'restart','experimental')).stage,'copied');
});
test('migration wizard: copy user data, reference models, reinstall deps, verify and materialize; source stays read-only',async t=>{
  const execCalls=[],stopCalls=[];
  const runtime={launch:async()=>({ok:true}),state:async()=>({state:'ready',ready:true,running:false,logs:['IMPORT FAILED: fixture','started web UI']}),stop:async()=>{stopCalls.push(1);return {ok:true};}};
  const f=await fixture(t,{migrationExecutor:(root,indexUrl)=>({execute:async cmd=>{execCalls.push({root,indexUrl,cmd});return {stdout:'ok'};}}),migrationRuntime:runtime,fetchJson:async url=>{assert(url.startsWith('http://127.0.0.1:'));return {NodeA:{},NodeB:{}};},freeBytes:async()=>1e15});
  const a=f.service.api,src=join(f.directory,'one');
  await fs.mkdir(join(src,'ComfyUI/models/checkpoints'),{recursive:true});await fs.writeFile(join(src,'ComfyUI/models/checkpoints/model.safetensors'),'model-bytes');
  await fs.mkdir(join(src,'ComfyUI/models/loras'),{recursive:true});await fs.writeFile(join(src,'ComfyUI/models/loras/l.safetensors'),'lora');
  await fs.mkdir(join(src,'ComfyUI/input'),{recursive:true});await fs.writeFile(join(src,'ComfyUI/input/x.png'),'png');
  await fs.mkdir(join(src,'ComfyUI/output'),{recursive:true});await fs.writeFile(join(src,'ComfyUI/output/y.png'),'out');
  await fs.mkdir(join(src,'ComfyUI/user/default/workflows'),{recursive:true});await fs.writeFile(join(src,'ComfyUI/user/default/workflows/wf.json'),'{}');
  await fs.writeFile(join(src,'ComfyUI/user/comfyui.db'),'db');
  await fs.mkdir(join(src,'ComfyUI/custom_nodes/fixture-node-dir'),{recursive:true});
  await fs.writeFile(join(src,'ComfyUI/custom_nodes/fixture-node-dir/requirements.txt'),'# fixture reqs');
  await fs.writeFile(join(src,'ComfyUI/custom_nodes/fixture-node-dir/install.py'),'# install');
  await fs.mkdir(join(src,'dataset_pic'),{recursive:true});await fs.writeFile(join(src,'dataset_pic/a.png'),'pic');
  const pkg=join(f.directory,'portable-cu130');
  await fs.mkdir(join(pkg,'ComfyUI'),{recursive:true});await fs.mkdir(join(pkg,'python_embeded'),{recursive:true});
  await fs.writeFile(join(pkg,'ComfyUI/main.py'),'# inert');await fs.writeFile(join(pkg,'python_embeded/python.exe'),'inert');
  await fs.writeFile(join(pkg,'run_nvidia_gpu.bat'),'bat');
  const target=join(f.directory,'target-cu130');
  const snapshot=async root=>{const out=new Map();const walk=async(p,rel)=>{for(const n of (await fs.readdir(p)).sort()){const full=join(p,n),r=rel+'/'+n;const st=await fs.lstat(full);if(st.isDirectory())await walk(full,r);else out.set(r,String(await fs.readFile(full)));}};await walk(root,'');return out;};
  const before=await snapshot(src);
  assert.equal((await a.migrate.validatePackage(pkg)).kind,'directory');
  await assert.rejects(a.migrate.plan(pkg,join(src,'sub'),{models:'reference'}),/原环境/);
  const preview=await a.migrate.plan(pkg,target,{models:'reference',extraDirs:['dataset_pic']});
  assert(preview.referencedCategories.includes('checkpoints')&&preview.referencedCategories.includes('loras'));
  assert(preview.items.find(i=>i.kind==='extraDir'&&i.label==='dataset_pic'));
  const record=await a.migrate.execute(preview.token,'cu130-fixture','experimental');
  assert.equal(record.stage,'copied');assert(record.workspaceId);
  assert.equal(await fs.readFile(join(target,'ComfyUI/main.py'),'utf8'),'# inert');
  assert.equal(await fs.readFile(join(target,'ComfyUI/custom_nodes/fixture.py'),'utf8'),'# fixture');
  assert.equal(await fs.readFile(join(target,'ComfyUI/user/default/workflows/wf.json'),'utf8'),'{}');
  assert.equal(await fs.readFile(join(target,'dataset_pic/a.png'),'utf8'),'pic');
  const yaml=await fs.readFile(join(target,'ComfyUI/extra_model_paths.yaml'),'utf8');
  assert(yaml.includes('comfyupdater_migration')&&yaml.includes(JSON.stringify(join(src,'ComfyUI','models','checkpoints'))));
  await assert.rejects(fs.stat(join(target,'ComfyUI/models/checkpoints/model.safetensors')),/ENOENT/);
  const after=await snapshot(src);
  assert.deepEqual([...after.entries()],[...before.entries()]);
  assert((await a.workspaces.list()).workspaces.find(w=>w.id===record.workspaceId));
  await assert.rejects(a.migrate.nodeDeps(record.workspaceId,{}),/Legacy dependency execution disabled/);
  await assert.rejects(a.migrate.verify(record.workspaceId,8299),/Legacy verification disabled/);
  const repair=await a.migrate.repairPreview(record.workspaceId);
  assert(repair.blocked.some(s=>s.includes('install.py')));
  assert.equal((await a.migrate.repairExecute(repair.token,{install:true,verify:false})).status,'blocked');
  assert.equal(execCalls.length,0);
  // Retain low-level legacy behavior coverage without exposing it through Beta IPC.
  const legacy=createMigrationService({root:()=>src,recordPath:join(f.directory,'data','migration.json'),authorizePath:async p=>p,assertStopped:async()=>{},confirm:async()=>true,executor:(root,indexUrl)=>({execute:async cmd=>{execCalls.push({root,indexUrl,cmd});return {stdout:'ok'};}}),runtime,fetchJson:async()=>({NodeA:{},NodeB:{}})});
  await assert.rejects(legacy.nodeDeps('wrong-id',{}),/不匹配/);
  const deps=await legacy.nodeDeps(record.workspaceId,{pipIndexUrl:'https://pypi.tuna.tsinghua.edu.cn/simple'});
  assert(deps.find(d=>d.name==='fixture-node-dir'&&d.kind==='requirements'&&d.ok));
  assert(execCalls.some(c=>c.cmd.args[0]==='install-requirements'&&c.cmd.args[1].includes('fixture-node-dir')&&c.indexUrl==='https://pypi.tuna.tsinghua.edu.cn/simple'&&c.root===target));
  assert(!execCalls.some(c=>c.cmd.args[0]==='install-script'));
  const deps2=await legacy.nodeDeps(record.workspaceId,{installScripts:['fixture-node-dir']});
  assert(deps2.find(d=>d.kind==='install.py'&&d.ok));
  const report=await legacy.verify(record.workspaceId,8299);
  assert.equal(report.ready,true);assert.equal(report.classes,2);assert.deepEqual(report.importFailed,['fixture']);assert(stopCalls.length>=1);
  await assert.rejects(a.migrate.execute(preview.token,'again','experimental'),/不匹配|已过期/);
  const mat=await a.migrate.materialize(record.workspaceId,['checkpoints','loras']);
  assert.equal(mat.yamlRemoved,true);assert.deepEqual(mat.remaining,[]);
  assert.equal(await fs.readFile(join(target,'ComfyUI/models/checkpoints/model.safetensors'),'utf8'),'model-bytes');
  assert.equal(await fs.readFile(join(src,'ComfyUI/models/checkpoints/model.safetensors'),'utf8'),'model-bytes');
  assert.equal(await fs.stat(join(target,'ComfyUI/extra_model_paths.yaml')).then(()=>true).catch(()=>false),false);
  assert.equal((await a.migrate.state()).stage,'verified');
  await assert.rejects(a.migrate.discard(),/已开始执行/);
  const preview2=await a.migrate.plan(pkg,join(f.directory,'target-cu130-b'),{models:'reference'});
  assert.equal((await a.migrate.state()).stage,'planned');
  await a.migrate.discard();
  assert.equal(await a.migrate.state(),null);
});
test('migration hardening: git-PATH probing, constraints pinning, rembg+onnx append, staged .partial + retry idempotency, destructive alembic preflight',async t=>{
  const execCalls=[],prog=[];
  const f=await fixture(t,{
    migrationExecutor:(root,indexUrl)=>({execute:async cmd=>{execCalls.push({root,indexUrl,cmd});return {stdout:'ok'};}}),
    migrationProgress:p=>prog.push(p),
    fetchJson:async url=>({A:{},B:{}}),freeBytes:async()=>1e16,
  });
  const a=f.service.api,src=join(f.directory,'one'),pkg=join(f.directory,'portable-cu130');
  await fs.mkdir(join(pkg,'ComfyUI'),{recursive:true});await fs.mkdir(join(pkg,'python_embeded/Lib/site-packages'),{recursive:true});
  await fs.writeFile(join(pkg,'ComfyUI/main.py'),'# inert');await fs.writeFile(join(pkg,'python_embeded/python.exe'),'inert');
  // 包内 torch 版本对照 + 目标环境 torch：验证约束文件会锁住该版本
  await fs.mkdir(join(pkg,'python_embeded/Lib/site-packages/torch'),{recursive:true});
  await fs.writeFile(join(pkg,'python_embeded/Lib/site-packages/torch/version.py'),"__version__ = '2.14.1+cu130'");
  await fs.writeFile(join(pkg,'python_embeded/Lib/site-packages/torch-2.14.1+cu130.dist-info'),'');
  await fs.mkdir(join(src,'ComfyUI/custom_nodes/a-node'),{recursive:true});
  await fs.writeFile(join(src,'ComfyUI/custom_nodes/a-node/requirements.txt'),'foo\nrembg\nbar');
  await fs.writeFile(join(src,'ComfyUI/custom_nodes/b-node'),'');
  await fs.mkdir(join(src,'ComfyUI/input'),{recursive:true});
  await fs.mkdir(join(src,'ComfyUI/output'),{recursive:true});
  await fs.mkdir(join(src,'ComfyUI/user'),{recursive:true});
  const target=join(f.directory,'tgt');
  const preview=await a.migrate.plan(pkg,target,{models:'skip'});
  // 预检：DB 破坏性迁移（源无库 → steps 空，不报错）；节点 rembg 与 git 识别
  assert(Array.isArray(preview.preflight?.versionSpan));
  assert(Array.isArray(preview.preflight?.nodes));
  // 生成计划（plan）也会推 scan/preflight 阶段：源环境有 input/output/user/custom_nodes，必然走扫描
  assert(prog.some(p=>p.stage==='scan'),'plan 阶段应推送 scan 进度');
  assert(prog.some(p=>p.stage==='preflight'),'plan 阶段应推送 preflight 进度');
  assert(prog.every(p=>typeof p.percent==='number'&&p.percent>=0&&p.percent<=100),'进度百分比必须在 0–100');
  assert(prog.every(p=>typeof p.label==='string'&&p.label.length>0),'每个进度事件都要有可读标签');
  // 目标包（目录形态）里的 torch 版本来自 dist-info 目录名，应显示为 2.14.1+cu130
  const torchCell=preview.preflight.versionSpan.find(c=>c.name==='torch');
  assert(torchCell,'versionSpan 应包含 torch');
  assert.equal(torchCell.to,'2.14.1+cu130');
  // DB 破坏性迁移明细：源 ComfyUI/user 下没有真的 sqlite 库 → 空 losses + 空 tableCounts，且不抛错
  const dbm=preview.preflight.dbMigrations;
  assert(dbm&&typeof dbm==='object','dbMigrations 必须存在');
  assert(Array.isArray(dbm.losses),'dbMigrations.losses 必须是数组');
  assert.equal(dbm.losses.length,0,'无 sqlite 库时不应报告任何损失');
  assert(dbm.tableCounts&&typeof dbm.tableCounts==='object'&&!Array.isArray(dbm.tableCounts),'dbMigrations.tableCounts 必须是对象');
  assert.equal(Object.keys(dbm.tableCounts).length,0,'无 sqlite 库时表行数统计应为空');
  assert.equal(dbm.current,null);
  assert(preview.preflight.notes.some(n=>/comfyui\.db/.test(n)),'应有一条说明降级原因的 note');
  // 每个节点预检条目都要带 pinConflicts 数组（哪怕为空），避免 UI 读到 undefined
  assert(preview.preflight.nodes.length>=1);
  for(const n of preview.preflight.nodes) assert(Array.isArray(n.pinConflicts),`节点 ${n.name} 缺少 pinConflicts 数组`);
  assert.equal(preview.preflight.nodes.find(n=>n.name==='a-node').pinConflicts.length,0,'未写固定版本时不应误报冲突');
  const rec=await a.migrate.execute(preview.token,'tgt','experimental');
  assert.equal(rec.stage,'copied');
  // 进度事件应已在复制阶段触发
  assert(prog.some(p=>p.stage==='copy'));
  // 复制在 .partial 后 rename；目标已是正式目录、无 .partial 残留
  assert.equal(await fs.stat(join(target,'ComfyUI/main.py')).then(()=>true).catch(()=>false),true);
  assert.equal(await fs.stat(target+'.partial').then(()=>true).catch(()=>false),false);
  // nodeDeps：约束文件注入 -c；rembg 触发 onnxruntime extras；b-node（文件非目录）被跳过
  await assert.rejects(a.migrate.nodeDeps(rec.workspaceId,{}),/Legacy dependency execution disabled/);
  const repair=await a.migrate.repairPreview(rec.workspaceId);
  assert(repair.requirements.some(r=>r.node==='a-node'));
  const legacy=createMigrationService({root:()=>src,recordPath:join(f.directory,'data','migration.json'),authorizePath:async p=>p,assertStopped:async()=>{},confirm:async()=>true,executor:(root,indexUrl)=>({execute:async cmd=>{execCalls.push({root,indexUrl,cmd});return {stdout:'ok'};}})});
  const deps=await legacy.nodeDeps(rec.workspaceId,{});
  const installReq=execCalls.find(c=>c.cmd.args[0]==='install-requirements'&&/a-node/.test(c.cmd.args[1]));
  assert(installReq,'expect a-node requirements install');
  assert(/constraints\.txt/.test(JSON.stringify(installReq.cmd)),'constraints file should be passed');
  assert(Array.isArray(installReq.cmd.extra)&&installReq.cmd.extra.length>0,'rembg extras list appended');
  // 无 python_embeded/Lib/site-packages 时约束文件可空但仍生成，不阻塞
  assert(deps.some(d=>d.name==='a-node'&&d.kind==='requirements'&&d.ok));

  // 子场景：requirements 里写死一个与目标包冲突的版本 → 预检必须报 pinConflicts。
  // 目标包 torch 是 2.14.1+cu130，故 torch==2.1.0 一定冲突（rembg 检测用 /\brembg\b/i，不受影响）。
  await fs.writeFile(join(src,'ComfyUI/custom_nodes/a-node/requirements.txt'),'foo\nrembg\nbar\ntorch==2.1.0');
  const preview2=await a.migrate.plan(pkg,join(f.directory,'tgt-pins'),{models:'skip'});
  const node2=preview2.preflight.nodes.find(n=>n.name==='a-node');
  assert(node2,'预检应包含 a-node');
  assert(Array.isArray(node2.pinConflicts));
  assert(node2.pinConflicts.length>=1,'torch==2.1.0 与目标 2.14.1+cu130 冲突，应被报出');
  assert(node2.pinConflicts.some(line=>/^torch==2\.1\.0$/.test(line)),'冲突项应原样保留 requirements 中的那一行');
  assert(node2.usesRembg,'追加固定版本不应破坏 rembg 识别');
  // 未固定版本的包（foo/bar）不应产生假警报
  assert(!node2.pinConflicts.some(line=>/^(foo|bar)\b/.test(line)));
  // 子场景的 plan 也应推送完整阶段
  assert(prog.filter(p=>p.stage==='preflight').length>=2,'第二次 plan 也应推 preflight 进度');
});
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
