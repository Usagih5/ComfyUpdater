import { reactive } from "vue";
import type { AppSettings, StatusSnapshot, VersionInfo, BackupManifest, DetectResult, LogEntry, SystemInfo } from "../shared/types";

type Theme = "dark" | "light";

function loadTheme(): Theme {
  try {
    const t = localStorage.getItem("comfyup-theme");
    return t === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

let progressGeneration = 0;

export const store = reactive({
  settings: {
    rootDir: "O:\\ComfyUI_cu126",
    proxyHost: "127.0.0.1",
    proxyPort: "7897",
    windowWidth: 1600,
    windowHeight: 1200,
  } as AppSettings,

  status: null as StatusSnapshot | null,
  detect: null as DetectResult | null,
  systemInfo: null as SystemInfo | null,
  versions: [] as VersionInfo[],
  // Detection owns current identity; cached list flags go stale after update/restore.
  // Tag metadata may be an annotated tag object, not HEAD. Match exact tag names;
  // only master uses its commit, since describe can return "vX (+N)" on master.
  get currentVersions(): VersionInfo[] {
    const current = this.status;
    if (!current) return this.versions;
    const exact = this.versions.some((v) => v.tag === current.currentTag && v.tag !== "master");
    return this.versions.map((v) => ({ ...v, isCurrent: v.tag === current.currentTag ||
      (!exact && v.tag === "master" && !!v.commit && /^[0-9a-f]{7,40}$/i.test(v.commit) &&
        current.currentCommit.toLowerCase().startsWith(v.commit.toLowerCase())) }));
  },
  backups: [] as BackupManifest[],
  logs: [] as LogEntry[],
  recoveryResult: null as any,
  showRecovery(result: any) {
    if (result?.code) this.recoveryResult = result;
  },
  currentPage: "dashboard" as "dashboard" | "versions" | "backups" | "settings" | "help" | "management",

  theme: loadTheme() as Theme,
  busy: false,
  isMaximized: false,

  // 「有操作正在进行」的权威标志：busy（单次异步锁）或 progress.active（长流程进度）任一为真即为真。
  // 升级是长流程，busy 会被 loadVersions 的 finally 误清，所以以 progress.active 为主判断依据，
  // 用此 computed 统一对外暴露，避免各页面各自判断导致锁不住。
  get operationActive(): boolean {
    return this.busy || this.progress.active;
  },

  // ComfyUI 进程运行状态：由前端 launch/stop 操作维护。
  // 用于 StatusBar / Dashboard 按钮切换"启动 ↔ 停止"态。
  comfyRunning: false,

  // 首屏检测中→数据就绪的淡入控制（reactive 共享给子组件）
  statusReady: false,
  backupsReady: false,
  systemInfoReady: false,

  setTheme(t: Theme) {
    this.theme = t;
    try {
      localStorage.setItem("comfyup-theme", t);
    } catch {}
    applyTheme(t);
  },
  toggleTheme() {
    this.setTheme(this.theme === "dark" ? "light" : "dark");
  },

  pushLog(entry: LogEntry) {
    if (!entry.time) {
      const now = new Date();
      entry.time = now.toLocaleTimeString("zh-CN", { hour12: false });
    }
    // 连续相同文本合并：避免下载进度等高频重复行刷屏。
    // 只在 level + text 都与上一条相同时才合并（计数+1），否则正常追加。
    const last = this.logs[this.logs.length - 1];
    if (last && last.level === entry.level && last.text === entry.text) {
      (last as any)._dupCount = ((last as any)._dupCount || 0) + 1;
      return; // 不追加新行
    }
    this.logs.push(entry);
    if (this.logs.length > 500) this.logs.shift();
  },
  clearLogs() {
    this.logs = [];
  },

  // 操作进度（备份/还原/升级共用）：active=false 时前端隐藏进度条
  progress: {
    active: false,
    percent: 0,
    label: "",
  },
  setProgress(percent: number, label: string) {
    progressGeneration++;
    this.progress.active = true;
    this.progress.percent = Math.max(0, Math.min(100, percent));
    if (label) this.progress.label = label;
  },
  // 进度结束：先停在 100% 停留 1.2s 再隐藏，避免一闪而过根本看不到完成态
  finishProgress() {
    const generation = ++progressGeneration;
    this.progress.percent = 100;
    setTimeout(() => {
      if (generation === progressGeneration) this.progress.active = false;
    }, 1200);
  },
  resetProgress() {
    progressGeneration++;
    this.progress.active = false;
    this.progress.percent = 0;
    this.progress.label = "";
  },
});

export function applyTheme(t: Theme) {
  const el = document.documentElement;
  if (t === "light") {
    el.classList.add("light");
    el.classList.remove("dark");
  } else {
    el.classList.add("dark");
    el.classList.remove("light");
  }
}

// 初始应用
applyTheme(store.theme);
