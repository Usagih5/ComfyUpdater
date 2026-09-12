export type ComponentStatus = "ok" | "failed" | "skipped" | "best-effort";
export interface RestoreResult {
  code: ComponentStatus;
  python: ComponentStatus;
  plugins: ComponentStatus;
  config: ComponentStatus;
  success: boolean;
  message: string;
  errors: string[];
}

export interface BackupManifest {
  formatVersion?: number;
  environmentId?: string;
  sourceRoot?: string;
  components?: { code: boolean; python: boolean; plugins: boolean; config: boolean; excluded: string[] };
  checksums?: Record<string, string>;
  id: string;
  createdAt: string;
  comfyuiTag: string; // 如 v0.30.0 或 "master"
  comfyuiCommit: string;
  torchVersion: string; // 如 2.11.0+cu126
  pipSnapshotPath: string; // 相对备份内 freeze 文件
  sizeBytes: number;
  type: "full" | "git-only";
}

export interface VersionInfo {
  tag: string; // v0.33.3 或 "master"
  isStable: boolean;
  isCurrent: boolean;
  commit?: string; // 短哈希
  publishedAt?: string; // ISO 日期
  sizeBytes?: number; // release 源码包大小，0 表示未知
}

export interface OpResult {
  success: boolean;
  step: string;
  message: string;
}

export interface LogEntry {
  time: string;
  level: "info" | "warn" | "error";
  text: string;
}

export interface AppSettings {
  rootDir: string;
  proxyHost: string; // 默认 127.0.0.1
  proxyPort: string; // 默认 7897
  windowWidth: number; // 默认 1600
  windowHeight: number; // 默认 1200
}

export interface DetectResult {
  valid: boolean;
  rootDir: string;
  hasPython: boolean;
  pythonPath: string;
  pythonVersion: string;
  hasGitRepo: boolean;
  hasUpdateScripts: boolean;
  torchVersion: string;
  currentTag: string;
  currentCommit: string;
  issues: string[];
  dataDirsProtected?: boolean; // 数据目录是否被 .gitignore 保护（undefined=未检查/未知）
  protectionCheck?: ProtectionCheck; // 最近一次保护检查的详细结果
  comfyuiRunning?: boolean; // ComfyUI 是否正在运行（升级/还原会被文件锁阻断，自检提前标红）
}

// 数据目录保护检查结果
// 注意：此接口定义在 shared 层而非 detector.ts —— detector 已 import 本文件，
// 若在此处 import detector 会形成循环依赖。
export interface ProtectionCheck {
  ok: boolean; // true=检查成功执行；false=检查无法执行（结果不可信）
  risky: string[]; // 处于风险中的数据目录，如 ["models/", "user/"]
  error?: string; // 检查失败的原因
  samples?: string[]; // 会被删除的文件路径样例（供用户确认）
}

export interface StatusSnapshot {
  rootDir: string;
  currentTag: string;
  currentCommit: string;
  torchVersion: string;
  pythonVersion: string;
  backupCount: number;
}

export interface GpuInfo {
  model: string;
  vramMB: number | null;
  tempC: number | null;
}

export interface SystemInfo {
  cpuModel: string;
  cpuTempC: number | null;
  gpus: GpuInfo[];
  gpuModel: string;
  gpuTempC: number | null;
  memoryTotalGB: number;
  memoryUsedGB: number;
  memoryUsagePercent: number;
  timestamp: string;
}
