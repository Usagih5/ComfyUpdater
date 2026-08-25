export interface BackupManifest {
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
