import { ipcMain, IpcMainInvokeEvent, BrowserWindow } from "electron";
import { AppSettings, BackupManifest, VersionInfo, DetectResult, StatusSnapshot, LogEntry, SystemInfo } from "../../shared/types.js";
import * as git from "../core/git.js";
import * as pip from "../core/pip.js";
import * as backup from "../core/backup.js";
import * as detector from "../core/detector.js";
import * as launcher from "../core/launcher.js";
import * as settings from "../core/settings.js";
import * as finder from "../core/finder.js";
import * as system from "../core/system.js";
import { LogFn } from "../core/env.js";

let manualBackupController: AbortController | null = null;

// 从本地持久化文件加载设置
let currentSettings: AppSettings = settings.loadSettings();

const logSubscribers = new Map<string, LogFn>();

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
  detectInflight = detector.detect(settings).then((data) => {
    detectCache = { at: Date.now(), data };
    detectInflight = null;
    return data;
  });
  return detectInflight;
}

// 设置变更后使缓存失效
function invalidateDetectCache(): void {
  detectCache = null;
}

function makeLogger(channelId: string): LogFn {
  return (level, text) => {
    const entry: LogEntry = {
      time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
      level,
      text,
    };
    logSubscribers.get(channelId)?.(level, JSON.stringify(entry));
  };
}

export function registerHandlers(): void {
  // 设置
  ipcMain.handle("setSettings", (_e: IpcMainInvokeEvent, s: AppSettings) => {
    currentSettings = s;
    settings.saveSettings(currentSettings);
    invalidateDetectCache(); // 目录/代理变了，缓存作废
    return true;
  });
  ipcMain.handle("getSettings", () => currentSettings);

  // 应用窗口尺寸
  ipcMain.handle("applyWindowSize", (_e: IpcMainInvokeEvent, w: number, h: number) => {
    const win = (globalThis as any).__mainWindow as BrowserWindow | undefined;
    if (win && !win.isDestroyed()) {
      win.setSize(Math.max(960, Math.floor(w)), Math.max(640, Math.floor(h)));
    }
    return true;
  });

  // 自动搜寻 ComfyUI 目录
  ipcMain.handle("searchComfyUIPaths", () => finder.findComfyUIPaths());

  // 将官方 zip 安装初始化为 git 仓库，恢复版本切换能力
  ipcMain.handle("initGitRepo", async (): Promise<{ success: boolean; message: string }> => {
    const log = makeLogger("init-git");
    try {
      await git.initGitRepo(currentSettings, log);
      invalidateDetectCache();
      log("info", "git 仓库初始化完成，版本切换已可用");
      return { success: true, message: "git 仓库初始化完成" };
    } catch (err: any) {
      log("error", `初始化失败: ${err?.message || err}`);
      return { success: false, message: err?.message || "初始化失败" };
    } finally {
      logSubscribers.delete("init-git");
    }
  });

  // 探测（带缓存 + 并发去重）
  ipcMain.handle("detect", (): Promise<DetectResult> => detectCached(currentSettings));

  // 系统硬件信息（CPU/GPU/内存/温度）- 带 2s 短缓存 + 并发去重
  ipcMain.handle("getSystemInfo", (): Promise<SystemInfo> => systemInfoCached());

  // 状态快照（复用探测缓存，不再重复跑 torch/git 探测）
  ipcMain.handle("getStatus", async (): Promise<StatusSnapshot> => {
    const [d, backups] = await Promise.all([
      detectCached(currentSettings),
      Promise.resolve(backup.readManifests(currentSettings.rootDir)),
    ]);
    return {
      rootDir: currentSettings.rootDir,
      currentTag: d.currentTag,
      currentCommit: d.currentCommit,
      torchVersion: d.torchVersion,
      pythonVersion: d.pythonVersion,
      backupCount: backups.length,
    };
  });

  // 版本列表（先返回 tag + commit/date；GitHub release 大小异步补齐）
  ipcMain.handle("getVersions", async (_e: IpcMainInvokeEvent, doFetch: boolean): Promise<VersionInfo[]> => {
    if (doFetch) await git.fetchTags(currentSettings, () => {});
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

  // 升级编排（原子化 + 失败兜底）
  ipcMain.handle(
    "update",
    async (
      _e: IpcMainInvokeEvent,
      opts: { target: string; withDeps: boolean; fullBackup: boolean }
    ): Promise<{ success: boolean; message: string }> => {
      const log = makeLogger("update");
      const s = currentSettings;
      try {
        log("info", `=== 开始升级到 ${opts.target} ===`);

        // 步骤0：记录原状态（兜底用）
        const before = await git.currentRef(s);
        log("info", `当前版本: ${before.tag} (${before.commit.slice(0, 8)})`);

        // 步骤1：整目录备份
        let backupId: string | null = null;
        if (opts.fullBackup) {
          log("info", "步骤1/4: 整目录备份...");
          const torch = await pip.detectTorch(s);
          const manifest: BackupManifest = await backup.createBackup(
            s,
            before.tag,
            before.commit,
            torch,
            log
          );
          backupId = manifest.id;
          log("info", `备份完成: ${backupId}`);
        } else {
          log("info", "步骤1/4: 跳过整目录备份（轻量模式）");
        }

        // 步骤2：pip freeze 快照
        log("info", "步骤2/4: 记录依赖快照...");
        const snapPath = `${backup.backupRoot(s.rootDir)}/_last_freeze.txt`;
        await pip.freezeSnapshot(s, snapPath, log);

        // 步骤3：git 切换
        log("info", `步骤3/4: 切换到 ${opts.target} ...`);
        await git.switchTo(s, opts.target, log);

        // 步骤4：依赖更新
        if (opts.withDeps) {
          log("info", "步骤4/4: 更新 Python 依赖...");
          await pip.installRequirements(s, log);
        } else {
          log("info", "步骤4/4: 跳过依赖更新（仅代码）");
        }

        log("info", `=== 升级完成: ${opts.target} ===`);
        invalidateDetectCache(); // 版本/依赖可能变化
        return { success: true, message: `已升级到 ${opts.target}` };
      } catch (err: any) {
        log("error", `升级失败: ${err?.message || err}`);
        // 兜底回滚
        log("warn", "开始兜底回滚...");
        try {
          await git.switchTo(s, "master", log); // 回到 master（原 HEAD）
          // 若有整目录备份则优先还原
          if (opts.fullBackup) {
            const manifests = backup.readManifests(s.rootDir);
            if (manifests.length > 0) {
              await backup.restoreBackup(s, manifests[0].id, log);
            }
          }
          log("warn", "已回滚到升级前状态");
        } catch (rerr: any) {
          log("error", `回滚也失败: ${rerr?.message || rerr}`);
        }
        return { success: false, message: err?.message || "升级失败" };
      } finally {
        logSubscribers.delete("update");
      }
    }
  );

  // 还原整目录备份
  ipcMain.handle(
    "restoreBackup",
    async (_e: IpcMainInvokeEvent, backupId: string): Promise<{ success: boolean; message: string }> => {
      const log = makeLogger("restore");
      try {
        log("info", `还原备份 ${backupId} ...`);
        await backup.restoreBackup(currentSettings, backupId, log);
        log("info", "还原完成");
        invalidateDetectCache(); // 版本/依赖可能变化
        return { success: true, message: "还原完成" };
      } catch (err: any) {
        log("error", `还原失败: ${err?.message || err}`);
        return { success: false, message: err?.message || "还原失败" };
      } finally {
        logSubscribers.delete("restore");
      }
    }
  );

  // 删除备份
  ipcMain.handle("deleteBackup", (_e: IpcMainInvokeEvent, backupId: string) => {
    backup.deleteBackup(currentSettings.rootDir, backupId);
    return true;
  });

  // 手动创建整目录备份（支持中止）
  ipcMain.handle("createManualBackup", async (): Promise<BackupManifest> => {
    const log = makeLogger("manual-backup");
    const s = currentSettings;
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
    const torch = await pip.detectTorch(s);
    const manifest = await backup.createBackup(s, tag, commit, torch, log, manualBackupController.signal);
    manualBackupController = null;
    return manifest;
  });

  // 中止当前备份（清理未完成部分）
  ipcMain.handle("cancelBackup", (): { success: boolean } => {
    backup.cancelBackup();
    manualBackupController?.abort();
    return { success: true };
  });

  // 备份列表
  ipcMain.handle("listBackups", (): BackupManifest[] => {
    return backup.readManifests(currentSettings.rootDir);
  });

  // 启动
  ipcMain.handle("launch", (_e: IpcMainInvokeEvent, mode: "gpu" | "cpu") => {
    launcher.launch(currentSettings, mode, makeLogger("launch"));
    return true;
  });

  // 窗口控制（无边框窗口需要自建标题栏按钮）
  ipcMain.handle(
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
