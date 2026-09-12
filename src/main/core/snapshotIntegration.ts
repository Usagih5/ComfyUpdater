import { join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createJointSnapshotService } from './jointSnapshot.js';
import { createBackupImportService } from './backupImport.js';
import { environmentBackupRoot } from './environment.js';
import { environmentKey } from './launchProfiles.js';
import type { BetaIntegrationOptions } from './betaIntegration.js';

export function createSnapshotIntegration(o: BetaIntegrationOptions, deps: {
  nodePending(): Promise<unknown[]>;
  nodeInventory(): Promise<unknown>;
  validateArchive(file:string,root:'ComfyUI'|'python_embeded'):Promise<void>;
}) {
  const instances = new Map<string, ReturnType<typeof createJointSnapshotService>>();
  const imports = new Map<string, ReturnType<typeof createBackupImportService>>();
  async function json(file:string) { try { return JSON.parse(await readFile(file,'utf8')); } catch(e:any) { if(e.code==='ENOENT')return null;throw e; } }
  function joint() {
    const root=resolve(o.root());let service=instances.get(root);if(service)return service;
    const base=environmentBackupRoot(root);
    // Fixed, process-owned allowlist. Cross-volume configurations fail closed in the core.
    const profiles=join(o.directory,'..','launch-profiles',environmentKey(root)+'.json');
    const activation=join(base,'launch-config.json');
    const configs=[profiles,activation,join(base,'managed-model-paths.yaml')];
    service=createJointSnapshotService({root,store:join(base,'joint-snapshots'),disabledNodes:join(o.nodeStorage(root),'disabled'),configFiles:configs,
      withExclusive: work=>o.exclusive(async()=>{if((await deps.nodePending()).length)throw Error('节点待恢复任务阻断联合操作');return work();},true),assertStopped:o.assertStopped,
      assertNoOtherPending:async()=>{if((await deps.nodePending()).length)throw Error('节点待恢复任务');},confirm:detail=>o.confirm('联合快照/恢复：跨组件非原子操作',JSON.stringify(detail,null,2)),
      metadata:async()=>({nodes:await deps.nodeInventory(),launch:await json(profiles),managedModelPaths:await json(activation)})});instances.set(root,service);return service;
  }
  function importer(){const root=resolve(o.root());let service=imports.get(root);if(service)return service;service=createBackupImportService({root,store:join(environmentBackupRoot(root),'legacy-imports'),withExclusive:work=>o.exclusive(work),assertStopped:o.assertStopped,assertNoPending:async()=>{if((await deps.nodePending()).length||(await joint().pending()).length)throw Error('请先恢复待处理任务');},authorizeSource:o.authorizePath,confirmSource:detail=>o.confirm('确认历史来源：仅导入副本，不等于可恢复',JSON.stringify(detail,null,2)),validateArchive:deps.validateArchive});imports.set(root,service);return service;}
  return {
    pending:()=>joint().pending(),
    api:{create:()=>joint().create(),restore:(id:string)=>joint().restore(id),recover:(id:string)=>joint().recover(id),list:()=>joint().list(),records:()=>joint().records(),pending:()=>joint().pending(),verify:(id:string)=>joint().verify(id),importBackup:(input:Parameters<ReturnType<typeof createBackupImportService>['importBackup']>[0])=>importer().importBackup(input),listImports:()=>importer().list()}
  };
}
