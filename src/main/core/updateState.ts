import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync } from "fs";
import { join } from "path";
import { AppSettings } from "../../shared/types.js";
import { backupRoot } from "./backup.js";

// 升级进度持久化：让「应用崩溃 / 进程被杀 / 断电」这类无法执行 catch 的中断，
// 也能在下次启动时被发现并恢复到升级前的环境。
//
// 为什么需要它：
// update 的兜底回滚写在 catch 里，但崩溃时 catch 根本不会执行 ——
// 代码会停在 git 切换中途（既不是旧版也不是新版），且没有任何提示。
// 有了这个文件，启动时就能知道「上次升级没走完」，进而主动回滚。

export type UpdatePhase = "backup" | "switch" | "deps";

export interface PendingUpdate {
  phase: UpdatePhase;
  beforeTag: string;
  beforeCommit: string;
  backupId: string | null;
  target: string;
  startedAt: string;
}

export function updateStatePath(rootDir: string): string {
  return join(backupRoot(rootDir), "_update_state.json");
}

export function readPendingUpdate(rootDir: string): PendingUpdate | null {
  const p = updateStatePath(rootDir);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf-8")) as PendingUpdate;
    // 结构校验：缺关键字段视为损坏，直接忽略（避免拿错误 commit 去回滚）
    if (!parsed || typeof parsed.beforeCommit !== "string" || !parsed.beforeCommit) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writePendingUpdate(rootDir: string, state: PendingUpdate): void {
  const dir = backupRoot(rootDir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(updateStatePath(rootDir), JSON.stringify(state, null, 2), "utf-8");
}

export function clearPendingUpdate(rootDir: string): void {
  try {
    const p = updateStatePath(rootDir);
    if (existsSync(p)) rmSync(p, { force: true });
  } catch {
    /* 清不掉不影响主流程 */
  }
}
