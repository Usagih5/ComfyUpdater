import { app, BrowserWindow, dialog, screen, ipcMain } from "electron";
import { join } from "path";
import { fileURLToPath } from "url";
// Decide BEFORE importing handlers: production handlers read settings at module scope.
const isolatedRequested = process.argv.includes("--isolated-acceptance") || !!process.env.COMFYUP_ACCEPTANCE_ROOT;
const isolation = isolatedRequested ? (await import("./isolated.js")).configureIsolation() : null;
const production = isolation ? null : await import("./ipc/handlers.js");
const isOperationInProgress = () => production?.isOperationInProgress() ?? false;
const initialSettings = isolation ? isolation.settings : (await import("./core/settings.js")).loadSettings();

// ESM 下无 __dirname，由 import.meta.url 推导
const __filename = fileURLToPath(import.meta.url);
const __dirname = join(__filename, "..");

// 单实例锁
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

let mainWindow: BrowserWindow | null = null;
let appSettings = initialSettings;
// 「强制退出」标记：用户在操作进行中确认过强制关闭后，放行下一次 close
let forceClose = false;

function createWindow(): void {
  // 窗口尺寸不超过当前工作区（默认 1600×1200 在 1080p 屏上会超出屏幕）
  const wa = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.min(Math.max(appSettings.windowWidth || 1600, 960), wa.width);
  const height = Math.min(Math.max(appSettings.windowHeight || 1200, 640), wa.height);
  mainWindow = new BrowserWindow({
    width,
    height,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#050507",
    frame: false,
    titleBarStyle: "hidden",
    webPreferences: {
      preload: join(__dirname, isolation ? "preload.cjs" : "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  (globalThis as any).__mainWindow = mainWindow;
  isolation?.window(mainWindow);

  // 升级/备份/还原进行中时拦截关闭：中途杀掉主进程会让 git/7z 半途而废，
  // 轻则半成品备份，重则 git 停在切换中途。先确认再放行。
  mainWindow.on("close", (e) => {
    if (forceClose || !isOperationInProgress()) return;
    e.preventDefault();
    const win = mainWindow;
    if (!win) return;
    dialog
      .showMessageBox(win, {
        type: "warning",
        title: "操作进行中",
        message: "升级 / 备份 / 还原正在进行",
        detail: "现在关闭窗口会中断操作，可能导致 git 状态或备份不完整。",
        buttons: ["等待完成", "强制退出"],
        defaultId: 0,
        cancelId: 0,
      })
      .then(({ response }) => {
        if (response === 1) {
          forceClose = true;
          win.close();
        }
      });
  });

  // 开发模式走 vite dev server，否则加载打包产物
  const devUrl = isolation ? undefined : process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
    mainWindow.webContents.openDevTools({ mode: "detach" });
  } else {
    mainWindow.loadFile(join(__dirname, "..", "..", "dist-renderer", "index.html"));
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  if (isolation) isolation.register();
  else {
    production!.registerHandlers();
    const runtime = await import("./ipc/runtimeHandlers.js");
    production!.setRuntimeActivity(() => runtime.managedRuntime.hasRunning());
    const beta = await (await import('./ipc/betaHandlers.js')).registerBetaHandlers();
    runtime.registerRuntimeHandlers(production!.runtimeRoot, production!.runtimeGuard, production!.withEnvironmentExclusive, beta.launchArgs);
    for (const name of ["launch", "stopComfyUI", "getLaunchState"]) ipcMain.removeHandler(name);
    ipcMain.handle("launch", async (_e, mode) => production!.withEnvironmentExclusive(async () => {
      if (mode !== "gpu" && mode !== "cpu") throw new Error("无效启动模式");
      const root = production!.runtimeRoot();
      const { environmentKey } = await import("./core/launchProfiles.js");
      return runtime.managedRuntime.launch(root, { id: mode, environmentId: environmentKey(root), name: mode, mode, port: 8188, extraArgs: [], managedArgs: await beta.launchArgs(root) });
    }));
    ipcMain.handle("stopComfyUI", () => runtime.managedRuntime.stop(production!.runtimeRoot()));
    ipcMain.handle("getLaunchState", () => runtime.managedRuntime.state(production!.runtimeRoot()));
    ipcMain.handle("getAcceptanceMode", () => ({ enabled: false, root: "" }));
  }
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
