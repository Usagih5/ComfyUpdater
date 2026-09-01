import { existsSync, mkdirSync, promises as fsPromises, writeFileSync, readFileSync, rmSync, renameSync, copyFileSync } from "fs";
import { join, basename } from "path";
import { execFile, spawn, ChildProcess } from "child_process";
import { AppSettings, BackupManifest } from "../../shared/types.js";
import { LogFn } from "./env.js";
import { pythonExe } from "./pip.js";
import * as git from "./git.js";

// 当前进行中的备份任务（用于中止时清理）
let activeBackup: { child?: ChildProcess; cwd: string; id: string } | null = null;

// 备份根目录：ComfyUI 根目录的同级 _comfyup_backups
export function backupRoot(rootDir: string): string {
  return join(rootDir, "..", "_comfyup_backups");
}

// 需要排除的数据目录（永不覆盖）
export const EXCLUDE_DIRS = ["models", "output", "input", "custom_nodes", "user", ".git"];

// 探测 7z 可执行文件（异步，避免 execFileSync 阻塞主进程事件循环）
async function find7z(): Promise<string> {
  const candidates = [
    "7z",
    "C:\\Program Files\\7-Zip\\7z.exe",
    "C:\\Program Files (x86)\\7-Zip\\7z.exe",
  ];
  for (const c of candidates) {
    const ok = await new Promise<boolean>((resolve) => {
      try {
        const child = spawn(c, ["--help"], { stdio: "ignore", windowsHide: true });
        child.on("error", () => resolve(false));
        child.on("close", (code) => resolve(code === 0));
      } catch {
        resolve(false);
      }
    });
    if (ok) return c;
  }
  return "7z";
}

export function manifestPath(rootDir: string): string {
  return join(backupRoot(rootDir), "manifest.json");
}

// 单个 manifest 文件解析；文件不存在或损坏返回 null（调用方决定如何兜底）
function parseManifestFile(p: string): BackupManifest[] | null {
  try {
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, "utf-8")) as BackupManifest[];
  } catch {
    return null;
  }
}

export function readManifests(rootDir: string): BackupManifest[] {
  const mp = manifestPath(rootDir);
  const main = parseManifestFile(mp);
  if (main) return main;
  // 主文件损坏时回退到上一次成功写入的 .bak，列表与还原仍可用
  const bak = parseManifestFile(mp + ".bak");
  return bak || [];
}

// 主 manifest 是否不健康：文件存在但解析失败，或整个文件丢失（只剩 .bak）。
// .bak 永远滞后一次写入：若允许在主文件不健康时做孤儿清理，
// 最新一次备份会被过期的 .bak 判成「孤儿」而误删——因此孤儿清理
// 只允许在主 manifest 完整健康时进行。
export function isMainManifestBroken(rootDir: string): boolean {
  const mp = manifestPath(rootDir);
  if (!existsSync(mp)) return true;
  return parseManifestFile(mp) === null;
}

// manifest 是否处于「主/备都读不出来」的彻底损坏态（连显示与还原都失去依据）
export function isManifestCorrupt(rootDir: string): boolean {
  const mp = manifestPath(rootDir);
  if (!existsSync(mp)) return false; // 尚无 manifest 不算损坏
  if (parseManifestFile(mp)) return false;
  return !parseManifestFile(mp + ".bak");
}

function writeManifests(rootDir: string, list: BackupManifest[]): void {
  const dir = backupRoot(rootDir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // 原子写：先写 .tmp 再 rename，写一半崩溃/断电不会留下损坏的 manifest；
  // rename 前把当前文件留作 .bak，供损坏后回退。
  const mp = manifestPath(rootDir);
  const tmp = mp + ".tmp";
  writeFileSync(tmp, JSON.stringify(list, null, 2), "utf-8");
  try {
    if (existsSync(mp)) copyFileSync(mp, mp + ".bak");
  } catch {
    /* .bak 写不了不影响主流程 */
  }
  renameSync(tmp, mp);
}

// 递归统计目录大小（异步版本）。
// 原实现用 readdirSync + statSync 同步递归，几万文件会长时间冻结主进程事件循环
// （表现为界面卡死、日志不刷新）；改为异步可在统计期间让出事件循环。
async function dirSize(dir: string): Promise<number> {
  let total = 0;
  if (!existsSync(dir)) return 0;
  let entries: import("fs").Dirent[];
  try {
    entries = await fsPromises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const p = join(dir, entry.name);
    try {
      if (entry.isDirectory()) {
        total += await dirSize(p);
      } else {
        const st = await fsPromises.stat(p);
        total += st.size;
      }
    } catch {
      /* 跳过无权限/已删除的条目 */
    }
  }
  return total;
}

// 统计目录大小，但排除指定子目录（用于预检时展示"实际会进入备份"的体积）。
async function dirSizeExcluding(dir: string, excludeNames: string[]): Promise<number> {
  let total = 0;
  if (!existsSync(dir)) return 0;
  let entries: import("fs").Dirent[];
  try {
    entries = await fsPromises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && excludeNames.includes(entry.name)) continue;
    const p = join(dir, entry.name);
    try {
      if (entry.isDirectory()) {
        total += await dirSizeExcluding(p, excludeNames);
      } else {
        const st = await fsPromises.stat(p);
        total += st.size;
      }
    } catch {
      /* 跳过无权限/已删除的条目 */
    }
  }
  return total;
}

// 目标目录所在盘的剩余字节；statfs 不可用时返回 null（跳过预检，不阻断备份）
async function freeDiskBytes(targetDir: string): Promise<number | null> {
  try {
    const st = await fsPromises.statfs(targetDir);
    return st.bavail * st.bsize;
  } catch {
    return null;
  }
}

function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MB`;
  return `${(n / 1024).toFixed(0)} KB`;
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

  const sevenZip = await find7z();
  const srcComfy = join(settings.rootDir, "ComfyUI");
  const srcPy = join(settings.rootDir, "python_embeded");

  // 排除列表：必须「锚定到归档根目录」，不能用 -xr! 递归通配。
  //
  // 【为什么 -xr! 是错的（实测确认的 BUG）】
  // -xr!models 会匹配归档内「任意层级」名为 models 的目录。ComfyUI 源码里恰好有：
  //     comfy/ldm/models/autoencoder.py          （VAE 核心加载代码）
  //     comfy_api/input/{__init__,basic_types,video_types}.py  （API 核心类型定义）
  // 于是 -xr!models / -xr!input 会把这些【代码文件】连同数据目录一起排除掉，
  // 备份出来的 ComfyUI 代码是不完整的；一旦升级后新版删改了这些文件，
  // 还原就再也拿不回来（归档里根本没有），表现为还原后 ComfyUI 起不来。
  //
  // 【为什么可以锚定】实测确认：即便传入绝对路径，7z 归档内也只保留最后一层目录名，
  // 因此归档根恒为 "ComfyUI"。用 -x!ComfyUI\<dir>（非递归）即可精确排除顶层数据目录，
  // 同时完整保留深层的同名代码目录。
  const arcRoot = basename(srcComfy);
  const excludeArgs: string[] = [];
  for (const d of EXCLUDE_DIRS) {
    excludeArgs.push(`-x!${arcRoot}\\${d}`);
  }

  // 报告进度的辅助方法：text 约定为 "百分比|阶段描述"
  const progress = (percent: number, label: string) => {
    onLog("progress", `${Math.max(0, Math.min(100, Math.round(percent)))}|${label}`);
  };

  try {
    progress(0, "准备备份");

    // ComfyUI 代码是备份的主体，缺失时直接明确报错（比 7z 的原始退出码更易定位）
    if (!existsSync(srcComfy)) {
      throw new Error(`未找到 ComfyUI 目录: ${srcComfy}`);
    }

    // 磁盘空间预检：整目录备份要把源目录完整复制一份，空间不足时
    // 7z 会写到一半才失败，白白浪费十几分钟还留下半成品。
    // 注意：预检要区分"源目录总大小（含用户数据）"和"实际会进入备份的大小"，
    // 否则模型/出图等数据目录会让用户误以为需要几十 GB 空间。
    if (signal?.aborted) throw new BackupAbortError();
    progress(2, "预检磁盘空间");
    const freeBytes = await freeDiskBytes(root);
    if (freeBytes !== null) {
      const totalBytes =
        (await dirSize(srcComfy)) + (existsSync(srcPy) ? await dirSize(srcPy) : 0);
      const backupBytes =
        (await dirSizeExcluding(srcComfy, EXCLUDE_DIRS)) +
        (existsSync(srcPy) ? await dirSize(srcPy) : 0);
      onLog(
        "info",
        `预检：文件总大小 ${fmtBytes(totalBytes)}（含模型/出图等数据），实际备份约 ${fmtBytes(backupBytes)}，备份盘剩余 ${fmtBytes(freeBytes)}`
      );
      if (freeBytes < backupBytes) {
        throw new Error(
          `磁盘空间不足：备份需要约 ${fmtBytes(backupBytes)}，${root} 所在盘仅剩 ${fmtBytes(freeBytes)}`
        );
      }
      if (freeBytes < backupBytes * 1.3) {
        onLog("warn", "磁盘剩余空间偏紧（不足需求的 1.3 倍），建议先清理旧备份");
      }
    } else {
      onLog("warn", "无法获取备份盘剩余空间，跳过磁盘预检");
    }

    // ComfyUI 代码（阶段权重 0~30%）
    // 纯源码，压缩率高，值得用 -mx3（快速压缩）；同时排除 __pycache__ 与 .pyc 缓存。
    if (signal?.aborted) throw new BackupAbortError();
    onLog("info", `备份 ComfyUI 代码 -> ${dest}/ComfyUI.7z`);
    let code = await run7z(
      sevenZip,
      "a",
      [
        join(dest, "ComfyUI.7z"),
        srcComfy,
        "-mx3",
        "-bsp1",
        ...excludeArgs,
        "-xr!__pycache__",
        "-xr!*.pyc",
      ],
      onLog,
      (c) => (activeBackup!.child = c),
      (p) => progress(p * 0.3, "备份 ComfyUI 代码")
    );
    if (signal?.aborted) throw new BackupAbortError();
    if (code !== 0) throw new Error("ComfyUI 备份失败");

    // python 依赖（阶段权重 30~95%）
    // 【关键优化】site-packages 绝大部分是 torch/CUDA 的 .dll/.pyd/.lib —— 已压缩或不可压缩的
    // 二进制。用默认 -mx5(LZMA2) 压它们只能跑 1~5MB/s 且几乎零压缩收益，是备份耗时十几分钟的元凶。
    // 改用 -mx0（仅存储，不压缩）：速度接近磁盘顺序写（数百 MB/s），体积几乎不变。
    if (signal?.aborted) throw new BackupAbortError();
    if (!existsSync(srcPy)) {
      // 目录不存在时 7z 会以非 0 退出，若直接判失败会导致整目录备份中断。
      // 这里降级为跳过：备份仍产出 ComfyUI 代码，还原时按归档缺失处理。
      onLog("warn", `未找到 ${srcPy}，跳过 python 依赖备份（还原时也将跳过该部分）`);
      progress(95, "跳过 python 依赖");
    } else {
      progress(30, "备份 python 依赖");
      onLog("info", `备份 python 依赖（存储模式，不压缩以提速） -> ${dest}/python_embeded.7z`);
      code = await run7z(
        sevenZip,
        "a",
        [
          join(dest, "python_embeded.7z"),
          srcPy,
          "-mx0",
          "-bsp1",
          "-xr!__pycache__",
          "-xr!*.pyc",
        ],
        onLog,
        (c) => (activeBackup!.child = c),
        (p) => progress(30 + p * 0.65, "备份 python 依赖")
      );
      if (signal?.aborted) throw new BackupAbortError();
      if (code !== 0) throw new Error("python 依赖备份失败");
    }

    // pip 快照（阶段权重 95~100%）
    const snapshotFile = join(dest, "pip_freeze.txt");
    progress(95, "记录依赖快照");
    try {
      const out = await new Promise<string>((resolve, reject) => {
        execFile(
          pythonExe(settings),
          ["-m", "pip", "freeze"],
          { cwd: settings.rootDir, env: process.env, windowsHide: true, timeout: 60_000 },
          (err, stdout) => (err ? reject(err) : resolve(String(stdout || "")))
        );
      });
      writeFileSync(snapshotFile, out, "utf-8");
    } catch (e: any) {
      onLog("warn", `pip freeze 快照失败: ${e?.message || e}`);
    }
    if (signal?.aborted) throw new BackupAbortError();

    progress(97, "统计备份大小");
    const sizeBytes = await dirSize(dest);

    const manifest: BackupManifest = {
      id,
      createdAt: new Date().toISOString(),
      comfyuiTag: tag,
      comfyuiCommit: commit,
      torchVersion,
      pipSnapshotPath: "pip_freeze.txt",
      sizeBytes,
      type: "full",
    };

    const list = readManifests(settings.rootDir);
    list.unshift(manifest);
    writeManifests(settings.rootDir, list);
    progress(100, "备份完成");
    onLog("info", `备份完成: ${id}`);
    return manifest;
  } catch (e: any) {
    if (e instanceof BackupAbortError) {
      onLog("warn", "备份已中止，删除未完成部分...");
      if (cleanupActiveBackup(onLog)) {
        onLog("info", "备份半成品已清理");
      }
      throw e;
    }
    // 其他错误也清理半成品目录
    onLog("error", `备份失败，清理半成品: ${e?.message || e}`);
    if (cleanupActiveBackup(onLog)) {
      onLog("info", "备份半成品已清理");
    }
    throw e;
  } finally {
    activeBackup = null;
  }
}

// 轻量备份（git-only）：只登记版本与 commit，不拷贝任何文件。
// 此前「轻量模式」只是打一行日志、不产生任何备份记录，导致轻量升级失败后
// 完全无法回滚。现在它会落一条 type:"git-only" 的清单，还原时通过
// git checkout 回到记录的 commit 即可恢复升级前的代码状态。
export function createGitOnlyBackup(
  settings: AppSettings,
  tag: string,
  commit: string,
  torchVersion: string
): string {
  const root = backupRoot(settings.rootDir);
  if (!existsSync(root)) mkdirSync(root, { recursive: true });

  const id = `bk_${Date.now()}`;
  const dest = join(root, id);
  if (!existsSync(dest)) mkdirSync(dest, { recursive: true });

  const manifest: BackupManifest = {
    id,
    createdAt: new Date().toISOString(),
    comfyuiTag: tag,
    comfyuiCommit: commit,
    torchVersion,
    pipSnapshotPath: "",
    sizeBytes: 0,
    type: "git-only",
  };

  const list = readManifests(settings.rootDir);
  list.unshift(manifest);
  writeManifests(settings.rootDir, list);
  return id;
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

// 删除进行中的备份临时目录。
// 返回是否删除成功 —— 失败（7z 子进程尚未完全退出、文件被占用）时
// 半成品目录会留在磁盘上，必须如实告知用户，否则他会以为已经清干净了。
function cleanupActiveBackup(onLog?: LogFn): boolean {
  if (!activeBackup) return true;
  const { cwd, id } = activeBackup;
  try {
    if (existsSync(cwd)) rmSync(cwd, { recursive: true, force: true });
    // manifest 在备份完成时才写入，中止时不会有该 id 记录，无需清理清单
    void id;
    return !existsSync(cwd);
  } catch (e: any) {
    onLog?.(
      "warn",
      `半成品目录删除失败（可能仍被占用）: ${cwd}\n` +
        `  该目录不会出现在备份列表中，可在备份页用「清理残留」删除，或稍后重试。`
    );
    return false;
  }
}

// 导出以便调用方（handlers.ts）区分「用户主动中止」与「真实失败」，
// 两者需要的兜底处理不同：中止时代码尚未改动，不应触发 git 回滚。
export class BackupAbortError extends Error {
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

  // 轻量备份不含文件产物，靠 git 回到记录的 commit 完成还原
  const manifest = readManifests(settings.rootDir).find((m) => m.id === backupId);
  if (manifest?.type === "git-only") {
    if (!manifest.comfyuiCommit) {
      throw new Error("该轻量备份未记录 commit，无法还原");
    }
    onLog("info", `轻量备份：切换回 ${manifest.comfyuiTag} (${manifest.comfyuiCommit.slice(0, 8)}) ...`);
    await git.checkoutRef(settings, manifest.comfyuiCommit, onLog);
    onLog("warn", "轻量备份只还原代码，Python 依赖需手动处理（可用 pip 快照重装）");
    onLog("info", "轻量还原完成");
    return;
  }

  const sevenZip = await find7z();
  const comfyArc = join(dest, "ComfyUI.7z");
  const pyArc = join(dest, "python_embeded.7z");

  const progress = (percent: number, label: string) => {
    onLog("progress", `${Math.max(0, Math.min(100, Math.round(percent)))}|${label}`);
  };

  progress(0, "准备还原");

  // 还原 ComfyUI 代码（归档根即为 ComfyUI，需解压到 rootDir 而非 rootDir/ComfyUI，否则会嵌套一层）
  if (existsSync(comfyArc)) {
    onLog("info", "还原 ComfyUI 代码...");
    const code = await run7z(
      sevenZip,
      "x",
      [comfyArc, `-o${settings.rootDir}`, "-y", "-bsp1"],
      onLog,
      undefined,
      (p) => progress(p * 0.3, "还原 ComfyUI 代码")
    );
    if (code !== 0) throw new Error("ComfyUI 还原失败");
  }
  // 还原 python 依赖（归档根为 python_embeded，解压到 rootDir）
  if (existsSync(pyArc)) {
    progress(30, "还原 python 依赖");
    onLog("info", "还原 python 依赖...");
    const code = await run7z(
      sevenZip,
      "x",
      [pyArc, `-o${settings.rootDir}`, "-y", "-bsp1"],
      onLog,
      undefined,
      (p) => progress(30 + p * 0.7, "还原 python 依赖")
    );
    if (code !== 0) throw new Error("python 依赖还原失败");
  }

  // 解压只能「覆盖」文件，无法删除备份之后新增的文件，也不会移动 git HEAD。
  // 实测后果有三：
  //   1) 新版独有的文件残留，还原结果是「旧版 + 新版残留」的混合体；
  //   2) 磁盘是旧版代码而 git 索引仍是新版，git status 一片脏；
  //   3) 之后若再升级，switchTo 的 stash 会把刚还原的内容压进 stash 栈再切走，
  //      等于「还原了个寂寞」——还原结果被静默丢弃。
  // 因此解压后把代码切回备份时记录的 commit：由 git 删除残留文件并对齐索引。
  // 这里不 clean，以保留用户自行放置的未跟踪文件。
  await alignGitToBackupCommit(settings, manifest, onLog);

  progress(100, "还原完成");
  onLog("info", "整目录还原完成");
}

// 把工作区代码切回备份记录的 commit，使 git 索引与磁盘文件重新对齐。
// 失败一律降级为 warn —— 文件本身已还原成功，只是版本信息不同步。
async function alignGitToBackupCommit(
  settings: AppSettings,
  manifest: BackupManifest | undefined,
  onLog: LogFn
): Promise<void> {
  const commit = manifest?.comfyuiCommit;
  // 无 git 的环境（如 zip 版未初始化仓库）记录的是 "unknown"，跳过即可
  if (!commit || !/^[0-9a-f]{40}$/i.test(commit)) {
    onLog("warn", "该备份未记录有效 commit，跳过 git 版本对齐（新版残留文件需手动清理）");
    return;
  }
  try {
    onLog("info", `对齐 git 版本到备份时记录的 ${commit.slice(0, 8)} ...`);
    await git.checkoutRef(settings, commit, onLog);
  } catch (e: any) {
    // commit 不在仓库中（如重装过环境）时降级，不阻断还原结果
    onLog("warn", `git 版本对齐失败，文件已还原但版本信息未同步: ${e?.message || e}`);
  }
}

export async function deleteBackup(rootDir: string, backupId: string): Promise<void> {
  const dir = join(backupRoot(rootDir), backupId);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  const list = readManifests(rootDir).filter((m) => m.id !== backupId);
  writeManifests(rootDir, list);
}

// 扫描「孤儿备份」：磁盘上有 bk_ 目录、但 manifest 里没有登记。
//
// 成因：备份是先拷贝文件、最后才写 manifest。一旦中途被杀（进程崩溃、
// 强退、dev 模式的 HMR 重置），半成品目录就留在磁盘上。
// 它不出现在备份列表里，deleteBackup 也删不掉（依赖 manifest 过滤），
// 于是白白占着空间 —— 只能靠这里扫描出来。
//
// 只读不删，供 UI 先展示再让用户确认。
export async function listOrphanBackups(
  rootDir: string
): Promise<{ id: string; sizeBytes: number }[]> {
  const root = backupRoot(rootDir);
  if (!existsSync(root)) return [];

  // 主 manifest 不健康（损坏或缺失）时禁止扫描：.bak 滞后一次写入，
  // 此刻最新的正常备份也会被过期清单判成「孤儿」，清理就是误删。
  if (isMainManifestBroken(rootDir)) return [];

  const known = new Set(readManifests(rootDir).map((m) => m.id));
  const out: { id: string; sizeBytes: number }[] = [];

  let entries;
  try {
    entries = await fsPromises.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const e of entries) {
    // 三重保险，避免误删：必须是目录、必须是 bk_ 前缀、必须不在 manifest 中
    if (!e.isDirectory()) continue;
    if (!e.name.startsWith("bk_")) continue;
    if (known.has(e.name)) continue;
    out.push({ id: e.name, sizeBytes: await dirSize(join(root, e.name)) });
  }
  return out;
}

// 清理孤儿备份目录。只删 listOrphanBackups 扫出来的目标。
export async function cleanOrphanBackups(
  rootDir: string
): Promise<{ cleaned: number; freedBytes: number }> {
  const orphans = await listOrphanBackups(rootDir);
  let cleaned = 0;
  let freedBytes = 0;
  for (const o of orphans) {
    const dir = join(backupRoot(rootDir), o.id);
    try {
      rmSync(dir, { recursive: true, force: true });
      cleaned++;
      freedBytes += o.sizeBytes;
    } catch {
      // 删不掉（如被 7z 子进程占用）就跳过，下次再来
    }
  }
  return { cleaned, freedBytes };
}

// 7z 进度行（配合 -bsp1）形如 " 42% 1234 + path\\to\\file"，
// 刷新时用 \r 覆盖同一行，因此需按 \r 与 \n 同时切分。
const PERCENT_RE = /(\d{1,3})\s*%/;

function run7z(
  sevenZip: string,
  cmd: string,
  args: string[],
  onLog: LogFn,
  onSpawn?: (child: ChildProcess) => void,
  onPercent?: (percent: number) => void
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(sevenZip, [cmd, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    onSpawn?.(child);

    const handle = (d: Buffer, level: "info" | "error") => {
      // 7z 用 \r 刷新进度行，必须按 \r 切分才能拿到逐次进度
      const chunks = d.toString().split(/[\r\n]+/);
      for (const raw of chunks) {
        const t = raw.trim();
        if (!t) continue;
        if (onPercent) {
          const m = t.match(PERCENT_RE);
          if (m) {
            const pct = Number(m[1]);
            if (Number.isFinite(pct)) {
              onPercent(Math.max(0, Math.min(100, pct)));
              continue; // 进度行不进日志，避免刷屏
            }
          }
        }
        onLog(level, t);
      }
    };

    child.stdout?.on("data", (d: Buffer) => handle(d, "info"));
    child.stderr?.on("data", (d: Buffer) => handle(d, "error"));
    child.on("close", (code: number) => resolve(code ?? -1));
  });
}
