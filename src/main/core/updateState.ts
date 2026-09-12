import { readdirSync, existsSync, readFileSync, writeFileSync, rmSync, mkdirSync, renameSync, openSync, fsyncSync, closeSync } from "fs";
import { join } from "path";
import { randomUUID } from "crypto";
import { RestoreResult } from "../../shared/types.js";
import { environmentBackupRoot, environmentId } from "./environment.js";
import { safePath, validId } from "./backupSafety.js";

export type UpdatePhase = "backup" | "switch" | "deps";
export interface PendingUpdate {
  phase: UpdatePhase;
  beforeTag: string;
  beforeCommit: string;
  backupId: string | null;
  target: string;
  startedAt: string;
  environmentId?: string;
  status?: "preparing" | "executing" | "verifying" | "failed" | "partial" | "corrupt";
  result?: RestoreResult;
  error?: string;
  withDeps?: boolean;
  operation?: "update" | "restore";
}
export function updateStatePath(rootDir: string): string {
  return join(environmentBackupRoot(rootDir), "_update_state.json");
}
export function readPendingUpdate(rootDir: string): PendingUpdate | null {
  const p = updateStatePath(rootDir);
  if (!existsSync(p)) {
    // Old shared state has no trustworthy environment identity. Never execute it.
    if (!existsSync(join(rootDir, "..", "_comfyup_backups", "_update_state.json"))) return null;
    return corrupt("发现旧共享恢复记录，来源待确认；请先保留记录并人工确认环境");
  }
  try {
    safePath(p);
    const v = JSON.parse(readFileSync(p, "utf-8"));
    if (!v || !["backup", "switch", "deps"].includes(v.phase) || !/^[a-f0-9]{40}$/i.test(v.beforeCommit) ||
        typeof v.beforeTag !== "string" || typeof v.target !== "string" || !Number.isFinite(Date.parse(v.startedAt)) ||
        !(v.backupId === null || validId(v.backupId)) || v.environmentId !== environmentId(rootDir)) throw new Error("记录结构或环境身份无效");
    return v;
  } catch (e: any) { return corrupt(`恢复状态损坏，已保留原文件，禁止自动变更: ${e.message}`); }
}
function corrupt(error: string): PendingUpdate {
  return { phase: "backup", beforeTag: "", beforeCommit: "", backupId: null, target: "", startedAt: "", status: "corrupt", error };
}
export function writePendingUpdate(rootDir: string, state: PendingUpdate): void {
  const p = updateStatePath(rootDir);
  safePath(p);
  const existing = readPendingUpdate(rootDir);
  if (existing?.status === "corrupt") throw new Error(existing.error);
  mkdirSync(environmentBackupRoot(rootDir), { recursive: true });
  const temp = `${p}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ ...state, environmentId: environmentId(rootDir) }, null, 2), { encoding: "utf-8", flag: "wx" });
    const fd = openSync(temp, "r+");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, p);
  } finally { if (existsSync(temp)) rmSync(temp); }
}
export function abandonPendingUpdate(rootDir: string): string {
  const pending = readPendingUpdate(rootDir);
  if (!pending) throw new Error("没有待恢复任务");
  if (readdirSync(rootDir).some(name => name.startsWith(".comfyup-restore-") && existsSync(join(rootDir, name, "transaction-active")))) {
    throw new Error("中断目录替换事务尚未人工处理，不能解除阻断；请保留全部目录与记录");
  }
  if (pending.status === "corrupt") throw new Error("损坏或旧共享记录不能自动放弃，请保留文件并人工确认来源");
  const source = updateStatePath(rootDir);
  safePath(source);
  const record = `${source}.abandoned-${randomUUID()}.json`;
  renameSync(source, record); // Preserve the exact record; failure leaves blocking pending intact.
  return record;
}

export function clearPendingUpdate(rootDir: string): void {
  const p = updateStatePath(rootDir);
  safePath(p);
  if (existsSync(p)) rmSync(p); // Failure must reach the caller; do not report success.
}
