import * as nativeFs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { safePath, pathKey, writeManagedJson, type WorkspaceFs } from './workspaces.js';
const EXT = /\.(safetensors|ckpt|pt|pth|bin|sft|gguf|onnx)$/i;
export interface ModelFile { path: string; relative: string; name: string; bytes: number; mtimeMs: number; kind: string }
export interface ModelScan { root: string; files: ModelFile[]; totalBytes: number; modelBytes: number; warnings: string[]; truncated: boolean; suspectedDuplicates: string[][] }
export function createModelService(options: { fs?: WorkspaceFs; notesPath?: string; trash?: (file: string) => Promise<void>; assertIdle?: () => Promise<void> } = {}) {
  const fs = options.fs ?? nativeFs;
  async function validateFile(root: string, relative: string) {
    const base = await safePath(root, fs);
    if (!relative || path.isAbsolute(relative)) throw new Error('模型路径必须为目录内相对路径');
    const full = path.resolve(base, relative), rel = path.relative(base, full);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('模型路径越界');
    const canonical = await safePath(full, fs), stat = await fs.lstat(canonical);
    if (!stat.isFile() || !EXT.test(canonical)) throw new Error('不是支持的模型文件');
    return { full: canonical, stat };
  }
  async function scan(root: string, query = '', maxEntries = 50000): Promise<ModelScan> {
    if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 100000) throw new Error('扫描上限无效');
    const base = await safePath(root, fs);
    if (!(await fs.lstat(base)).isDirectory()) throw new Error('模型根路径不是目录');
    const result: ModelScan = { root: base, files: [], totalBytes: 0, modelBytes: 0, warnings: [], truncated: false, suspectedDuplicates: [] };
    let visited = 0;
    const all: ModelFile[] = [];
    async function walk(dir: string, depth: number) {
      if (depth > 64) { result.warnings.push(`超过目录深度限制: ${dir}`); result.truncated = true; return; }
      try {
        await safePath(dir, fs);
        for (const name of (await fs.readdir(dir)).sort()) {
          if (++visited > maxEntries) { result.truncated = true; return; }
          const full = path.join(dir, name);
          try {
            const stat = await fs.lstat(full);
            if (stat.isSymbolicLink()) { result.warnings.push(`跳过 symlink/junction: ${full}`); continue; }
            if (stat.isDirectory()) await walk(full, depth + 1);
            else if (stat.isFile()) {
              result.totalBytes += stat.size;
              if (EXT.test(name)) { result.modelBytes += stat.size; const relative = path.relative(base, full); all.push({ path: full, relative, name, bytes: stat.size, mtimeMs: stat.mtimeMs, kind: relative.split(path.sep).length > 1 ? relative.split(path.sep)[0] : 'other' }); }
            }
          } catch (e) { result.warnings.push(`${full}: ${String(e)}`); }
          if (result.truncated && visited > maxEntries) return;
        }
      } catch (e) { result.warnings.push(`${dir}: ${String(e)}`); }
    }
    await walk(base, 0);
    const groups = new Map<string, string[]>();
    for (const f of all) { const key = `${f.name.toLowerCase()}:${f.bytes}`, group = groups.get(key) ?? []; group.push(f.relative); groups.set(key, group); }
    result.suspectedDuplicates = [...groups.values()].filter(g => g.length > 1);
    result.files = all.filter(f => f.relative.toLowerCase().includes(query.toLowerCase()));
    return result;
  }
  async function hash(root: string, relative: string) {
    const { full, stat } = await validateFile(root, relative), handle = await fs.open(full, 'r');
    try {
      const opened = await handle.stat(); if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error('文件身份变化');
      const digest = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
      let offset = 0;
      while (offset < stat.size) { const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - offset), offset); if (!bytesRead) throw new Error('文件在校验期间缩短'); digest.update(buffer.subarray(0, bytesRead)); offset += bytesRead; }
      const after = await handle.stat(); if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('文件在校验期间变化');
      return { relative, sha256: digest.digest('hex'), bytes: stat.size };
    } finally { await handle.close(); }
  }
  async function metadata(root: string, relative: string) {
    const { full } = await validateFile(root, relative), stem = full.replace(EXT, '');
    let data: unknown = null; const warnings: string[] = []; let preview: { mime: string; base64: string } | null = null;
    async function bounded(file: string, limit: number) {
      await safePath(file, fs); const h = await fs.open(file, 'r');
      try { const st = await h.stat(); if (!st.isFile() || st.size > limit) throw new Error('元数据文件超过限制'); const b = Buffer.alloc(st.size); await h.read(b, 0, b.length, 0); return b; } finally { await h.close(); }
    }
    try { data = JSON.parse((await bounded(stem + '.json', 256 * 1024)).toString('utf8')); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') warnings.push(String(e)); }
    for (const ext of ['png', 'jpg']) {
      try { const b = await bounded(stem + '.preview.' + ext, 5 * 1024 * 1024); const valid = ext === 'png' ? b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) : b[0] === 255 && b[1] === 216;
        if (!valid) throw new Error('预览图片签名不匹配'); preview = { mime: ext === 'png' ? 'image/png' : 'image/jpeg', base64: b.toString('base64') }; break;
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') warnings.push(String(e)); }
    }
    return { data, preview, warnings }; // Render metadata as text, never HTML; no URL fetching.
  }
  async function notes(): Promise<Record<string, string>> {
    if (!options.notesPath) return {};
    try { await safePath(options.notesPath, fs); const st = await fs.lstat(options.notesPath); if (st.size > 1024 * 1024) throw new Error('备注库超过大小限制'); const result = JSON.parse(await fs.readFile(options.notesPath, 'utf8')); if (!result || Array.isArray(result) || typeof result !== 'object' || Object.values(result).some(v => typeof v !== 'string')) throw new Error('备注库损坏'); return result; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw e; }
  }
  let noteQueue: Promise<void> = Promise.resolve();
  function setNote(root: string, relative: string, note: string): Promise<void> {
    const operation = noteQueue.then(() => writeNote(root, relative, note));
    // A rejected write must not poison subsequent user operations.
    noteQueue = operation.catch(() => {});
    return operation;
  }
  async function writeNote(root: string, relative: string, note: string) {
    if (!options.notesPath) throw new Error('未配置独立备注库'); if (note.length > 4000) throw new Error('备注最多 4000 字符');
    const { full } = await validateFile(root, relative), value = await notes(); value[pathKey(full)] = note;
    if (Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024) throw new Error('备注库超过大小限制');
    await writeManagedJson(options.notesPath, value, fs);
  }
  async function previewTrash(root: string, relative: string) {
    const { full, stat } = await validateFile(root, relative);
    return { file: full, bytes: stat.size, token: createHash('sha256').update(JSON.stringify([full, stat.size, stat.mtimeMs, stat.ino])).digest('hex') };
  }
  async function trash(root: string, relative: string, expectedToken: string, confirmed: boolean) {
    if (!confirmed || !options.trash) throw new Error('回收站操作未确认或未接入'); await options.assertIdle?.();
    const p = await previewTrash(root, relative); if (p.token !== expectedToken) throw new Error('删除预览已变化');
    await options.trash(p.file); return { trashed: true };
  }
  return { scan, validateFile, hash, metadata, notes, setNote, previewTrash, trash };
}
export type ModelService = ReturnType<typeof createModelService>;
