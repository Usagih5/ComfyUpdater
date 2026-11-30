import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { safePath } from './workspaces.js';
export interface MigrationConflict { path: string; sourceSha256: string; packageSha256: string; action: 'skip-identical' | 'source-preserve-package' }
export interface MigrationPackageIdentity { sha256: string; bytes: number; mtimeMs: number }
export async function hashMigrationFile(file: string): Promise<string> {
  await safePath(file); const st = await fs.lstat(file);
  if (!st.isFile() || st.nlink !== 1) throw new Error('迁移 hash 需要独立普通文件');
  const h = createHash('sha256'), f = await fs.open(file, 'r');
  try { for await (const b of f.createReadStream({ autoClose: false })) h.update(b); } finally { await f.close(); }
  return h.digest('hex');
}
export async function migrationFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string) { await safePath(dir); for (const n of (await fs.readdir(dir)).sort()) { const f = path.join(dir,n), st = await fs.lstat(f); await safePath(f); if (st.isDirectory()) await walk(f); else if (st.isFile() && st.nlink === 1) out.push(path.relative(root,f)); else throw new Error('不支持迁移链接或特殊文件'); } }
  await walk(root); return out;
}
export async function migrationPackageIdentity(root: string, tick?: (file: string) => void): Promise<MigrationPackageIdentity> {
  const st = await fs.lstat(root);
  if (st.isFile()) { tick?.(root); return { sha256: await hashMigrationFile(root), bytes: st.size, mtimeMs: st.mtimeMs }; }
  const h = createHash('sha256'); let bytes = 0;
  for (const f of await migrationFiles(root)) { tick?.(f); const s = await fs.lstat(path.join(root,f)); bytes += s.size; h.update(JSON.stringify([f,s.size,s.mtimeMs,await hashMigrationFile(path.join(root,f))])); }
  return { sha256: h.digest('hex'), bytes, mtimeMs: st.mtimeMs };
}
export async function previewMigrationConflicts(packageRoot: string, items: { source: string; label: string; strategy: string }[], tick?: (file: string) => void): Promise<MigrationConflict[]> {
  const result: MigrationConflict[] = [];
  for (const item of items.filter(i => i.strategy === 'copy')) {
    const st = await fs.lstat(item.source);
    let files: string[];
    if (st.isDirectory()) {
      const packageDir = path.join(packageRoot, item.label);
      try {
        const packageStat = await fs.lstat(packageDir);
        if (!packageStat.isDirectory()) throw new Error('包与源的文件/目录类型冲突: ' + item.label);
        // Enumerate the normally tiny package side, not a 130 GB user tree.
        files = [];
        for (const f of await migrationFiles(packageDir)) {
          try {
            const sourceStat = await fs.lstat(path.join(item.source, f));
            if (!sourceStat.isFile()) throw new Error('包与源的文件/目录类型冲突: ' + path.join(item.label, f));
            files.push(f);
          } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
        }
      } catch (e: any) { if (e.code === 'ENOENT') continue; throw e; }
    } else files = [''];
    for (const f of files) { const relative = path.join(item.label,f), target = path.join(packageRoot,relative); let exists = false;
      try { const s = await fs.lstat(target); if (!s.isFile()) throw new Error('包与源的文件/目录类型冲突: '+relative); exists = true; } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
      if (!exists) continue; tick?.(relative);
      const sourceSha256 = await hashMigrationFile(path.join(item.source,f)), packageSha256 = await hashMigrationFile(target);
      result.push({ path: relative, sourceSha256, packageSha256, action: sourceSha256 === packageSha256 ? 'skip-identical' : 'source-preserve-package' });
    }
  }
  return result;
}
