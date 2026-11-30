import * as nativeFs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export type WorkspaceFs = typeof nativeFs;
export interface Workspace { id: string; name: string; rootDir: string; tag: 'stable' | 'experimental'; backupIdentity: string; previousPaths: string[] }
export interface CloneRecord { id: string; sourceId: string; target: string; status: 'copying' | 'failed' | 'complete'; error?: string }
export interface WorkspaceState { version: 1; activeId: string | null; workspaces: Workspace[]; transactions: CloneRecord[] }
export const CLONE_EXCLUSIONS = ['models', 'input', 'output', 'user', 'userdata', 'workflows', 'custom_nodes', '.git', '__pycache__', '.cache', 'cache', 'temp', 'logs', '_comfyup_backups', 'extra_model_paths.yaml', 'extra_model_paths.yml'];
const MODEL_EXT = /\.(safetensors|ckpt|pt|pth|bin|sft|gguf|onnx)$/i;
export function pathKey(p: string) { return process.platform === 'win32' ? p.toLowerCase() : p; }
export function pathIdentity(p: string) { return createHash('sha256').update(pathKey(p)).digest('hex'); }
export async function safePath(input: string, fs: WorkspaceFs = nativeFs): Promise<string> {
  if (!input || !path.isAbsolute(input) || /[\x00-\x1f]/.test(input)) throw new Error('必须提供绝对路径');
  const normalized = path.resolve(input);
  let current = path.parse(normalized).root;
  for (const part of normalized.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) throw new Error(`禁止 symlink/junction: ${current}`);
  }
  return fs.realpath(normalized);
}
export async function validateWorkspace(root: string, fs: WorkspaceFs = nativeFs) {
  const canonical = await safePath(root, fs);
  for (const relative of ['ComfyUI/main.py', 'python_embeded/python.exe']) {
    const file = await safePath(path.join(canonical, relative), fs);
    if (!(await fs.lstat(file)).isFile()) throw new Error(`缺少便携环境文件: ${relative}`);
  }
  return canonical;
}
export async function writeManagedJson(file: string, value: unknown, fs: WorkspaceFs = nativeFs) {
  await safePath(path.dirname(file), fs);
  try { await safePath(file, fs); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const temp = `${file}.${randomUUID()}.tmp`;
  try { await fs.writeFile(temp, JSON.stringify(value, null, 2), { flag: 'wx' }); await fs.rename(temp, file); }
  finally { await fs.unlink(temp).catch(() => {}); }
}
export function createWorkspaceService(options: { registryPath: string; fs?: WorkspaceFs; freeBytes?: (directory: string) => Promise<number>; assertIdle?: () => Promise<void> }) {
  const fs = options.fs ?? nativeFs;
  let busy = false;
  const empty = (): WorkspaceState => ({ version: 1, activeId: null, workspaces: [], transactions: [] });
  async function list(): Promise<WorkspaceState> {
    try {
      await safePath(options.registryPath, fs);
      const handle = await fs.open(options.registryPath, 'r');
      let text: string;
      try {
        const limit = 4 * 1024 * 1024;
        const before = await handle.stat();
        if (!before.isFile() || before.size > limit) throw new Error('工作区注册表超过 4 MiB 限制或不是普通文件');
        // Never use readFile here: a file may grow after stat. Read at most limit + 1.
        const buffer = Buffer.alloc(limit + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length > limit) throw new Error('工作区注册表超过 4 MiB 限制');
        const after = await handle.stat();
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || length !== before.size) throw new Error('工作区注册表在读取期间变化');
        text = buffer.subarray(0, length).toString('utf8');
      } finally { await handle.close(); }
      const s = JSON.parse(text) as WorkspaceState;
      if (s.version !== 1 || !Array.isArray(s.workspaces) || !Array.isArray(s.transactions)) throw new Error('工作区注册表损坏');
      const ids = new Set<string>(), paths = new Set<string>();
      for (const w of s.workspaces) {
        if (!w.id || typeof w.name !== 'string' || !path.isAbsolute(w.rootDir) || !['stable', 'experimental'].includes(w.tag) || !Array.isArray(w.previousPaths) || typeof w.backupIdentity !== 'string' || ids.has(w.id) || paths.has(pathKey(w.rootDir))) throw new Error('工作区注册表条目无效');
        ids.add(w.id); paths.add(pathKey(w.rootDir));
      }
      if (s.activeId !== null && !ids.has(s.activeId)) throw new Error('当前环境身份无效');
      return s;
    } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return empty(); throw e; }
  }
  const save = (s: WorkspaceState) => writeManagedJson(options.registryPath, s, fs);
  async function mutate<T>(fn: () => Promise<T>): Promise<T> {
    if (busy) throw new Error('工作区操作正在进行');
    busy = true;
    try { await options.assertIdle?.(); return await fn(); } finally { busy = false; }
  }
  function find(s: WorkspaceState, id: string) { const w = s.workspaces.find(w => w.id === id); if (!w) throw new Error('未知环境身份'); return w; }
  function unique(s: WorkspaceState, root: string, except?: string) {
    if (s.workspaces.some(w => w.id !== except && pathKey(w.rootDir) === pathKey(root))) throw new Error('路径已经注册');
    if (s.transactions.some(t => t.status !== 'complete' && pathKey(t.target) === pathKey(root))) throw new Error('目标有未完成克隆，禁止注册为有效环境');
  }
  async function register(input: { rootDir: string; name: string; tag: Workspace['tag'] }) { return mutate(async () => {
    if (!input.name.trim() || !['stable', 'experimental'].includes(input.tag)) throw new Error('名称或标签无效');
    const rootDir = await validateWorkspace(input.rootDir, fs), s = await list(); unique(s, rootDir);
    const w: Workspace = { id: randomUUID(), name: input.name.trim(), rootDir, tag: input.tag, backupIdentity: pathIdentity(rootDir), previousPaths: [] };
    s.workspaces.push(w); await save(s); return w;
  }); }
  async function previewSwitch(id: string) { const s = await list(), w = find(s, id); await validateWorkspace(w.rootDir, fs); return { fromId: s.activeId, to: w, effects: ['切换当前路径；集成层必须清空检测缓存、日志视图及备份列表', '不启动、不停止、不迁移任何环境或备份'] }; }
  async function switchTo(id: string, expectedActiveId: string | null) { return mutate(async () => {
    const s = await list(); if (s.activeId !== expectedActiveId) throw new Error('切换预览已过期');
    const w = find(s, id); await validateWorkspace(w.rootDir, fs); s.activeId = id; await save(s); return w;
  }); }
  async function unregister(id: string, expectedActiveId: string | null) { return mutate(async () => {
    const s = await list(); if (s.activeId !== expectedActiveId) throw new Error('登记列表已变化，请刷新后重试');
    const w = find(s, id);
    if (s.activeId === id) throw new Error('不能取消当前正在使用的环境；请先切换到其他环境');
    if (s.transactions.some(t => t.status !== 'complete' && t.sourceId === id)) throw new Error('该环境存在未完成的克隆任务');
    s.workspaces = s.workspaces.filter(x => x.id !== id);
    await save(s); return w;
  }); }
  async function relocate(id: string, expectedOldPath: string, newPath: string) { return mutate(async () => {
    const s = await list(), w = find(s, id); if (w.rootDir !== expectedOldPath) throw new Error('来源路径已经变化，请重新确认');
    const root = await validateWorkspace(newPath, fs); unique(s, root, id);
    if (pathKey(root) === pathKey(w.rootDir)) throw new Error('新旧路径相同');
    w.previousPaths.push(w.rootDir); w.rootDir = root;
    // A move never adopts backups stored at the new location. The old identity is retained for explicit import only.
    await save(s); return { workspace: w, requiresExplicitBackupImport: true };
  }); }
  async function planFiles(root: string) {
    const files: { relative: string; bytes: number; mtimeMs: number }[] = [], excluded: string[] = [];
    async function walk(dir: string) {
      await safePath(dir, fs);
      for (const name of (await fs.readdir(dir)).sort()) {
        const full = path.join(dir, name), relative = path.relative(root, full), st = await fs.lstat(full);
        if (st.isSymbolicLink()) throw new Error(`禁止克隆 symlink/junction: ${relative}`);
        if (CLONE_EXCLUSIONS.includes(name.toLowerCase()) || MODEL_EXT.test(name) || (st.isFile() && st.size > 256 * 1024 * 1024 && !relative.startsWith(`python_embeded${path.sep}`))) { excluded.push(relative); continue; }
        if (st.isDirectory()) await walk(full);
        else if (st.isFile()) files.push({ relative, bytes: st.size, mtimeMs: st.mtimeMs });
        else throw new Error(`不支持的文件类型: ${relative}`);
      }
    }
    await walk(root); return { files, excluded };
  }
  async function previewClone(sourceId: string, target: string) {
    const s = await list(), source = find(s, sourceId); await validateWorkspace(source.rootDir, fs);
    if (!path.isAbsolute(target) || /[\x00-\x1f]/.test(target)) throw new Error('目标必须是绝对路径');
    const parent = await safePath(path.dirname(path.resolve(target)), fs), destination = path.join(parent, path.basename(target));
    const rel = path.relative(source.rootDir, destination);
    if (!rel || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))) throw new Error('目标不能位于源环境内');
    try { await fs.lstat(destination); throw new Error('目标已存在，禁止覆盖'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    unique(s, destination);
    const plan = await planFiles(source.rootDir), bytes = plan.files.reduce((sum, f) => sum + f.bytes, 0);
    const freeBytes = options.freeBytes ? await options.freeBytes(parent) : await fs.statfs(parent).then(st => Number(st.bavail) * Number(st.bsize));
    const requiredBytes = Math.ceil(bytes * 1.1) + 16 * 1024 * 1024;
    if (!Number.isFinite(freeBytes) || freeBytes < requiredBytes) throw new Error('空间不足或无法可靠获取剩余空间');
    return { source, target: destination, ...plan, bytes, requiredBytes, freeBytes, policy: CLONE_EXCLUSIONS, token: createHash('sha256').update(JSON.stringify([source, destination, plan])).digest('hex') };
  }
  async function clone(sourceId: string, target: string, expectedToken: string, name: string) { return mutate(async () => {
    if (!name.trim()) throw new Error('名称不能为空');
    const p = await previewClone(sourceId, target); if (p.token !== expectedToken) throw new Error('克隆预览已变化，请重新确认');
    const s = await list(), record: CloneRecord = { id: randomUUID(), sourceId, target: p.target, status: 'copying' };
    s.transactions.push(record); await save(s);
    try {
      await fs.mkdir(p.target); // Exclusive directory creation: never adopt an existing target.
      for (const file of p.files) {
        const from = await safePath(path.join(p.source.rootDir, file.relative), fs), to = path.join(p.target, file.relative);
        await safePath(p.target, fs);
        await fs.mkdir(path.dirname(to), { recursive: true }); await safePath(path.dirname(to), fs);
        const before = await fs.lstat(from);
        if (before.size !== file.bytes || before.mtimeMs !== file.mtimeMs) throw new Error('源文件在克隆期间变化');
        await fs.copyFile(from, to, constants.COPYFILE_EXCL);
        const after = await fs.lstat(from);
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || (await fs.lstat(to)).size !== file.bytes) throw new Error('克隆文件验证失败');
      }
      await validateWorkspace(p.target, fs);
      const w: Workspace = { id: randomUUID(), rootDir: p.target, name: name.trim(), tag: 'experimental', backupIdentity: pathIdentity(p.target), previousPaths: [] };
      s.workspaces.push(w); record.status = 'complete'; await save(s); return w;
    } catch (e) { s.workspaces = s.workspaces.filter(w => pathKey(w.rootDir) !== pathKey(p.target)); record.status = 'failed'; record.error = String(e); await save(s); throw e; }
  }); }
  return { list, register, previewSwitch, switchTo, relocate, unregister, previewClone, clone };
}
export type WorkspaceService = ReturnType<typeof createWorkspaceService>;
