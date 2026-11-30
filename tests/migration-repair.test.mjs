import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMigrationRepairService,parseRepairRequirements} from '../src/main/core/migrationRepair.ts';
import {createControlledRepairRuntime} from '../src/main/core/migrationRepairRuntime.ts';

test('restricted ordinary requirements reject executable/path/options syntax',()=>{
 assert.deepEqual(parseRepairRequirements('requests>=2.0,<3\n# comment\nfoo[bar]==1.0'),['requests>=2.0,<3','foo[bar]==1.0']);
 for(const s of ['-r requirements.txt','-e .','git+https://host/repo','foo @ https://host/a.whl','./local','https://host/a.whl','foo --index-url https://host','foo; python_version>="3"'])assert.throws(()=>parseRepairRequirements(s));
});
async function fixture(){const root=await mkdtemp(join(tmpdir(),'repair-test-'));await mkdir(join(root,'ComfyUI','custom_nodes','test'),{recursive:true});await mkdir(join(root,'python_embeded'));return root;}
test('preview no writes; confirmation before runtime; record/workspace binding',async()=>{
 const root=await fixture();try{await writeFile(join(root,'ComfyUI','custom_nodes','test','requirements.txt'),'example==1');let calls=0,confirm=false;
 const d={record:async()=>({workspaceId:'w',targetRoot:root,stage:'copied'}),workspaces:async()=>({workspaces:[{id:'w',rootDir:root}]}),authorizePath:async p=>p,exclusive:async f=>f(),assertStopped:async()=>{},confirm:async()=>confirm,runtime:{run:async()=>{calls++;return{cleanup:{ok:true,detail:'fake'}};}}};const s=createMigrationRepairService(d);const p=await s.preview('w');assert.deepEqual((await readdir(root)).sort(),['ComfyUI','python_embeded']);await assert.rejects(s.execute(p.token,{install:true,verify:false}));assert.equal(calls,0);confirm=true;assert.equal((await s.execute(p.token,{install:true,verify:false})).status,'done');assert.equal(calls,1);await assert.rejects(s.preview('wrong'));
 }finally{await rm(root,{recursive:true,force:true});}
});
test('install.py is blocked without executor and state cannot claim done',async()=>{const root=await fixture();try{await writeFile(join(root,'ComfyUI','custom_nodes','test','install.py'),'raise Exception()');const s=createMigrationRepairService({record:async()=>({workspaceId:'w',targetRoot:root,stage:'copied'}),workspaces:async()=>({workspaces:[{id:'w',rootDir:root}]}),authorizePath:async p=>p,exclusive:async f=>f(),assertStopped:async()=>{},confirm:async()=>true});const p=await s.preview('w');assert.equal((await s.execute(p.token,{install:true,verify:false})).status,'blocked');}finally{await rm(root,{recursive:true,force:true});}});
test('fake executor uses isolated target Python, closure download then hashed offline no-deps install',async()=>{
 const root=await fixture();try{const commands=[];const events=[];const adapter=createControlledRepairRuntime(undefined,async c=>{commands.push(c);if(c.args.includes('lock.py')){}return '';});await adapter.run(root,['example==1'],{install:true,verify:false},()=>false,(...r)=>events.push(r));assert.equal(commands.length,4);assert.equal(commands[0].args[0],'-I');assert.ok(commands[1].args.includes('--only-binary=:all:'));assert.ok(!commands[1].args.includes('--no-deps'));assert.ok(commands[3].args.includes('--no-index'));assert.ok(commands[3].args.includes('--require-hashes'));assert.ok(commands[3].args.includes('--no-deps'));assert.ok(commands.every(c=>c.cwd.startsWith(root)&&c.env.HOME.startsWith(c.cwd)&&!c.env.PYTHONPATH));assert.ok(events.some(r=>r[0]==='install'&&r[1]==='ok'));
 }finally{await rm(root,{recursive:true,force:true});}
});
test('runtime import and stop failures are retained, cooperative cancellation cleans owned task only',async()=>{
 const root=await fixture();try{const events=[];await writeFile(join(root,'keep.txt'),'keep');let count=0;const runtime={state:async()=>count++===0?{running:false,ready:false,state:'stopped'}:{running:true,ready:true,state:'running',logs:['IMPORT FAILED: bad_node']},launch:async()=>({ok:true}),stop:async()=>({ok:false})};const a=createControlledRepairRuntime(runtime,async()=> '');const outcome=await a.run(root,[],{install:false,verify:true,port:8189},()=>false,(...r)=>events.push(r));assert.ok(events.some(r=>r[0]==='stop'&&r[1]==='failed'));assert.ok(events.some(r=>r[2].includes('import failure')));assert.equal(outcome.cleanup.ok,true);assert.equal(await readFile(join(root,'keep.txt'),'utf8'),'keep');const cancelled=[];await a.run(root,[],{install:false,verify:true,port:8189},()=>true,(...r)=>cancelled.push(r));assert.ok(cancelled.some(r=>r[1]==='cancelled'));
 }finally{await rm(root,{recursive:true,force:true});}
});
