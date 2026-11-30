import type { CleanupProgress, CleanupStatus, CleanupPreview, CleanupResult } from '../../shared/cleanup.js';
export type { CleanupPreview, CleanupResult } from '../../shared/cleanup.js';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { assertMigrationOwnership, type MigrationRecord } from './environmentMigrate.js';
import { safePath, pathKey, type WorkspaceState } from './workspaces.js';

export interface CleanupDeps {
  record(): Promise<MigrationRecord | null>; clearRecord(): Promise<void>; root(): string;
  registry(): Promise<WorkspaceState>; assertIdle(): Promise<void>;
  targetStopped?(root: string): Promise<boolean>;
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  confirm(title: string, detail: string): Promise<boolean>; trash?(root: string): Promise<void>;
  now?(): number; ttlMs?: number; confirmTimeoutMs?: number; onProgress?(progress: CleanupProgress): void;
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const overlap = (a: string, b: string) => {
  if (!path.isAbsolute(a) || !path.isAbsolute(b)) throw Error('Invalid protection path');
  const contains = (x: string, y: string) => { const r = path.relative(pathKey(path.resolve(x)), pathKey(path.resolve(y))); return !r || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r)); };
  return contains(a,b) || contains(b,a);
};
async function tree(root: string, progress: (files:number,directories:number,bytes:number)=>void) {
  const rows: unknown[] = []; let files = 0, directories = 0, bytes = 0;
  const identity = (s: Awaited<ReturnType<typeof fs.lstat>>) => [s.dev,s.ino,s.mode,s.nlink,s.size,s.mtimeMs,s.ctimeMs];
  const same = (a:unknown,b:unknown) => JSON.stringify(a) === JSON.stringify(b);
  async function boundary() {
    const rows: unknown[] = [];
    let current = path.dirname(root);
    for (;;) {
      const st = await fs.lstat(current);
      if (st.isSymbolicLink() || !st.isDirectory()) throw Error('Unsafe cleanup boundary');
      rows.push([current,st.dev,st.ino,st.mode,st.nlink]);
      const next = path.dirname(current); if (next === current) break; current = next;
    }
    return rows;
  }
  await safePath(root);
  const ancestorsBefore = await boundary();
  const parent = path.dirname(root), parentBefore = identity(await fs.lstat(parent));
  async function walk(file: string, depth: number): Promise<void> {
    if (depth > 128 || rows.length > 1_000_000) throw Error('Cleanup snapshot limit');
    const before = await fs.lstat(file);
    if (before.isSymbolicLink() || (!before.isFile() && !before.isDirectory()) || (before.isFile() && before.nlink !== 1)) throw Error('Cleanup rejects links/hardlinks/special files');
    if (before.isDirectory()) {
      directories++;
      const names = (await fs.readdir(file)).sort();
      rows.push([path.relative(root,file),identity(before),names]); progress(files,directories,bytes);
      for (const name of names) {
        if (!same(identity(await fs.lstat(file)),identity(before))) throw Error('Target parent changed while scanning');
        await walk(path.join(file,name),depth+1);
      }
      if (!same(names,(await fs.readdir(file)).sort())) throw Error('Target changed while scanning');
    } else {
      files++; bytes += before.size; rows.push([path.relative(root,file),identity(before)]); progress(files,directories,bytes);
    }
    if (!same(identity(await fs.lstat(file)),identity(before))) throw Error('Target changed while scanning');
  }
  await walk(root,0); await safePath(root);
  if (!same(ancestorsBefore,await boundary())) throw Error('Target ancestors changed while scanning');
  if (!same(parentBefore,identity(await fs.lstat(parent)))) throw Error('Target boundary changed while scanning');
  return { hash:digest(rows),files,bytes };
}
export function createMigrationCleanupService(d: CleanupDeps) {
  const tokens = new Map<string,{expires:number;evidence:string}>();
  const now = d.now ?? Date.now;
  let state: CleanupProgress | null = null;
  function begin(kind: CleanupProgress['kind'], requestedId?: string) {
    // Untrusted correlation only: validate before publishing state or consuming any receipt.
    if (requestedId !== undefined && (typeof requestedId !== 'string' || requestedId.length !== 36 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedId))) throw Error('无效的清理 operationId：必须为标准 UUID（36 字符）。');
    const started = now(); let last = -Infinity;
    const operation: CleanupProgress = {operationId:requestedId ?? randomUUID(),kind,phase:'guards',status:'running',filesScanned:0,directoriesScanned:0,bytesObserved:0,elapsedMs:0};
    function emit(phase = operation.phase, status: CleanupStatus = 'running', force = true) {
      operation.phase=phase; operation.status=status; operation.elapsedMs=Math.max(0,now()-started);
      if (force || now()-last >= 100) { last=now(); state={...operation}; try { d.onProgress?.({...operation}); } catch { /* Observers do not control cleanup. */ } }
    }
    emit();
    return {emit,scan:(files:number,directories:number,bytes:number)=>{operation.filesScanned=files;operation.directoriesScanned=directories;operation.bytesObserved=bytes;emit(operation.phase,'running',false);}};
  }
  const warnings = ['将整个迁移目标目录移入系统回收站，包括手动添加的内容、迁移恢复点和备份；不保留目录内任何文件。', '不会停止进程；请先自行停止目标环境。源环境和安装包保持不变。'];
  async function inspect(report: ReturnType<typeof begin>, revalidate = false) {
    report.emit(revalidate ? 'revalidate' : 'guards');
    const r = await d.record(); if (!r) throw Error('No persisted migration record');
    if (r.stage !== 'planned' || r.workspaceId || r.phase === 'completed') throw Error('Completed/registered migration cannot be cleaned');
    await assertMigrationOwnership(r);
    for (const protectedPath of [r.sourceRoot,d.root(),r.packagePath]) if (overlap(r.targetRoot,protectedPath)) throw Error('Target overlaps source/current/package');
    const registry = await d.registry();
    for (const w of registry.workspaces) for (const p of [w.rootDir,...w.previousPaths]) if (overlap(r.targetRoot,p)) throw Error('Target overlaps registered workspace');
    for (const t of registry.transactions) if (!t || typeof t.target !== 'string' || overlap(r.targetRoot,t.target)) throw Error('Target overlaps workspace transaction');
    await d.assertIdle();
    if (!d.targetStopped || await d.targetStopped(r.targetRoot) !== true) throw Error('Target running or process state unknown');
    if (!d.trash) throw Error('System trash adapter unavailable');
    report.emit(revalidate ? 'revalidate' : 'scan');
    const snapshot = await tree(r.targetRoot,report.scan);
    await assertMigrationOwnership(r);
    await d.assertIdle();
    if (await d.targetStopped(r.targetRoot) !== true || digest(await d.record()) !== digest(r) || digest(await d.registry()) !== digest(registry)) throw Error('Cleanup state changed during snapshot');
    return {r,snapshot,evidence:digest({record:r,registry,current:d.root(),tree:snapshot.hash})};
  }
  return {
    cleanupState: (): CleanupProgress | null => state ? {...state} : null,
    async previewCleanup(operationId?: string): Promise<CleanupPreview> {
      const report=begin('preview',operationId); tokens.clear();
      let targetRoot = ''; try { targetRoot = (await d.record())?.targetRoot ?? ''; const s = await inspect(report); const token = randomUUID(); tokens.set(token,{expires:now()+(d.ttlMs ?? 120_000),evidence:s.evidence}); report.emit('done','ready'); return {token,targetRoot,allowed:true,blocked:[],files:s.snapshot.files,bytes:s.snapshot.bytes,warnings:[...warnings]}; }
      catch(e) { report.emit('done','blocked'); return {token:'',targetRoot,allowed:false,blocked:['清理安全检查未通过：'+(e instanceof Error?e.message:String(e))],files:0,bytes:0,warnings:[...warnings]}; }
    },
    async executeCleanup(token: string, operationId?: string): Promise<CleanupResult> {
      const report=begin('execute',operationId);
      const finish=(status:CleanupStatus,detail:string,cleaned=false):CleanupResult=>{report.emit('done',status);return {cleaned,recordCleared:false,status,detail};};
      const receipt = tokens.get(token); tokens.delete(token);
      if (!receipt || receipt.expires <= now()) return finish('expired','清理预览已过期或已使用，请重新预览。');
      let phase: 'changed' | 'trash' = 'changed';
      try { return await d.exclusive(async () => {
        try {
          const before = await inspect(report); if (before.evidence !== receipt.evidence) throw Error('Cleanup preview changed');
          report.emit('confirm');
          let timer: ReturnType<typeof setTimeout> | undefined;
          const confirmation=Promise.resolve().then(()=>d.confirm('确认将整个迁移目标移入系统回收站',before.r.targetRoot+'\n'+warnings.join('\n')));
          let answer: boolean | 'timeout';
          try { answer=await Promise.race([confirmation,new Promise<'timeout'>(resolve=>{timer=setTimeout(()=>resolve('timeout'),d.confirmTimeoutMs ?? 120_000);})]); }
          finally { if(timer) clearTimeout(timer); }
          if(answer==='timeout') return finish('confirmTimeout','确认等待超时，目标未移动；迟到确认不会执行清理。');
          if(!answer) return finish('cancel','已取消清理，目标未移动。');
          const after = await inspect(report,true); if (after.evidence !== receipt.evidence) throw Error('Cleanup evidence changed after confirmation');
          phase='trash'; report.emit('trash'); await d.trash!(after.r.targetRoot);
          try { await fs.lstat(after.r.targetRoot); throw Error('Trash did not move target'); } catch(e:any) { if(e.code !== 'ENOENT') throw e; }
          report.emit('record');
          try { if (digest(await d.record()) !== digest(after.r)) throw Error('Migration record changed after trash'); await d.clearRecord(); }
          catch(e) { return finish('partial','目标已移入回收站，但迁移记录未清除：'+String(e),true); }
          report.emit('done','success'); return {cleaned:true,recordCleared:true};
        } catch(e) { return finish(phase,(phase==='trash'?'回收站移动未完成或无法确认：':'清理证据或安全状态已变化，请重新预览：')+(e instanceof Error?e.message:String(e))); }
      }); } catch(e) { return finish('changed','无法取得清理独占执行权限：'+String(e)); }
    },
  };
}
