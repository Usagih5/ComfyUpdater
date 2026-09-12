import { contextBridge, ipcRenderer, IpcRendererEvent } from "electron";

const namespace = (name: string, methods: readonly string[]) => Object.fromEntries(methods.map(method => [method, (...args: unknown[]) => ipcRenderer.invoke('beta', name, method, JSON.parse(JSON.stringify(args)))]));
const api = {
  nodes: namespace('nodes', ['list','preview','apply','records','pending','restore','jointMetadata','notes','setNote','openDirectory','jointPreflight']),
  workflows: namespace('workflows', ['analyze','installBatch','batchState','cancelBatch']),
  workspaces: namespace('workspaces', ['list','register','previewSwitch','switchTo','relocate','previewClone','clone']),
  models: namespace('models', ['scan','metadata','hash','notes','setNote','previewTrash','trash','openDirectory']),
  modelPaths: namespace('modelPaths', ['preview','exportConfig','activate','deactivate']),
  resources: namespace('resources', ['load','search','refresh','components','getMirror','saveMirror']),
  snapshots: namespace('snapshots',['create','restore','recover','list','records','pending','verify','importBackup','listImports']),
  integration: namespace('integration', ['state']),
  getAcceptanceMode: (): Promise<{ enabled: boolean; root: string }> => ipcRenderer.invoke("getAcceptanceMode"),
  setSettings: (s: any) => ipcRenderer.invoke("setSettings", s),
  getSettings: () => ipcRenderer.invoke("getSettings"),
  detect: () => ipcRenderer.invoke("detect"),
  getStatus: () => ipcRenderer.invoke("getStatus"),
  getSystemInfo: () => ipcRenderer.invoke("getSystemInfo"),
  getVersions: (doFetch: boolean) => ipcRenderer.invoke("getVersions", doFetch),
  update: (opts: any) => ipcRenderer.invoke("update", opts),
  restoreBackup: (backupId: string) => ipcRenderer.invoke("restoreBackup", backupId),
  deleteBackup: (backupId: string) => ipcRenderer.invoke("deleteBackup", backupId),
  listBackups: () => ipcRenderer.invoke("listBackups"),
  createManualBackup: () => ipcRenderer.invoke("createManualBackup"),

  // 孤儿备份：备份中断残留、manifest 中无登记的半成品目录
  listOrphanBackups: () => ipcRenderer.invoke("listOrphanBackups"),
  cleanOrphanBackups: () => ipcRenderer.invoke("cleanOrphanBackups"),

  // 立即检查数据目录保护状态（用户手动触发，跳过缓存）
  checkProtection: () => ipcRenderer.invoke("checkProtection"),
  launch: (mode: "gpu" | "cpu") => ipcRenderer.invoke("launch", mode),
  getLaunchState: () => ipcRenderer.invoke("getLaunchState"),
  getLaunchProfiles: () => ipcRenderer.invoke("getLaunchProfiles"),
  changeLaunchProfile: (action: string, value: any) => ipcRenderer.invoke("changeLaunchProfile", action, value),
  launchProfile: (id: string) => ipcRenderer.invoke("launchProfile", id),
  runtimeState: () => ipcRenderer.invoke("runtimeState"),
  runtimeStop: () => ipcRenderer.invoke("runtimeStop"),
  healthReport: () => ipcRenderer.invoke("healthReport"),
  abandonPendingUpdate: () => ipcRenderer.invoke("abandonPendingUpdate"),
  stopComfyUI: () => ipcRenderer.invoke("stopComfyUI"),
  windowControl: (action: "minimize" | "maximize" | "close") =>
    ipcRenderer.invoke("windowControl", action),
  applyWindowSize: (w: number, h: number) => ipcRenderer.invoke("applyWindowSize", w, h),
  searchComfyUIPaths: () => ipcRenderer.invoke("searchComfyUIPaths"),
  initGitRepo: () => ipcRenderer.invoke("initGitRepo"),
  cancelBackup: () => ipcRenderer.invoke("cancelBackup"),

  // 上次未走完的升级（崩溃 / 进程被杀时 catch 未执行，需启动后恢复）
  getPendingUpdate: () => ipcRenderer.invoke("getPendingUpdate"),
  recoverPendingUpdate: () => ipcRenderer.invoke("recoverPendingUpdate"),

  // 流式日志订阅
  subscribeLogs: (channelId: string, cb: (level: string, text: string) => void) => {
    const listener = (_e: IpcRendererEvent, payload: { level: string; text: string }) => {
      cb(payload.level, payload.text);
    };
    ipcRenderer.on(`log:${channelId}`, listener);
    ipcRenderer.send("subscribeLogs", channelId);
    return () => {
      ipcRenderer.send("unsubscribeLogs", channelId);
      ipcRenderer.removeListener(`log:${channelId}`, listener);
    };
  },

  // 进度订阅（备份/还原/升级的阶段性百分比）
  subscribeProgress: (
    channelId: string,
    cb: (percent: number, label: string) => void
  ) => {
    const listener = (
      _e: IpcRendererEvent,
      payload: { percent: number; label: string }
    ) => {
      cb(payload.percent, payload.label);
    };
    ipcRenderer.on(`progress:${channelId}`, listener);
    ipcRenderer.send("subscribeProgress", channelId);
    return () => {
      ipcRenderer.send("unsubscribeProgress", channelId);
      ipcRenderer.removeListener(`progress:${channelId}`, listener);
    };
  },

  // 版本大小异步补齐
  onVersionSize: (cb: (tag: string, bytes: number) => void) => {
    const listener = (_e: IpcRendererEvent, payload: { tag: string; bytes: number }) => {
      cb(payload.tag, payload.bytes);
    };
    ipcRenderer.on("versionSize", listener);
    return () => ipcRenderer.removeListener("versionSize", listener);
  },
};

contextBridge.exposeInMainWorld("api", api);

export type ComfyApi = typeof api;
