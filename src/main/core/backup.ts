import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync, readFileSync, rmSync, renameSync } from "fs";
import { join, basename } from "path";
import { execFileSync, spawn, ChildProcess } from "child_process";
import { AppSettings, BackupManifest } from "../../shared/types.js";
import { LogFn } from "./env.js";
import { pythonExe } from "./pip.js";

// 当前进行中的备份任务（用于中止时清理）
let activeBackup: { child?: ChildProcess; cwd: string; id: string } | null = null;

// 备份根目录：ComfyUI 根目录的同级 _comfyup_backups
export function backupRoot(rootDir: string): string {
  return join(rootDir, "..", "_comfyup_backups");
}

// 需要排除的数据目录（永不覆盖）
export const EXCLUDE_DIRS = ["models", "output", "input", "custom_nodes", "user", ".git"];

function find7z(): string {
  const candidates = [
    "7z",
    "C:\\Program Files\\7-Zip\\7z.exe",
    "C:\\Program Files (x86)\\7-Zip\\7z.exe",
  ];
  for (const c of candidates) {
    try {
      execFileSync(c, ["--help"], { stdio: "ignore" });
      return c;
    } catch {
      /* try next */
    }
  }
  return "7z";
}

export function manifestPath(rootDir: string): string {
  return join(backupRoot(rootDir), "manifest.json");
}

export function readManifests(rootDir: string): BackupManifest[] {
  const mp = manifestPath(rootDir);
  if (!existsSync(mp)) return [];
  try {
    return JSON.parse(readFileSync(mp, "utf-8")) as BackupManifest[];
  } catch {
    return [];
  }
}

function writeManifests(rootDir: string, list: BackupManifest[]): void {
  const dir = backupRoot(rootDir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(manifestPath(rootDir), JSON.stringify(list, null, 2), "utf-8");
}

function dirSize(dir: string): number {
  let total = 0;
  if (!existsSync(dir)) return 0;
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) total += dirSize(p);
    else total += st.size;
  }
  return total;
}

// 整目录备份：压缩 ComfyUI 代码 + python_embeded，排除数据目录
export async function createBackup(
  settings: AppSettings,
  tag: string,
  commit: string,
  torchVersion: string,
  onLog: LogFn,
  signal?: AbortSignal
): Promise<BackupManifest> {
  const root = backupRoot(settings.rootDir);
  if (!existsSync(root)) mkdirSync(root, { recursive: true });

  const id = `bk_${Date.now()}`;
  const dest = join(root, id);
  if (!existsSync(dest)) mkdirSync(dest, { recursive: true });

  activeBackup = { cwd: dest, id };

  const sevenZip = find7z();
  const srcComfy = join(settings.rootDir, "ComfyUI");
  const srcPy = join(settings.rootDir, "python_embeded");

  // 排除列表：使用 7z 递归通配 -xr!名称，匹配归档内相对路径（绝对路径无法匹配）
  const excludeArgs: string[] = [];
  for (const d of EXCLUDE_DIRS) {
    excludeArgs.push(`-xr!${d}`);
  }

  try {
    // ComfyUI 代码
    if (signal?.aborted) throw new BackupAbortError();
    onLog("info", `备份 ComfyUI 代码 -> ${dest}/ComfyUI.7z`);
    let code = await run7z(sevenZip, "a", [join(dest, "ComfyUI.7z"), srcComfy, ...excludeArgs], onLog, (c) => (activeBackup!.child = c));
    if (signal?.aborted) throw new BackupAbortError();
    if (code !== 0) throw new Error("ComfyUI 备份失败");

    // python_embeded（site-packages 即依赖环境）
    if (signal?.aborted) throw new BackupAbortError();
    onLog("info", `备份 python 依赖 -> ${dest}/python_embeded.7z`);
    code = await run7z(sevenZip, "a", [join(dest, "python_embeded.7z"), srcPy], onLog, (c) => (activeBackup!.child = c));
    if (signal?.aborted) throw new BackupAbortError();
    if (code !== 0) throw new Error("python 依赖备份失败");

    // pip 快照
    const snapshotFile = join(dest, "pip_freeze.txt");
    try {
      const out = execFileSync(pythonExe(settings), ["-m", "pip", "freeze"], {
        cwd: settings.rootDir,
        env: process.env,
      }).toString();
      writeFileSync(snapshotFile, out, "utf-8");
    } catch (e: any) {
      onLog("warn", `pip freeze 快照失败: ${e?.message || e}`);
    }
    if (signal?.aborted) throw new BackupAbortError();

    const manifest: BackupManifest = {
      id,
      createdAt: new Date().toISOString(),
      comfyuiTag: tag,
      comfyuiCommit: commit,
      torchVersion,
      pipSnapshotPath: "pip_freeze.txt",
      sizeBytes: dirSize(dest),
      type: "full",
    };

    const list = readManifests(settings.rootDir);
    list.unshift(manifest);
    writeManifests(settings.rootDir, list);
    onLog("info", `备份完成: ${id}`);
    return manifest;
  } catch (e: any) {
    if (e instanceof BackupAbortError) {
      onLog("warn", "备份已中止，删除未完成部分...");
      cleanupActiveBackup();
      throw e;
    }
    // 其他错误也清理半成品目录
    onLog("error", `备份失败，清理半成品: ${e?.message || e}`);
    cleanupActiveBackup();
    throw e;
  } finally {
    activeBackup = null;
  }
}

// 中止当前备份
export function cancelBackup(): void {
  if (activeBackup?.child) {
    try {
      activeBackup.child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
}

// 删除进行中的备份临时目录
function cleanupActiveBackup(): void {
  if (!activeBackup) return;
  const { cwd, id } = activeBackup;
  try {
    if (existsSync(cwd)) rmSync(cwd, { recursive: true, force: true });
    // manifest 在备份完成时才写入，中止时不会有该 id 记录，无需清理清单
    void id;
  } catch {
    /* ignore */
  }
}

class BackupAbortError extends Error {
  constructor() {
    super("backup aborted");
    this.name = "BackupAbortError";
  }
}

// 还原整目录备份（不覆盖数据目录）
export async function restoreBackup(
  settings: AppSettings,
  backupId: string,
  onLog: LogFn
): Promise<void> {
  const dest = join(backupRoot(settings.rootDir), backupId);
  if (!existsSync(dest)) throw new Error("备份不存在");

  const sevenZip = find7z();
  const comfyArc = join(dest, "ComfyUI.7z");
  const pyArc = join(dest, "python_embeded.7z");

  // 还原 ComfyUI 代码（归档根即为 ComfyUI，需解压到 rootDir 而非 rootDir/ComfyUI，否则会嵌套一层）
  if (existsSync(comfyArc)) {
    onLog("info", "还原 ComfyUI 代码...");
    const code = await run7z(sevenZip, "x", [comfyArc, `-o${settings.rootDir}`, "-y"], onLog);
    if (code !== 0) throw new Error("ComfyUI 还原失败");
  }
  // 还原 python 依赖（归档根为 python_embeded，解压到 rootDir）
  if (existsSync(pyArc)) {
    onLog("info", "还原 python 依赖...");
    const code = await run7z(sevenZip, "x", [pyArc, `-o${settings.rootDir}`, "-y"], onLog);
    if (code !== 0) throw new Error("python 依赖还原失败");
  }
  onLog("info", "整目录还原完成");
}

export async function deleteBackup(rootDir: string, backupId: string): Promise<void> {
  const dir = join(backupRoot(rootDir), backupId);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  const list = readManifests(rootDir).filter((m) => m.id !== backupId);
  writeManifests(rootDir, list);
}

function run7z(sevenZip: string, cmd: string, args: string[], onLog: LogFn, onSpawn?: (child: ChildProcess) => void): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(sevenZip, [cmd, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    onSpawn?.(child);
    child.stdout?.on("data", (d: Buffer) => {
      const t = d.toString().trim();
      if (t) onLog("info", t);
    });
    child.stderr?.on("data", (d: Buffer) => {
      const t = d.toString().trim();
      if (t) onLog("error", t);
    });
    child.on("close", (code: number) => resolve(code ?? -1));
  });
}
