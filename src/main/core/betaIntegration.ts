import type { CleanupProgress } from '../cleanupTypes.js';
import { createMigrationCleanupService } from './migrationCleanup.js';
import { unlink } from 'node:fs/promises';
import { environmentBackupRoot } from './environment.js';
import { createMigrationRepairService } from './migrationRepair.js';
import type { RepairRuntime, RepairOptions } from './migrationRepair.js';
import { createSnapshotIntegration } from './snapshotIntegration.js';
import { createWorkflowBatchService } from './workflowBatch.js';
import { mkdir, readFile, lstat, copyFile } from 'node:fs/promises';
import { safePath } from './nodeSafety.js';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { createNodeManagementService } from './nodeManager.js';
import type { NodeDependencies, NodeRequest } from './nodeManager.js';
import { createWorkspaceService, pathKey, writeManagedJson } from './workspaces.js';
import { createMigrationService, assertMigrationOwnership, captureMigrationRecoveryPoint } from './environmentMigrate.js';
import type { MigrationCommand, MigrationProgress, MigrationRuntime } from './environmentMigrate.js';
export type { MigrationRecord } from './environmentMigrate.js';
import { createModelService } from './models.js';
import { createModelPathService } from './modelPaths.js';
import { createResourceIntegration } from './resourceIntegration.js';
import { normalizeRepo } from './extensionCatalog.js';
import type { MetadataTransport } from './resourcePolicy.js';

type MigrationExecutorImpl = { execute(command: MigrationCommand): Promise<{ stdout: string }> };

export interface BetaIntegrationOptions {
  mode: 'production' | 'isolated'; directory: string;
  root(): string;
  nodeStorage(root: string): string;
  setRoot(root: string): Promise<void>;
  exclusive<T>(work: () => Promise<T>, recovery?: boolean): Promise<T>;
  assertStopped(): Promise<void>;
  authorizePath(path: string): Promise<string>;
  confirm(title: string, detail: string): Promise<boolean>;
  executor?(root: string, store: string): Pick<NodeDependencies, 'execute' | 'python'>;
  sevenZip?: string;
  migrationExecutor?(root: string, indexUrl?: string): MigrationExecutorImpl | undefined;
  migrationRuntime?: MigrationRuntime;
  cleanupProgress?(progress: CleanupProgress): void;
  cleanupTargetStopped?(root: string): Promise<boolean>;
  repairRuntime?: RepairRuntime;
  migrationProgress?(progress: MigrationProgress): void;
  fetchJson?(url: string): Promise<any>;
  transport?: MetadataTransport;
  validateArchive?(file:string,root:'ComfyUI'|'python_embeded'):Promise<void>;
  trash?(file: string): Promise<void>;
  openDirectory?(directory: string): Promise<void>;
}
export const BETA_METHODS = {
  nodes: ['list', 'preview', 'apply', 'records', 'pending', 'restore', 'jointMetadata', 'notes', 'setNote', 'openDirectory', 'jointPreflight'],
  workflows: ['analyze', 'installBatch', 'batchState', 'cancelBatch'],
  workspaces: ['list', 'register', 'previewSwitch', 'switchTo', 'relocate', 'unregister', 'previewClone', 'clone'],
  models: ['scan', 'metadata', 'hash', 'notes', 'setNote', 'previewTrash', 'trash', 'openDirectory'],
  modelPaths: ['preview', 'exportConfig', 'activate', 'deactivate'],
  resources: ['load', 'search', 'refresh', 'components', 'getMirror', 'saveMirror'],
  snapshots: ['create','restore','recover','list','records','pending','verify','importBackup','listImports'],
  integration: ['state'],
  migrate: ['cleanupState', 'previewCleanup', 'executeCleanup', 'recoverPreview', 'recoverExecute', 'repairPreview', 'repairExecute', 'repairState', 'repairCancel', 'state', 'validatePackage', 'plan', 'updatePlan', 'execute', 'nodeDeps', 'verify', 'materialize', 'discard', 'torchUpgradePreview', 'torchUpgrade'],
} as const;

// Shared business composition: no Electron imports, default network executors or settings reads.
export function createBetaIntegration(o: BetaIntegrationOptions) {
  const workspace = createWorkspaceService({ registryPath: join(o.directory, 'workspaces.json') });
  const instances = new Map<string, ReturnType<typeof createNodeManagementService>>();
  const reviewed = new Set<string>();
  const approvedPaths = new Set<string>();
  const model = createModelService({ notesPath: join(o.directory, 'model-notes.json'), trash: o.trash });
  const paths = createModelPathService();
  const migration = createMigrationService({
    root: o.root, authorizePath: o.authorizePath, assertStopped: o.assertStopped,
    confirm: (title: string, detail: unknown) => o.confirm(title, typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)),
    recordPath: join(o.directory, 'migration.json'),
    sevenZip: o.sevenZip,
    executor: o.migrationExecutor,
    runtime: o.migrationRuntime,
    onProgress: o.migrationProgress,
    fetchJson: o.fetchJson,
    registerWorkspace: input => workspace.register(input),
  });
  const cleanup = createMigrationCleanupService({ record:migration.state, clearRecord:()=>unlink(join(o.directory,'migration.json')), root:o.root, registry:workspace.list, assertIdle:async()=>{ if(switchingError || (await allPending()).length) throw Error(switchingError || 'Pending recovery blocks cleanup'); }, targetStopped:o.cleanupTargetStopped, exclusive:work=>o.exclusive(work), confirm:o.confirm, trash:o.trash, onProgress:o.cleanupProgress });
  const repair = createMigrationRepairService({ record: migration.state, workspaces: workspace.list, authorizePath: o.authorizePath, exclusive: work => o.exclusive(async () => { if (switchingError || (await allPending()).length) throw Error(switchingError || 'Pending recovery blocks repair'); return work(); }), assertStopped:o.assertStopped, confirm:o.confirm, runtime:o.repairRuntime, guard:assertMigrationOwnership, prepare:async record => { await assertMigrationOwnership(record); const point=await captureMigrationRecoveryPoint(record.targetRoot,record.targetRoot,()=>assertMigrationOwnership(record)); return point.directory; } });
  const configFileFor = (root:string) => join(environmentBackupRoot(root),'launch-config.json');
  const exportedConfigs = new Map<string, { root: string; sha256: string }>();
  let switchingError = '';
  async function init() { await safePath(o.directory); await mkdir(o.directory, { recursive: true }); }
  async function confirm(title: string, detail: unknown) {
    if (!await o.confirm(title, typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2))) throw new Error('操作已取消');
    await o.assertStopped();
  }
  function nodes() {
    const root = resolve(o.root());
    let service = instances.get(root);
    if (!service) {
      const id = createHash('sha256').update(pathKey(root)).digest('hex');
      const store = o.nodeStorage(root);
      service = createNodeManagementService({ environmentId: id, environmentRoot: root, customNodesDir: join(root, 'ComfyUI', 'custom_nodes'), managedDir: store,
        withExclusive: work => o.exclusive(async () => { if (switchingError || (await snapshots.pending()).length || (await pending()).some((r: any) => r.root !== root)) throw new Error(switchingError || '其他环境存在待恢复节点任务'); return work(); }, true), assertStopped: o.assertStopped,
        confirm: async p => {
          if (p.request.action === 'install' || p.request.action === 'update') {
            const repo = normalizeRepo(p.request.source!);
            if (!reviewed.has(repo)) {
              if (!await o.confirm('审核第三方 HTTPS 仓库', `${repo}\ncommit: ${p.request.revision}\n候选目录不代表经过安全审计。确认您已人工审核该仓库及精确提交？`)) return false;
              reviewed.add(repo);
            }
          }
          return o.confirm('确认节点变更 / 恢复', JSON.stringify(p, null, 2));
        }, ...o.executor?.(root, store) });
      instances.set(root, service);
    }
    return service;
  }
  const resources = createResourceIntegration({ mode: o.mode, cacheDirectory: o.directory, transport: o.transport,
    confirmRefresh: sources => o.confirm('确认刷新公开资源来源', sources.join('\n') + '\n仅下载元数据；来源并非执行授权。'),
    installedRepoUrls: async () => (await nodes().list()).items.map(n => n.source).filter(Boolean) });
  async function modelRoot(input: string) {
    const fixed = resolve(o.root(), 'ComfyUI', 'models');
    const requested = resolve(input || fixed);
    if (pathKey(requested) === pathKey(fixed)) return o.authorizePath(fixed);
    if (!approvedPaths.has(pathKey(requested))) throw new Error('该模型目录尚未通过主进程授权，请先手动扫描并确认');
    return o.authorizePath(requested);
  }
  async function configState(root=o.root()): Promise<Record<string, { file: string; sha256: string }>> {
    const configFile=configFileFor(root);
    try { await safePath(configFile); const stat = await lstat(configFile); if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error('受管启动配置超限或不安全'); const value = JSON.parse(await readFile(configFile, 'utf8')); if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('受管启动配置损坏'); return value; }
    catch (e: any) { if (e.code === 'ENOENT') return {}; throw e; }
  }
  async function launchArgs(root: string) {
    const config = (await configState(root))[pathKey(resolve(root))];
    if (!config) return [];
    if (typeof config.file !== 'string' || !/^[a-f0-9]{64}$/.test(config.sha256)) throw new Error('受管 YAML 记录损坏');
    const file = await o.authorizePath(config.file);
    const stat = await lstat(file); if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error('受管 YAML 不安全或过大');
    if (createHash('sha256').update(await readFile(file)).digest('hex') !== config.sha256) throw new Error('受管 YAML 已变化，需重新导出并确认');
    return ['--extra-model-paths-config', file];
  }
  async function pending() {
    const list = await workspace.list();
    const roots = new Set([resolve(o.root()), ...list.workspaces.map(w => resolve(w.rootDir))]);
    const result: unknown[] = [];
    // Node record reads never scan model directories or execute node code.
    for (const root of roots) {
      await o.authorizePath(root);
      const id = createHash('sha256').update(pathKey(root)).digest('hex');
      const directory = join(o.nodeStorage(root), 'operations');
      const { readdir } = await import('node:fs/promises');
      let ids: string[]; try { await safePath(directory); ids = await readdir(directory); if (ids.length > 10000) throw new Error('节点记录数量超限'); } catch (e: any) { if (e.code === 'ENOENT') continue; throw e; }
      for (const record of ids) {
        if (!/^[a-f0-9-]{36}$/.test(record)) continue;
        const recordFile = join(directory, record, 'record.json'); await safePath(recordFile); const stat = await lstat(recordFile); if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error('节点记录过大或不安全');
        const r = JSON.parse(await readFile(recordFile, 'utf8'));
        if (r.environmentId !== id || r.root !== root || !['prepared','mutating','dependencies','done','restoring','restored'].includes(r.stage)) throw new Error('节点恢复记录损坏');
        if (!['done','restored'].includes(r.stage)) result.push(r);
      }
    }
    return result;
  }
  async function mutate<T>(work: () => Promise<T>) {
    return o.exclusive(async () => { await o.assertStopped(); if (switchingError || (await allPending()).length) throw new Error(switchingError || '请先恢复节点待处理任务'); await init(); return work(); });
  }
  const snapshots = createSnapshotIntegration(o,{nodePending:pending,nodeInventory:async()=>{ const inventory=await nodes().jointMetadata(); const {createdAt,time,...stable}=inventory as any; return stable; },validateArchive:o.validateArchive??(async()=>{throw Error('归档校验适配器不可用');})});
  const allPending = async()=>[...await pending(),...await snapshots.pending()];
  const batch = createWorkflowBatchService({ root: o.root, analyze: resources.analyze, preview: request => nodes().preview(request), apply: id => nodes().apply(id), confirm: detail => o.confirm('确认逐项安装所选工作流候选（失败即停止）', detail) });
  const nodeNotesFile = join(o.directory, 'node-notes.json');
  async function nodeNotes(): Promise<Record<string,string>> { await safePath(nodeNotesFile); try { const stat=await lstat(nodeNotesFile); if (!stat.isFile() || stat.nlink!==1 || stat.size>1024*1024) throw new Error('节点备注超限'); return JSON.parse(await readFile(nodeNotesFile,'utf8')); } catch(e:any) { if(e.code==='ENOENT')return {};throw e; } }
  const api = {
    nodes: {
      notes: nodeNotes,
      setNote: (name:string,note:string) => mutate(async()=>{ if(typeof note!=='string'||note.length>4000)throw new Error('备注最多4000字');const found=(await nodes().list()).items.find(n=>n.name===name);if(!found)throw new Error('节点不存在');const values=await nodeNotes();values[resolve(o.root())+'|'+name]=note;if(Buffer.byteLength(JSON.stringify(values))>1024*1024)throw new Error('备注库超限');await writeManagedJson(nodeNotesFile,values);return true; }),
      openDirectory: (name:string) => mutate(async()=>{const found=(await nodes().list()).items.find(n=>n.name===name);if(!found)throw new Error('节点不存在');const directory=found.kind==='directory'?found.path:(await import('node:path')).dirname(found.path);await o.authorizePath(directory);await confirm('确认打开节点目录',directory);if(!o.openDirectory)throw new Error('目录适配器不可用');await o.openDirectory(directory);return true;}),
      jointPreflight: () => mutate(async()=>({scope:'inventory-only',restorable:false,root:o.root(),nodes:await nodes().jointMetadata(),pending:await pending(),launchArgs:await launchArgs(o.root()),unsupported:['不包含Python归档/模型/输出','不执行联合升级','全量联合快照与跨组件原子恢复属于v1.x安全合同，当前仅预检']})),
      list: () => nodes().list(), records: () => nodes().records(), pending: () => nodes().pending(), jointMetadata: () => nodes().jointMetadata(),
      preview: async (request: NodeRequest) => { await o.authorizePath(resolve(o.root())); if (request.action === 'install' && request.source) normalizeRepo(request.source); return nodes().preview(request); },
      apply: (id: string) => nodes().apply(id), restore: (id: string) => nodes().restore(id),
    },
    workflows: { analyze: resources.analyze, installBatch: batch.install, batchState: batch.state, cancelBatch: batch.cancel },
    workspaces: {
      list: workspace.list, previewSwitch: async (id: string) => { const state = await workspace.list(); const target = state.workspaces.find(w => w.id === id); if (!target) throw new Error('未知环境'); await o.authorizePath(target.rootDir); return workspace.previewSwitch(id); },
      register: (input: Parameters<typeof workspace.register>[0]) => mutate(async () => { const rootDir = await o.authorizePath(input.rootDir); await confirm('确认注册便携环境', { ...input, rootDir }); return workspace.register({ ...input, rootDir }); }),
      switchTo: (id: string, expected: string | null) => mutate(async () => {
        const state = await workspace.list(); const selected = state.workspaces.find(w => w.id === id); if (!selected) throw new Error('未知环境'); await o.authorizePath(selected.rootDir);
        const preview = await workspace.previewSwitch(id);
        if (preview.to.previousPaths.length) throw new Error('重新定位环境的历史备份尚未显式导入，暂不允许切换，避免混用备份身份');
        await o.authorizePath(preview.to.rootDir); await confirm('确认切换当前环境', preview);
        const old = o.root();
        // Settings is the authoritative root. On registry failure restore settings; never claim success.
        await o.setRoot(preview.to.rootDir);
        try { return await workspace.switchTo(id, expected); }
        catch (error) { try { await o.setRoot(old); } catch { switchingError = '环境切换回退失败，禁止变更与启动；请检查 settings 与注册表'; } throw error; }
      }),
      relocate: (id: string, old: string, target: string) => mutate(async () => { const state = await workspace.list(); if (state.activeId === id || pathKey(resolve(old)) === pathKey(resolve(o.root()))) throw new Error('不能重定位当前环境；先切换至其他环境'); await o.authorizePath(target); await confirm('确认此路径确属原环境（不导入备份）', { id, old, target }); return workspace.relocate(id, old, target); }),
      unregister: (id: string, expected: string | null) => mutate(async () => { const state = await workspace.list(); const target = state.workspaces.find(w => w.id === id); if (!target) throw new Error('未知环境'); await o.authorizePath(target.rootDir); await confirm('确认取消登记（只移除登记记录，不删除任何文件）', target); return workspace.unregister(id, expected); }),
      previewClone: (id: string, target: string) => mutate(async () => { await o.authorizePath(target); return workspace.previewClone(id, target); }),
      clone: (id: string, target: string, token: string, name: string) => mutate(async () => { await o.authorizePath(target); const preview = await workspace.previewClone(id, target); await confirm('确认创建实验副本', preview); return workspace.clone(id, target, token, name); }),
    },
    models: {
      scan: (input: string, query?: string, max?: number) => mutate(async () => { const root = await o.authorizePath(input || join(o.root(), 'ComfyUI', 'models')); if (!approvedPaths.has(pathKey(root))) { await confirm('确认只读扫描模型目录', root); approvedPaths.add(pathKey(root)); } return model.scan(root, query, max); }),
      metadata: async (root: string, file: string) => model.metadata(await modelRoot(root), file),
      hash: (root: string, file: string) => mutate(async () => model.hash(await modelRoot(root), file)),
      notes: model.notes,
      setNote: (root: string, file: string, note: string) => mutate(async () => model.setNote(await modelRoot(root), file, note)),
      previewTrash: async (root: string, file: string) => model.previewTrash(await modelRoot(root), file),
      trash: (root: string, file: string, token: string) => mutate(async () => { const allowed = await modelRoot(root); const preview = await model.previewTrash(allowed, file); if (preview.token !== token) throw new Error('删除预览已变化'); await confirm('确认移入系统回收站', preview); return model.trash(allowed, file, token, true); }),
      openDirectory: (root: string) => mutate(async () => { const allowed = await modelRoot(root); await confirm('确认打开模型目录', allowed); if (!o.openDirectory) throw new Error('目录适配器不可用'); await o.openDirectory(allowed); return true; }),
    },
    modelPaths: {
      preview: async (entries: Parameters<typeof paths.preview>[0]) => paths.preview(await Promise.all(entries.map(async e => ({ ...e, directory: await modelRoot(e.directory) })))),
      exportConfig: (entries: Parameters<typeof paths.preview>[0], destination: string, hash: string) => mutate(async () => { for (const e of entries) await modelRoot(e.directory); await o.authorizePath(destination); await confirm('确认导出独立 YAML（不覆盖原配置）', { entries, destination }); const result = await paths.exportConfig(entries, destination, hash); exportedConfigs.set(resolve(destination), { root: resolve(o.root()), sha256: hash }); return result; }),
      activate: (file: string, sha256: string) => mutate(async () => { const receipt = exportedConfigs.get(resolve(file)); if (!receipt || receipt.root !== resolve(o.root()) || receipt.sha256 !== sha256) throw new Error('只能启用本服务为当前环境导出的受管 YAML'); const allowed = await o.authorizePath(file); if (!/^[a-f0-9]{64}$/.test(sha256) || createHash('sha256').update(await readFile(allowed)).digest('hex') !== sha256) throw new Error('YAML 校验失败'); await confirm('确认用于当前环境受管启动', { root: o.root(), file: allowed }); const state = await configState(); const managedFile = join((await import('./environment.js')).environmentBackupRoot(o.root()), 'managed-model-paths.yaml'); await safePath(managedFile); await mkdir((await import('node:path')).dirname(managedFile),{recursive:true}); await copyFile(allowed, managedFile); state[pathKey(resolve(o.root()))] = { file: managedFile, sha256 }; await writeManagedJson(configFileFor(o.root()), state); return { active: true }; }),
      deactivate: () => mutate(async () => { await confirm('停止传递受管 YAML 参数', o.root()); const state = await configState(); delete state[pathKey(resolve(o.root()))]; await writeManagedJson(configFileFor(o.root()), state); return { active: false }; }),
    },
    resources: { getMirror: resources.getMirror, saveMirror: (input: {enabled:boolean;prefix:string}) => mutate(() => resources.saveMirror(input)), load: resources.load, search: resources.search, refresh: async () => { await init(); return resources.refresh(); }, components: async () => ({ items: [], message: '无可用兼容项：尚无已审查 wheel、完整兼容矩阵、SHA256 与许可资料。安装未开放。' }) },
    snapshots: snapshots.api,
    integration: { state: async () => ({ root: o.root(), pending: await allPending(), error: switchingError }) },
    migrate: {
      cleanupState: async () => cleanup.cleanupState(),
      previewCleanup: cleanup.previewCleanup,
      executeCleanup: cleanup.executeCleanup,
      repairPreview: repair.preview,
      repairExecute: (token:string, options:RepairOptions) => repair.execute(token,options),
      repairState: repair.state,
      repairCancel: repair.cancel,
      recoverPreview: () => mutate(() => migration.recoverPreview()),
      recoverExecute: (token:string,name:string,tag:'stable'|'experimental') => mutate(() => migration.recoverExecute(token,name,tag)),
      state: () => migration.state(),
      discard: () => mutate(async () => migration.discard()),
      validatePackage: (file: string) => migration.validatePackage(file),
      plan: (file: string, target: string, options: { models: 'reference' | 'copy' | 'skip'; extraDirs?: string[] }) => mutate(async () => {
        // 计划预览在页面内的「迁移计划预览」面板展示并由「确认执行迁移」按钮确认，不再弹原生 JSON 对话框
        const preview = await migration.plan(file, target, options);
        return migration.commitPlan(preview.token);
      }),
      updatePlan: (token: string, options: { models: 'reference' | 'copy' | 'skip'; extraDirs?: string[] }) => mutate(() => migration.updatePlan(token, options)),
      execute: (token: string, name: string, tag: 'stable' | 'experimental') => mutate(async () => migration.execute(token, name, tag)),
      nodeDeps: async (_workspaceId: string, _options: { pipIndexUrl?: string; installScripts?: string[] }) => { throw Error('Legacy dependency execution disabled; use repairPreview / repairExecute (wheel-only, no install.py)'); },
      verify: async (_workspaceId: string, _port: number) => { throw Error('Legacy verification disabled; use explicitly authorized repairPreview / repairExecute'); },
      materialize: (workspaceId: string, categories: string[]) => mutate(async () => migration.materialize(workspaceId, categories)),
      torchUpgradePreview: (targetRoot: string, packagePath: string, kind: 'archive' | 'directory') => migration.torchUpgradePreview(targetRoot, packagePath, kind),
      torchUpgrade: (targetRoot: string, pins: string[], indexUrl: string) => mutate(async () => migration.torchUpgrade(targetRoot, pins, indexUrl)),
    },
  };
  return { api, pending: allPending, launchArgs,
    async invoke(namespace: string, method: string, args: unknown[]) {
      if (!Object.prototype.hasOwnProperty.call(BETA_METHODS, namespace) || !(BETA_METHODS[namespace as keyof typeof BETA_METHODS] as readonly string[]).includes(method) || !Array.isArray(args) || args.length > 5) throw new Error('Beta IPC method denied');
      return (api as any)[namespace][method](...args);
    },
  };
}
export type BetaApi = ReturnType<typeof createBetaIntegration>['api'];
