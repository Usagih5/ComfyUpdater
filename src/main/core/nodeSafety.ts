import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export function safeName(value: string): string {
  if (typeof value !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,119}$/u.test(value) || /[. ]$/.test(value) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(value)) throw new Error('Invalid node name');
  return value;
}
export function contained(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
export async function exists(p: string): Promise<boolean> {
  try { await fs.lstat(p); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; }
}
// Check every ancestor as well as each tree entry; never follow junctions/symlinks.
export async function safePath(p: string): Promise<void> {
  const resolved = path.resolve(p), parsed = path.parse(resolved);
  let cursor = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    if (!await exists(cursor)) break;
    const st = await fs.lstat(cursor);
    if (st.isSymbolicLink()) throw new Error('Links are not supported: ' + cursor);
    if (st.isFile() && st.nlink > 1) throw new Error('Hard links are not supported: ' + cursor);
  }
}
export async function treeDigest(p: string): Promise<{ hash: string; bytes: number }> {
  await safePath(p);
  const hash = createHash('sha256'); let bytes = 0, count = 0;
  async function walk(current: string, relative: string, depth: number) {
    if (++count > 100000 || depth > 64) throw new Error('Node tree exceeds safety limit');
    const st = await fs.lstat(current);
    if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1) || (!st.isFile() && !st.isDirectory())) throw new Error('Unsupported linked/special entry: ' + current);
    hash.update(JSON.stringify([relative, st.isDirectory() ? 'dir' : 'file', st.mode]));
    if (st.isDirectory()) for (const name of (await fs.readdir(current)).sort()) await walk(path.join(current, name), relative + '/' + name, depth + 1);
    else { bytes += st.size; if (bytes > 512 * 1024 * 1024) throw new Error('Node exceeds 512 MiB safety limit'); hash.update(await fs.readFile(current)); }
  }
  await walk(p, '', 0); return { hash: hash.digest('hex'), bytes };
}
export async function copyTree(source: string, target: string): Promise<string> {
  const before = await treeDigest(source); await safePath(target);
  if (await exists(target)) throw new Error('Snapshot target already exists');
  await fs.cp(source, target, { recursive: true, dereference: false, errorOnExist: true, force: false, preserveTimestamps: true });
  if ((await treeDigest(target)).hash !== before.hash || (await treeDigest(source)).hash !== before.hash) throw new Error('Node changed during snapshot');
  return before.hash;
}
// Existing nearest ancestors let us reject cross-device layouts before creating storage.
export async function assertSameVolume(paths: string[], deviceOf: (p: string) => Promise<number> = async p => (await fs.stat(p)).dev): Promise<void> {
  let device: number | undefined;
  for (const input of paths) {
    await safePath(input);
    let p = path.resolve(input);
    while (!await exists(p)) { const parent = path.dirname(p); if (parent === p) throw new Error('Cannot determine storage volume'); p = parent; }
    const current = await deviceOf(p);
    if (device !== undefined && current !== device) throw new Error('Node storage and custom_nodes must be on the same volume');
    device = current;
  }
}
export async function readBoundedJson(p: string, maxBytes: number): Promise<any> {
  await safePath(p);
  const handle = await fs.open(p, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink > 1 || stat.size > maxBytes) throw new Error('Metadata exceeds size limit or is not a regular file: ' + p);
    // Read at most limit + 1 even if a file grows after stat.
    const buffer = Buffer.alloc(maxBytes + 1); let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
      if (!bytesRead) break; total += bytesRead;
    }
    if (total > maxBytes) throw new Error('Metadata exceeds size limit: ' + p);
    return JSON.parse(buffer.subarray(0, total).toString('utf8'));
  } finally { await handle.close(); }
}
export async function boundedEntries(p: string, limit: number): Promise<string[]> {
  await safePath(p); const entries: string[] = [];
  const directory = await fs.opendir(p, { bufferSize: 32 });
  for await (const entry of directory) {
    if (entries.length >= limit) throw new Error('Operation directory exceeds entry limit');
    entries.push(entry.name);
  }
  return entries;
}
export async function atomicJson(p: string, value: unknown): Promise<void> {
  await safePath(p); const tmp = p + '.' + randomUUID() + '.tmp';
  const handle = await fs.open(tmp, 'wx');
  try { await handle.writeFile(JSON.stringify(value, null, 2)); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(tmp, p);
}
