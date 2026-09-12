import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { dialog, ipcMain, IpcMainInvokeEvent, BrowserWindow } from "electron";
import { AppSettings, BackupManifest, VersionInfo, DetectResult, StatusSnapshot, LogEntry, SystemInfo, ProtectionCheck } from "../../shared/types.js";
import * as git from "../core/git.js";
import * as pip from "../core/pip.js";
import * as backup from "../core/backup.js";
import * as detector from "../core/detector.js";
import * as launcher from "../core/launcher.js";
import * as settings from "../core/settings.js";
import * as finder from "../core/finder.js";
import * as system from "../core/system.js";
import { recoverOperation } from "../core/recovery.js";
import { LogFn } from "../core/env.js";
import {
  abandonPendingUpdate,
  readPendingUpdate,
  writePendingUpdate,
  clearPendingUpdate,
} from "../core/updateState.js";

let manualBackupController: AbortController | null = null;
// 升级内嵌备份的控制器：让升级过程中的备份也能被"中止"优雅中断
// （此前 update 调用 createBackup 时不传 signal，中止只能靠 kill 子进程，
//   走的是"备份失败"分支而非"已中止"分支，语义与清理路径都不对）
let updateController: AbortController | null = null;

// 操作进行中计数：升级/备份/还原/初始化仓库期间 >0。
// 供主窗口关闭拦截使用（index.ts）——中途杀掉主进程会让 git/7z 半途而废。
let runtimeActive: () => boolean = () => false;
export function setRuntimeActivity(check: () => boolean): void { runtimeActive = check; }
let busyOps = 0;
let integrationPending: () => Promise<boolean> = async () => false;
let inventoryRecorder: ((root:string)=>Promise<{directory:string;finish(outcome:string):Promise<{directory:string;changes:number}>}>) | undefined;
export function setUpdateInventoryRecorder(recorder: NonNullable<typeof inventoryRecorder>) { inventoryRecorder=recorder; }
export function setIntegrationPending(check: () => Promise<boolean>) { integrationPending = check; }
export async function withEnvironmentExclusive<T>(work: () => Promise<T>, recovery = false): Promise<T> {
  beginOp();
  try {
    if (readPendingUpdate(currentSettings.rootDir)) throw new Error('请先处理本体待恢复任务');
    if (!recovery && await integrationPending()) throw new Error('请先处理节点待恢复任务');
    return await work();
  } finally { endOp(); }
}
export async function setIntegrationRoot(root: string): Promise<void> {
  const next = settings.normalizeSettings({ ...currentSettings, rootDir: root });
  settings.saveSettings(next); currentSettings = next; invalidateDetectCache();
  logSubscribers.clear(); progressSubscribers.clear();
}
export async function integrationStopped(): Promise<void> {
  if (runtimeActive()) throw new Error('请先停止受管实例或等待诊断完成');
  const state = await system.isComfyUIRunning(currentSettings.rootDir);
  if (state.running) throw new Error('检测到环境 Python 进程，请手动停止后重试');
}
function beginOp(): void {
  if (busyOps > 0 || runtimeActive()) throw new Error("已有环境操作或受管实例进行中，请先停止后重试");
  busyOps++;
}
function endOp(): void {
  busyOps = Math.max(0, busyOps - 1);
}
export function isOperationInProgress(): boolean {
  return busyOps > 0;
}

// requirements 哈希状态文件（存于备份根目录，随备份目录一起可整体删除）
function readReqState(statePath: string): string | null {
  try {
    if (!existsSync(statePath)) return null;
    const obj = JSON.parse(readFileSync(statePath, "utf-8")) as { requirementsHash?: string };
    return obj.requirementsHash || null;
  } catch {
    return null;
  }
}

function writeReqState(statePath: string, hash: string): void {
  try {
    writeFileSync(
      statePath,
      JSON.stringify({ requirementsHash: hash, installedAt: new Date().toISOString() }, null, 2),
      "utf-8"
    );
  } catch {
    /* 状态写不进去只影响下次跳过，不阻断升级 */
  }
}

// ComfyUI 运行中时的升级/还原前置交互：弹窗让用户选择「自动关闭并继续」或取消。
// 返回 true = 已关闭可以继续；false = 用户取消或关闭失败（已写日志）。
async function ensureComfyUIClosed(s: AppSettings, log: LogFn, action: "升级" | "还原"): Promise<boolean> {
  const runState = await system.isComfyUIRunning(s.rootDir);
  if (!runState.running) return true;

  log("warn", `检测到 ComfyUI 正在运行 (PID: ${runState.pids.join(", ")})`);
  const win = (globalThis as any).__mainWindow as BrowserWindow | undefined;
  let autoClose = false;
  if (win && !win.isDestroyed()) {
    const r = await dialog.showMessageBox(win, {
      type: "warning",
      title: "ComfyUI 正在运行",
      message: `检测到 ComfyUI 正在运行，${action}前需要先关闭它`,
      detail: `不会自动按路径结束 Python。请先在启动面板停止受管实例，其他进程手动关闭后重试。未保存任务可能丢失。`,
      buttons: ["取消", "了解，返回手动关闭"],
      defaultId: 0,
      cancelId: 0,
    });
    autoClose = r.response === 1;
  }
  if (!autoClose) {
    log("error", `已取消${action}：请先关闭 ComfyUI 后重试`);
    return false;
  }

  log("error", `请先在启动面板停止受管实例；其他 Python 请手动关闭，禁止按路径批量终止。${action}已取消。`);
  return false;
}

// 从本地持久化文件加载设置
let currentSettings: AppSettings = settings.loadSettings();
export function runtimeRoot(): string { return currentSettings.rootDir; }
export async function runtimeGuard(): Promise<void> {
  if (busyOps || readPendingUpdate(currentSettings.rootDir) || await integrationPending()) throw new Error("请先完成环境操作或恢复任务");
  if (busyOps) throw new Error('环境操作正在进行');
}

const logSubscribers = new Map<string, LogFn>();

// 进度订阅：与日志分离，用独立通道推送「百分比 + 阶段描述」，
// 避免进度刷新把日志列表刷爆（日志有 500 条上限且会持续滚动）。
const progressSubscribers = new Map<string, (percent: number, label: string) => void>();

// 探测结果缓存 + 并发去重：多页面同时 refresh 只真正执行一次探测
let detectCache: { at: number; data: DetectResult } | null = null;
let detectInflight: Promise<DetectResult> | null = null;
const DETECT_TTL = 15_000; // 15s 内直接复用

// getSystemInfo 的轻量缓存：Dashboard 每 5s 轮询，
// 2s 内的并发请求直接复用，避免拖慢首屏
let systemInfoCache: { at: number; data: SystemInfo } | null = null;
let systemInfoInflight: Promise<SystemInfo> | null = null;
const SYSTEM_INFO_TTL = 2_000;
async function systemInfoCached(): Promise<SystemInfo> {
  const now = Date.now();
  if (systemInfoCache && now - systemInfoCache.at < SYSTEM_INFO_TTL) return systemInfoCache.data;
  if (systemInfoInflight) return systemInfoInflight;
  systemInfoInflight = system.getSystemInfo()
    .then((data) => {
      systemInfoCache = { at: Date.now(), data };
      systemInfoInflight = null;
      return data;
    })
    .catch((err) => {
      systemInfoInflight = null;
      throw err;
    });
  return systemInfoInflight;
}

async function detectCached(settings: AppSettings): Promise<DetectResult> {
  const now = Date.now();
  if (detectCache && now - detectCache.at < DETECT_TTL) return detectCache.data;
  if (detectInflight) return detectInflight; // 并发去重
  const request = detector.detect(settings).then((data) => {
    if (detectInflight === request) detectCache = { at: Date.now(), data };
    return data;
  }).finally(() => {
    if (detectInflight === request) detectInflight = null;
  });
  detectInflight = request;
  return request;
}

// 设置变更后使缓存失效
function invalidateDetectCache(): void {
  detectCache = null;
  detectInflight = null;
}

function makeLogger(channelId: string): LogFn {
  return (level, text) => {
    // progress 是伪级别：不进日志，走独立的进度通道
    if (level === "progress") {
      const sep = text.indexOf("|");
      const percent = sep >= 0 ? Number(text.slice(0, sep)) : Number(text);
      const label = sep >= 0 ? text.slice(sep + 1) : "";
      progressSubscribers.get(channelId)?.(Number.isFinite(percent) ? percent : 0, label);
      return;
    }
    const entry: LogEntry = {
      time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
      level,
      text,
    };
    logSubscribers.get(channelId)?.(level, JSON.stringify(entry));
  };
}

// 清理某频道的日志与进度订阅
function clearChannel(channelId: string): void {
  logSubscribers.delete(channelId);
  progressSubscribers.delete(channelId);
}

export function registerHandlers(): void {
  // Guard all legacy mutations before their existing synchronous lock acquisition.
  const originalHandle = ipcMain.handle.bind(ipcMain);
  const guarded = new Set(['initGitRepo','update','restoreBackup','deleteBackup','cleanOrphanBackups','createManualBackup','launch','setSettings']);
  const recovery = new Set(['recoverPendingUpdate','abandonPendingUpdate']);
  const handle = ((channel: string, listener: any) => originalHandle(channel, async (event: IpcMainInvokeEvent, ...args: any[]) => {
    const win = (globalThis as any).__mainWindow as BrowserWindow | undefined;
    if (win && (event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame)) throw new Error('Untrusted IPC sender');
    if ((guarded.has(channel) || recovery.has(channel)) && await integrationPending()) throw new Error('请先处理节点待恢复任务');
    return listener(event, ...args);
  })) as typeof ipcMain.handle;
  // Runtime module is loaded separately by production index; legacy launch channels
  // are replaced there after registration so isolated/test loaders never execute it.
  // 设置
  handle("setSettings", async (_e: IpcMainInvokeEvent, s: AppSettings) => {
    await runtimeGuard();
    if (busyOps > 0 || runtimeActive()) throw new Error("环境操作或受管运行期间禁止更改设置");
    const normalized = settings.normalizeSettings(s);
    settings.saveSettings(normalized);
    currentSettings = normalized;
    invalidateDetectCache(); // 目录/代理变了，缓存作废
    return true;
  });
  handle("getSettings", () => currentSettings);

  // 应用窗口尺寸
  handle("applyWindowSize", (_e: IpcMainInvokeEvent, w: number, h: number) => {
    const win = (globalThis as any).__mainWindow as BrowserWindow | undefined;
    if (win && !win.isDestroyed()) {
      win.setSize(Math.max(960, Math.floor(w)), Math.max(640, Math.floor(h)));
    }
    return true;
  });

  // 自动搜寻 ComfyUI 目录
  handle("searchComfyUIPaths", () => finder.findComfyUIPaths());

  // 将官方 zip 安装初始化为 git 仓库，恢复版本切换能力
  handle("initGitRepo", async (): Promise<{ success: boolean; message: string }> => {
    const log = makeLogger("init-git");
    beginOp();
    try {
      if (readPendingUpdate(currentSettings.rootDir)) throw new Error("请先处理待恢复任务");
      if (!(await ensureComfyUIClosed(currentSettings, log, "升级"))) throw new Error("请先关闭 ComfyUI");
      await git.initGitRepo(currentSettings, log);
      invalidateDetectCache();
      log("info", "git 仓库初始化完成，版本切换已可用");
      return { success: true, message: "git 仓库初始化完成" };
    } catch (err: any) {
      log("error", `初始化失败: ${err?.message || err}`);
      return { success: false, message: err?.message || "初始化失败" };
    } finally {
      endOp();
      clearChannel("init-git");
    }
  });

  // 探测（带缓存 + 并发去重）
  handle("detect", (): Promise<DetectResult> => detectCached(currentSettings));

  // 立即检查数据目录保护状态（跳过缓存，用于用户手动触发的「立即检查」）
  handle("checkProtection", (): Promise<ProtectionCheck> =>
    detector.checkDataDirProtection(currentSettings)
  );

  // 系统硬件信息（CPU/GPU/内存/温度）- 带 2s 短缓存 + 并发去重
  handle("getSystemInfo", (): Promise<SystemInfo> => systemInfoCached());

  // 状态快照（复用探测缓存，不再重复跑 torch/git 探测）
  handle("getStatus", async (): Promise<StatusSnapshot> => {
    const s = currentSettings;
    const [d, backups] = await Promise.all([
      detectCached(s),
      Promise.resolve(backup.listCurrentBackups(s.rootDir)),
    ]);
    return {
      rootDir: s.rootDir,
      currentTag: d.currentTag,
      currentCommit: d.currentCommit,
      torchVersion: d.torchVersion,
      pythonVersion: d.pythonVersion,
      backupCount: backups.length,
    };
  });

  // 版本列表（先返回 tag + commit/date；GitHub release 大小异步补齐）
  // fetch 失败不阻断列表：降级用本地 tag，并在日志里说明原因
  handle("getVersions", async (_e: IpcMainInvokeEvent, doFetch: boolean): Promise<VersionInfo[]> => {
    const log = makeLogger("update");
    if (doFetch) {
      try {
        await git.fetchTags(currentSettings, log);
      } catch (err: any) {
        log("warn", `git fetch 失败，已改用本地版本列表: ${err?.message || err}`);
      }
    }
    const list = await git.listVersions(currentSettings);
    const ref = await git.currentRef(currentSettings);
    const result = list.map((v) => ({ ...v, isCurrent: v.tag === ref.tag }));
    // 后台补齐 GitHub release 源码包大小
    git.fetchReleaseSizes(currentSettings, (tag, bytes) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win && !win.isDestroyed()) {
        win.webContents.send("versionSize", { tag, bytes });
      }
    }).catch(() => {});
    return result;
  });

  // 日志订阅（流式）
  ipcMain.on("subscribeLogs", (e, channelId: string) => {
    logSubscribers.set(channelId, (level, text) => {
      if (e.sender && !e.sender.isDestroyed()) e.sender.send(`log:${channelId}`, { level, text });
    });
  });
  ipcMain.on("unsubscribeLogs", (_e, channelId: string) => {
    logSubscribers.delete(channelId);
  });

  // 进度订阅（与日志同频道名，走独立的 progress: 通道）
  ipcMain.on("subscribeProgress", (e, channelId: string) => {
    progressSubscribers.set(channelId, (percent, label) => {
      if (e.sender && !e.sender.isDestroyed()) {
        e.sender.send(`progress:${channelId}`, { percent, label });
      }
    });
  });
  ipcMain.on("unsubscribeProgress", (_e, channelId: string) => {
    progressSubscribers.delete(channelId);
  });

  // 升级编排（原子化 + 失败兜底）
  handle(
    "update",
    async (
      _e: IpcMainInvokeEvent,
      opts: { target: string; withDeps: boolean; fullBackup: boolean }
    ): Promise<{ success: boolean; message: string; recovery?: import("../../shared/types.js").RestoreResult }> => {
      const log = makeLogger("update");
      const s = currentSettings;
      beginOp();
      updateController?.abort();
      updateController = new AbortController();
      const signal = updateController.signal;

      // before / backupId 必须声明在 try 之外：catch 块的回滚逻辑依赖它们。
      // 若声明在 try 内，一旦步骤0自身就失败（如 git 不可用），回滚代码将
      // 连"升级前是什么版本"都拿不到，也就无从回滚。
      let before: { tag: string; commit: string } | null = null;
      let backupId: string | null = null;
      let preservePending = true;
      let ownsPending = false;
      // 当前阶段：决定 catch 里是否需要回滚代码。
      // 关键：备份/快照阶段代码还没动过，此时中断不应执行任何 git 操作 ——
      // 旧实现无脑回滚（checkout --force + clean -fd），会把用户自己的工作区
      // 改动和未跟踪文件一并清掉，属于纯误伤。
      let stage: "pre" | "backup" | "switch" | "deps" = "pre";
      let inventory: Awaited<ReturnType<NonNullable<typeof inventoryRecorder>>> | undefined;
      let updateOutcome='failed-or-cancelled';

      try {
        if (readPendingUpdate(s.rootDir)) throw new Error("存在未完成或损坏的恢复记录，请先恢复或明确放弃");
        log("info", `=== 开始升级到 ${opts.target} ===`);

        // 前置检查：ComfyUI 运行中会撞上文件锁。弹窗让用户选择自动关闭或取消。
        if (!(await ensureComfyUIClosed(s, log, "升级"))) {
          return { success: false, message: "ComfyUI 正在运行，已取消升级" };
        }

        try { inventory=await inventoryRecorder?.(s.rootDir); if(inventory)log('info',`节点升级前清单已保存：${inventory.directory}（非联合恢复快照）`); } catch(error) { log('warn',`节点清单记录失败，不改变原升级保护：${String(error)}`); }

        // 步骤0：记录原状态（兜底用）
        // 注意：回滚只能用 before.commit，不能用 before.tag ——
        // currentRef() 在 HEAD 不正落在 tag 上时返回 "v0.22.0 (+83)" 这类
        // 展示用格式，并非合法 git rev，拿它 checkout 必然失败。
        before = await git.currentRef(s);
        log("info", `当前版本: ${before.tag} (${before.commit.slice(0, 8)})`);

        // 脏工作区警告：切换版本会把这些改动 stash 走且不自动恢复，
        // 必须在动手前让用户知道（日志区醒目 warn，而非事后才发现）
        const dirty = await git.dirtyFiles(s);
        if (dirty.length > 0) {
          log("warn", `工作区有 ${dirty.length} 项未提交改动，切换版本时将被 git stash 暂存（不会自动恢复，需要时可手动 git stash pop）`);
          for (const d of dirty.slice(0, 5)) log("warn", `  · ${d}`);
        }

        log("progress", "4|步骤0/4 记录当前版本");

        // 步骤1：整目录备份（耗时大头，约占整体进度 70%）
        stage = "backup";
        // 立刻落盘：此后若崩溃，重启时能据此把环境恢复回 before.commit
        writePendingUpdate(s.rootDir, {
          phase: "backup",
          beforeTag: before.tag,
          beforeCommit: before.commit,
          backupId: null,
          target: opts.target,
          startedAt: new Date().toISOString(),
          withDeps: opts.withDeps,
        });
        ownsPending = true;
        if (opts.fullBackup) {
          log("info", "步骤1/4: 整目录备份...");
          log("progress", "5|步骤1/4 准备备份");
          const torch = await pip.detectTorch(s);
          // 备份内部上报的是自身 0~100，这里映射到全局的 5~75
          const backupLog: LogFn = (level, text) => {
            if (level === "progress") {
              const sep = text.indexOf("|");
              const pct = Number(sep >= 0 ? text.slice(0, sep) : text);
              const label = sep >= 0 ? text.slice(sep + 1) : "";
              const mapped = 5 + (Number.isFinite(pct) ? pct : 0) * 0.7;
              log("progress", `${mapped.toFixed(0)}|步骤1/4 ${label}`);
              return;
            }
            log(level, text);
          };
          const manifest: BackupManifest = await backup.createBackup(
            s,
            before.tag,
            before.commit,
            torch,
            backupLog,
            signal
          );
          backupId = manifest.id;
          log("info", `备份完成: ${backupId}`);
          // 备份完成后立即记下 id：崩溃时靠它还原文件
          writePendingUpdate(s.rootDir, {
            phase: "backup",
            beforeTag: before.tag,
            beforeCommit: before.commit,
            backupId,
            target: opts.target,
            startedAt: new Date().toISOString(),
          withDeps: opts.withDeps,
          });
        } else {
          // 轻量模式：不拷贝文件，但必须登记一条 git-only 备份，
          // 否则后续步骤失败时没有任何可回滚的依据。
          log("info", "步骤1/4: 轻量备份（仅登记版本，不拷贝文件）");
          log("progress", "75|步骤1/4 轻量备份");
          const torch = await pip.detectTorch(s);
          backupId = backup.createGitOnlyBackup(s, before.tag, before.commit, torch);
          log("info", `轻量备份已登记: ${backupId}`);
        }

        // 步骤2：pip freeze 快照
        log("progress", "76|步骤2/4 记录依赖快照");
        log("info", "步骤2/4: 记录依赖快照...");
        const snapPath = join(backup.backupRoot(s.rootDir), backupId!, "pip_freeze.txt");
        await pip.freezeSnapshot(s, snapPath, log);

        // 步骤3：git 切换
        // 从这一步起代码会被改动，崩溃后必须回滚，因此切换前先把 phase 落盘。
        stage = "switch";
        writePendingUpdate(s.rootDir, {
          phase: "switch",
          beforeTag: before.tag,
          beforeCommit: before.commit,
          backupId,
          target: opts.target,
          startedAt: new Date().toISOString(),
          withDeps: opts.withDeps,
        });
        log("progress", "81|步骤3/4 切换版本");
        log("info", `步骤3/4: 切换到 ${opts.target} ...`);
        await git.switchTo(s, opts.target, log);

        // 步骤4：依赖更新
        stage = "deps";
        writePendingUpdate(s.rootDir, {
          phase: "deps",
          beforeTag: before.tag,
          beforeCommit: before.commit,
          backupId,
          target: opts.target,
          startedAt: new Date().toISOString(),
          withDeps: opts.withDeps,
        });
        log("progress", "90|步骤4/4 更新依赖");
        if (opts.withDeps) {
          // requirements 与上次成功安装一致时跳过：便携版全量依赖检查
          // 动辄几分钟，这是升级耗时的大头；换版本后文件内容必然变化，会正常重装。
          const reqHash = await pip.requirementsHash(s);
          const statePath = join(backup.backupRoot(s.rootDir), "_requirements_state.json");
          const lastHash = readReqState(statePath);
          if (reqHash && lastHash && lastHash === reqHash) {
            log("info", "步骤4/4: requirements.txt 与上次成功安装时一致，跳过依赖安装");
          } else {
            log("info", "步骤4/4: 更新 Python 依赖...");
            await pip.installRequirements(s, log);
            if (reqHash) writeReqState(statePath, reqHash);
          }
        } else {
          log("info", "步骤4/4: 跳过依赖更新（仅代码）");
        }

        log("progress", "100|升级完成");
        log("info", `=== 升级完成: ${opts.target} ===`);
        // 成功升级后若 stash 栈非空（含本次切换暂存的脏改动），提醒用户可找回
        const stashed = await git.stashCount(s);
        if (stashed > 0) {
          log("info", `提示：stash 栈中有 ${stashed} 条改动（含切换时暂存的未提交内容），如需找回请 git stash pop`);
        }
        invalidateDetectCache(); // 版本/依赖可能变化
        clearPendingUpdate(s.rootDir);
        preservePending = true;
        updateOutcome='success';
        return { success: true, message: `已升级到 ${opts.target}` };
      } catch (err: any) {
        const aborted = err instanceof backup.BackupAbortError;
        log("error", aborted ? `升级已中止: ${err?.message || err}` : `升级失败: ${err?.message || err}`);

        // ===== 阶段化回滚：只在该回滚的时候回滚 =====
        // 备份/快照阶段代码从未被改动过，此时做任何 git 操作都是误伤：
        // checkout --force 会丢弃用户工作区改动，clean -fd 会删除未跟踪文件。
        // 因此这两个阶段直接跳过 git 回滚，只清理备份半成品。
        if (stage === "switch" || stage === "deps") {
          const pending = readPendingUpdate(s.rootDir);
          if (pending && ownsPending) {
            const result = await recoverOperation(s, pending, log);
            preservePending = !result.success;
            invalidateDetectCache();
            return { success: false, message: `${err?.message || "升级失败"}；${result.message}`, recovery: result };
          }
        } else {
          // pre / backup 阶段：代码从未被改动，无需 git 回滚。
          // 注意：备份半成品目录已由 backup.ts 的 cleanupActiveBackup() 删除，
          // 这里「不做 git 操作」指的是不动你的工作区代码，不是不清文件。
          log("info", "中断发生在代码改动之前 —— 备份半成品已清理");
          log("info", "未对工作区执行任何 git 操作，你的代码与改动保持原样");
          if (backupId) {
            log("info", `备份清单中的 ${backupId} 为轻量登记记录（无文件），可忽略或在备份页删除`);
          }
        }

        invalidateDetectCache();
        return { success: false, message: err?.message || "升级失败" };
      } finally {
        // 清单观察失败不能覆盖升级/回滚结果或清除pending。
        try { if(inventory){const result=await inventory.finish(updateOutcome);log('info',`节点升级后差异：${result.changes} 项；${result.directory}（inventory-only）`);} } catch(error) { log('warn',`节点升级后清单/diff记录失败：${String(error)}`); }
        // 回滚失败时保留恢复依据，不能把未恢复环境误标为已处理。
        try {
          if (ownsPending && (stage === "backup" || !preservePending)) clearPendingUpdate(s.rootDir);
        } finally {
          updateController = null;
          endOp();
          clearChannel("update");
        }
      }
    }
  );

  // 还原整目录备份
  handle(
    "restoreBackup",
    async (_e: IpcMainInvokeEvent, backupId: string): Promise<{ success: boolean; message: string }> => {
      const log = makeLogger("restore");
      beginOp();
      try {
        // 还原会覆盖 python_embeded：运行中同样需要先关闭（支持自动关闭）
        if (!(await ensureComfyUIClosed(currentSettings, log, "还原"))) {
          return { success: false, message: "ComfyUI 正在运行，已取消还原" };
        }
        log("info", `还原备份 ${backupId} ...`);
        if (readPendingUpdate(currentSettings.rootDir)) throw new Error("请先处理待恢复任务");
        const manifest = backup.listCurrentBackups(currentSettings.rootDir).find(b => b.id === backupId);
        if (!manifest || !/^[a-f0-9]{40}$/i.test(manifest.comfyuiCommit)) throw new Error("缺少可信备份提交，禁止自动还原");
        const pending = { operation: "restore" as const, phase: "switch" as const, beforeTag: manifest.comfyuiTag, beforeCommit: manifest.comfyuiCommit, backupId, target: manifest.comfyuiTag, startedAt: new Date().toISOString(), withDeps: false };
        writePendingUpdate(currentSettings.rootDir, pending);
        const result = await recoverOperation(currentSettings, pending, log);
        log("info", result.message);
        invalidateDetectCache(); // 版本/依赖可能变化
        return result;
      } catch (err: any) {
        log("error", `还原失败: ${err?.message || err}`);
        return { success: false, message: err?.message || "还原失败" };
      } finally {
        endOp();
        clearChannel("restore");
      }
    }
  );

  // 删除备份
  handle("deleteBackup", async (_e: IpcMainInvokeEvent, backupId: string) => {
    beginOp();
    try {
      if (readPendingUpdate(currentSettings.rootDir)) throw new Error("待恢复任务存在，禁止删除恢复依据");
      await backup.deleteBackup(currentSettings.rootDir, backupId); return true;
    } finally { endOp(); }
  });

  // 扫描孤儿备份（只读，供 UI 展示后由用户确认再删）
  handle("listOrphanBackups", () => {
    return backup.listOrphanBackups(currentSettings.rootDir);
  });

  // 清理孤儿备份
  handle("cleanOrphanBackups", async () => {
    beginOp();
    try { return await backup.cleanOrphanBackups(currentSettings.rootDir); } finally { endOp(); }
  });

  // 手动创建整目录备份（支持中止）
  handle("createManualBackup", async (): Promise<BackupManifest> => {
    const log = makeLogger("manual-backup");
    const s = currentSettings;
    beginOp();
    manualBackupController?.abort();
    manualBackupController = new AbortController();
    let tag = "manual";
    let commit = "unknown";
    try {
      const ref = await git.currentRef(s);
      tag = ref.tag;
      commit = ref.commit;
    } catch {
      // zip 用户无 git，使用 manual 标记
    }
    try {
      if (readPendingUpdate(s.rootDir)) throw new Error("请先处理待恢复任务");
      if (!(await ensureComfyUIClosed(s, log, "还原"))) throw new Error("请先关闭 ComfyUI 再备份");
      const torch = await pip.detectTorch(s);
      const manifest = await backup.createBackup(s, tag, commit, torch, log, manualBackupController.signal);
      return manifest;
    } finally {
      // 无论成功/失败/中止都要收尾：复位控制器并通知前端进度结束
      manualBackupController = null;
      endOp();
      log("progress", "100|");
      clearChannel("manual-backup");
    }
  });

  // 中止当前备份（清理未完成部分）
  handle("cancelBackup", (): { success: boolean } => {
    backup.cancelBackup();
    manualBackupController?.abort();
    // 升级流程内嵌的备份同样可被中止
    updateController?.abort();
    return { success: true };
  });

  // 检查上次是否有未走完的升级（崩溃 / 进程被杀导致 catch 未执行）
  handle("getPendingUpdate", () => readPendingUpdate(currentSettings.rootDir));
  handle("abandonPendingUpdate", async () => {
    beginOp();
    try {
      const answer = await dialog.showMessageBox({ type: "warning", buttons: ["保留待恢复任务", "明确放弃恢复"], defaultId: 0, cancelId: 0,
        message: "放弃不会修复环境，也不会删除备份或中断目录。环境可能仍不可用。确认仅归档待恢复记录并解除该任务阻断？" });
      if (answer.response !== 1) return { success: false, message: "已保留待恢复任务" };
      return { success: true, message: `已放弃自动恢复，原记录保留于 ${abandonPendingUpdate(currentSettings.rootDir)}` };
    } finally { endOp(); }
  });

  // 把环境恢复到上次未完成升级之前的状态。
  // 仅在 phase 已越过备份阶段时才需要动代码；备份阶段崩溃等价于什么都没发生。
  handle(
    "recoverPendingUpdate",
    async (): Promise<{ success: boolean; message: string; skipped?: boolean }> => {
      const log = makeLogger("update");
      const s = currentSettings;
      beginOp();
      try {
        const pending = readPendingUpdate(s.rootDir);
        if (!pending) return { success: true, message: "没有待恢复的升级", skipped: true };
        if (pending.status === "corrupt") throw new Error(pending.error);
        if (pending.phase !== "backup" && !(await ensureComfyUIClosed(s, log, "还原"))) return { success: false, message: "请先关闭 ComfyUI" };
        const result = await recoverOperation(s, pending, log);
        invalidateDetectCache();
        return result;
      } catch (err: any) {
        log("error", String(err.message || err));
        return { success: false, message: String(err.message || err) };
      } finally { endOp(); clearChannel("update"); }
    }
  );

  // 备份列表
  handle("listBackups", (): BackupManifest[] => {
    return backup.listCurrentBackups(currentSettings.rootDir);
  });

  // 启动
  handle("getLaunchState", () => system.getComfyUIServiceState(currentSettings.rootDir));
  handle("launch", async (_e: IpcMainInvokeEvent, mode: "gpu" | "cpu") => {
    if (readPendingUpdate(currentSettings.rootDir)) throw new Error("请先完成环境操作或恢复任务");
    if (mode !== "gpu" && mode !== "cpu") throw new Error("无效启动模式");
    beginOp();
    try {
      const state = await system.getComfyUIServiceState(currentSettings.rootDir);
      if (state.running || state.portOccupied) return { ok: false, error: "当前环境已有 Python 进程或默认端口 8188 被占用，请先检查控制台" };
      const result = await launcher.launch(currentSettings, mode, makeLogger("launch"));
      return { ...result, state: result.ok ? "sent" : "failed", ready: false };
    } finally { endOp(); }
  });

  // 停止 ComfyUI
  handle("stopComfyUI", async () => {
    const log = makeLogger("launch");
    log("info", "正在停止 ComfyUI ...");
    const r = await system.closeComfyUIProcesses(currentSettings.rootDir);
    if (!r.ok) {
      log("error", `停止失败: ${r.error || "未知原因"}`);
      return { ok: false, error: r.error };
    }
    log("info", `已停止 ComfyUI（${r.killed} 个进程）`);
    return { ok: true, killed: r.killed };
  });

  // 窗口控制（无边框窗口需要自建标题栏按钮）
  handle(
    "windowControl",
    (
      _e: IpcMainInvokeEvent,
      action: "minimize" | "maximize" | "close" | "fullscreen" | "toggle-fullscreen"
    ) => {
      const win = (globalThis as any).__mainWindow as
        | import("electron").BrowserWindow
        | undefined;
      if (!win) return false;
      if (action === "minimize") win.minimize();
      else if (action === "maximize") {
        // 切换最大化，返回切换后的真实状态供前端同步图标
        if (win.isMaximized()) win.unmaximize();
        else win.maximize();
        return win.isMaximized();
      } else if (action === "close") win.close();
      return true;
    }
  );
}
