import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { environmentBackupRoot } from './environment.js';
import { atomicJson, safePath } from './nodeSafety.js';
export function createUpdateInventoryRecorder(read:()=>Promise<any>){
 return async(root:string)=>{
  const directory=join(environmentBackupRoot(root),'update-inventory',randomUUID());await safePath(directory);await mkdir(directory,{recursive:true});
  const before=await read();await atomicJson(join(directory,'before.json'),before);
  return {directory,async finish(outcome:string){const after=await read();const prior=new Map<string,any>((before.nodes||[]).map((n:any)=>[n.name,n]));const current=new Map<string,any>((after.nodes||[]).map((n:any)=>[n.name,n]));const diff=[...new Set([...prior.keys(),...current.keys()])].flatMap(name=>JSON.stringify(prior.get(name))===JSON.stringify(current.get(name))?[]:[{name,before:prior.get(name)??null,after:current.get(name)??null}]);await atomicJson(join(directory,'after.json'),after);await atomicJson(join(directory,'diff.json'),{scope:'inventory-only',restorable:false,outcome,diff});return {directory,changes:diff.length};}};
 };
}
