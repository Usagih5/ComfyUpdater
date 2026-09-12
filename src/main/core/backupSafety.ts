import { lstatSync, readdirSync, existsSync, mkdtempSync, mkdirSync, cpSync, renameSync, rmSync } from "fs";
import { resolve, parse, join, dirname } from "path";
import { execFile } from "child_process";
import { BackupManifest, RestoreResult } from "../../shared/types.js";
import { createHash } from "crypto";
import { createReadStream, promises as fs } from "fs";
import { LogFn } from "./env.js";

import { DirectoryTransaction } from "./directoryTransaction.js";

const DATA = ["models", "output", "input", "custom_nodes", "user"];
// fs.cp in Node 20/Electron supplies namespaced Windows paths to its filter.
// Strip only filesystem drive/UNC prefixes; POSIX paths remain case-sensitive.
export function comparablePath(path: string): string {
  if (process.platform !== "win32") return resolve(path);
  const normal = path.replace(/\//g, "\\")
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\(?=[a-z]:\\)/i, "");
  return resolve(normal).toLowerCase();
}
export function isProtectedDataPath(repo: string, path: string): boolean {
  const candidate = comparablePath(path);
  return DATA.some((name) => candidate === comparablePath(join(repo, name)));
}
export function safePath(path: string): void {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split(/[\\/]+/).filter(Boolean)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error(`拒绝链接路径: ${current}`);
    } catch (e: any) { if (e.code !== "ENOENT") throw e; }
  }
}
export function safeTree(path: string): void {
  safePath(path);
  const st = lstatSync(path);
  if (st.isDirectory()) for (const name of readdirSync(path)) safeTree(join(path, name));
  else if (!st.isFile()) throw new Error(`拒绝特殊文件: ${path}`);
}
export function validId(id: unknown): id is string {
  return typeof id === "string" && /^bk_[0-9]+(?:_[a-zA-Z0-9_-]+)?$/.test(id);
}
export function validManifest(m: any): m is BackupManifest {
  return m && (m.formatVersion === undefined || m.formatVersion === 2) &&
    (m.formatVersion !== 2 || (typeof m.environmentId === "string" && /^[a-f0-9]{64}$/.test(m.environmentId) && m.components?.code === true && m.components.python === (m.type === "full") && (m.type !== "full" || ["ComfyUI.7z", "python_embeded.7z"].every(n => /^[a-f0-9]{64}$/.test(m.checksums?.[n]))))) && validId(m.id) && (m.type === undefined || m.type === "full" || m.type === "git-only") &&
    typeof m.createdAt === "string" && Number.isFinite(Date.parse(m.createdAt)) &&
    typeof m.comfyuiTag === "string" && typeof m.comfyuiCommit === "string" &&
    typeof m.torchVersion === "string" && typeof m.pipSnapshotPath === "string" &&
    Number.isFinite(m.sizeBytes) && m.sizeBytes >= 0;
}
export function safeBackupDir(root: string, id: string): string {
  if (!validId(id)) throw new Error("非法备份 ID");
  const dir = resolve(root, id);
  if (comparablePath(dirname(dir)) !== comparablePath(root)) throw new Error("备份路径越界");
  safePath(dir);
  return dir;
}
function command(file: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, windowsHide: true, timeout: 10 * 60_000, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => err ? reject(err) : resolve(String(stdout)));
  });
}
export async function validateArchive(sevenZip: string, arc: string, root: string): Promise<void> {
  safePath(arc);
  if (!existsSync(arc) || !lstatSync(arc).isFile()) throw new Error(`必需归档缺失: ${arc}`);
  await command(sevenZip, ["t", arc, "-y"]);
  const listing = await command(sevenZip, ["l", arc, "-slt", "-ba", "-sccUTF-8"]);
  let count = 0, entryPoint = false;
  for (const block of listing.split(/\r?\n\r?\n/)) {
    const match = block.match(/^Path = (.+)$/m);
    if (!match) continue;
    const parts = match[1].replace(/\r$/, "").split(/[\\/]/);
    if (parts[0] !== root || parts.some((p) => !p || p === "." || p === ".." ||
        /[<>:"|?*\x00-\x1f]/.test(p) || /[. ]$/.test(p) ||
        /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p)) ||
        (root === "ComfyUI" && parts[1] && [...DATA, ".git"].includes(parts[1].toLowerCase())) ||
        /^(Symbolic Link|Hard Link) = /m.test(block) || /^Attributes = .*([lL]|Reparse)/m.test(block)) {
      throw new Error(`归档条目不安全: ${match[1]}`);
    }
    if (parts.length === 2 && parts[1] === (root === 'ComfyUI' ? 'main.py' : 'python.exe') && !/^Folder = \+/m.test(block) && !/^Attributes = D/m.test(block)) entryPoint = true;
    count++;
  }
  if (!entryPoint) throw new Error('归档缺少普通入口文件');
  if (!count) throw new Error(`归档没有有效条目: ${arc}`);
}

// 在独立副本上 checkout，然后覆盖备份工作区；任何 Git 写操作都不触碰数据目录。
export async function restoreValidated(root: string, dest: string, manifest: BackupManifest, sevenZip: string, onLog: LogFn): Promise<RestoreResult> {
  const repo = join(root, "ComfyUI"), py = join(root, "python_embeded");
  for (const name of readdirSync(root)) {
    if (name.startsWith(".comfyup-restore-") && existsSync(join(root, name, "transaction-active"))) {
      const marker = join(root, name, "transaction-active");
      safeTree(join(root, name));
      DirectoryTransaction.open(root, marker).rollback();
      renameSync(marker, join(root, name, "transaction-rolled-back"));
      onLog("warn", `中断事务已回退，原暂存数据保留: ${join(root, name)}`);
    }
  }
  safeTree(repo);
  if (existsSync(py)) safeTree(py);
  const full = manifest.type !== "git-only";
  if (full) {
    if (manifest.formatVersion === 2) for (const name of ["ComfyUI.7z", "python_embeded.7z"]) {
      safePath(join(dest, name));
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(join(dest, name))) hash.update(chunk);
      if (hash.digest("hex") !== manifest.checksums?.[name]) throw new Error(`归档校验失败: ${name}`);
    }
    await validateArchive(sevenZip, join(dest, "ComfyUI.7z"), "ComfyUI");
    await validateArchive(sevenZip, join(dest, "python_embeded.7z"), "python_embeded");
  }
  const commit = manifest.comfyuiCommit;
  const hasGit = existsSync(join(repo, ".git"));
  if ((!full || hasGit) && !/^[0-9a-f]{40}$/i.test(commit)) throw new Error("备份未记录有效 commit，无法安全还原");
  if (hasGit) {
    if (!lstatSync(join(repo, ".git")).isDirectory() || existsSync(join(repo, ".git", "objects", "info", "alternates"))) throw new Error("不支持外置 Git 元数据");
    await command("git", ["cat-file", "-e", `${commit}^{commit}`], repo);
    for (const args of [["ls-files", "-z"], ["ls-tree", "-r", "--name-only", "-z", commit]]) {
      const paths = (await command("git", args, repo)).split("\0");
      if (paths.some((p) => [...DATA, ".git"].includes(p.split("/")[0].toLowerCase()))) throw new Error("Git 跟踪了受保护数据目录，拒绝还原；目标未修改");
    }
  } else if (!full) throw new Error("轻量还原需要 Git 仓库");
  safePath(root);
  const disk = await fs.statfs(root);
  // Staging copies code (including Git), and expands both archives while retaining live directories.
  const required = await treeBytes(repo, repo) + (full ? await treeBytes(py) + manifest.sizeBytes * 4 : 0);
  if (disk.bavail * disk.bsize < required) throw new Error("恢复磁盘空间不足，目标未修改");
  const stage = mkdtempSync(join(root, ".comfyup-restore-"));
  const nextRepo = join(stage, "ComfyUI"), oldRepo = join(stage, "previous-ComfyUI"), oldPy = join(stage, "previous-python_embeded");
  let transaction: DirectoryTransaction | undefined;
  let keep = false, committed = false;
  try {
    cpSync(repo, nextRepo, { recursive: true, filter: (src) => !isProtectedDataPath(repo, src) });
    if (hasGit) {
      const hooks = join(stage, "empty-hooks"); mkdirSync(hooks);
      // core.worktree could otherwise redirect checkout back into the original worktree.
      await command("git", ["-c", `core.worktree=${nextRepo}`, "-c", `core.hooksPath=${hooks}`, "checkout", "--force", "--detach", commit], nextRepo);
    }
    if (full) {
      const extracted = join(stage, "extracted"); mkdirSync(extracted);
      for (const name of ["ComfyUI", "python_embeded"]) await command(sevenZip, ["x", join(dest, `${name}.7z`), `-o${extracted}`, "-y"]);
      safeTree(extracted);
      if (!existsSync(join(extracted, "ComfyUI", "main.py")) || !existsSync(join(extracted, "python_embeded", "python.exe"))) throw new Error("归档内容不完整");
      cpSync(join(extracted, "ComfyUI"), nextRepo, { recursive: true });
    }
    safeTree(stage);
    // Reject every staged data entry before changing either live target. Never
    // delete a conflicting destination to make rename succeed (even if empty).
    for (const name of readdirSync(nextRepo)) {
      if (isProtectedDataPath(nextRepo, join(nextRepo, name))) throw new Error(`还原数据目标冲突，目标未修改: ${name}`);
    }
    transaction = DirectoryTransaction.create(root, join(stage, "transaction-active"));
    transaction.move(repo, oldRepo);
    for (const name of DATA) if (existsSync(join(oldRepo, name))) {
      transaction.move(join(oldRepo, name), join(nextRepo, name));
    }
    transaction.move(nextRepo, repo);
    if (full) {
      if (existsSync(py)) transaction.move(py, oldPy);
      transaction.move(join(stage, "extracted", "python_embeded"), py);
    }
    if (full) await command(join(py, "python.exe"), ["--version"], root);
    renameSync(join(stage, "transaction-active"), join(stage, "transaction-committed"));
    committed = true; keep = true;
    onLog("warn", `还原前代码工作区（含未提交改动）保留在: ${oldRepo}`);
    for (const name of readdirSync(stage)) {
      if (name === "previous-ComfyUI") continue;
      const path = join(stage, name); safeTree(path); rmSync(path, { recursive: true, force: true });
    }
    onLog("progress", "100|还原完成");
    const message = full ? "代码与 Python 归档已恢复；节点、模型及用户数据不在恢复范围" : "代码回退点已恢复；Python 依赖未修改";
    onLog("info", message);
    return { code: "ok", python: full ? "ok" : "skipped", plugins: "skipped", config: "skipped", success: true, message, errors: [] };
  } catch (e: any) {
    if (committed) throw new Error(`还原已完成，但临时内容清理失败，请检查 ${stage}: ${e.message}`);
    try {
      transaction?.rollback();
    } catch (rollback: any) {
      keep = true;
      throw new Error(`还原部分完成且回退失败，请保留 ${stage}: ${rollback.message}; 原因: ${e.message}`);
    }
    throw new Error(`还原失败，目标已回退: ${e.message}`);
  } finally {
    if (!keep) { safeTree(stage); rmSync(stage, { recursive: true, force: true }); }
  }
}

async function treeBytes(path: string, repo?: string): Promise<number> {
  if (repo && isProtectedDataPath(repo, path)) return 0;
  if (!existsSync(path)) return 0;
  const st = await fs.lstat(path);
  if (!st.isDirectory()) return st.size;
  let bytes = 0;
  for (const name of await fs.readdir(path)) bytes += await treeBytes(join(path, name), repo);
  return bytes;
}
