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
  backups: [] as BackupManifest[],
  logs: [] as LogEntry[],
  currentPage: "dashboard" as "dashboard" | "versions" | "backups" | "settings" | "help",

  theme: loadTheme() as Theme,
  busy: false,
  isMaximized: false,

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
    this.logs.push(entry);
    if (this.logs.length > 500) this.logs.shift();
  },
  clearLogs() {
    this.logs = [];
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
