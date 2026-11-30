import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rename,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createControlledRepairRuntime} from '../src/main/core/migrationRepairRuntime.ts';
test('runtime rechecks task identity and refuses cleaning replacement directories',async()=>{
 const root=await mkdtemp(join(tmpdir(),'repair-owner-'));let moved;try{await mkdir(join(root,'python_embeded'));let guards=0;const events=[];
 const runtime=createControlledRepairRuntime(undefined,async c=>{moved=c.cwd+'-original';await rename(c.cwd,moved);await mkdir(c.cwd);await writeFile(join(c.cwd,'foreign.txt'),'foreign');return '';});const out=await runtime.run(root,['example'],{install:true,verify:false},()=>false,(...e)=>events.push(e),async()=>{guards++;});
 assert.ok(guards>=5);assert.equal(out.cleanup.ok,false);assert.ok(events.some(e=>e[2].includes('ownership changed')));assert.equal(await readFile(join(moved.replace(/-original$/,''),'foreign.txt'),'utf8'),'foreign');
 }finally{await rm(root,{recursive:true,force:true});}
});
