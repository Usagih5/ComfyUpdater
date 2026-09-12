import { join } from "path";
import { existsSync } from "fs";
import { AppSettings, RestoreResult } from "../../shared/types.js";
import { LogFn } from "./env.js";
import * as backup from "./backup.js";
import * as pip from "./pip.js";
import * as git from "./git.js";
import { PendingUpdate, writePendingUpdate, clearPendingUpdate } from "./updateState.js";

export const recoveryDependencies = {
  restore: backup.restoreBackup,
  install: pip.installSnapshot,
  popStash: git.popOwnedStash,
  write: writePendingUpdate,
  clear: clearPendingUpdate,
};
// Shared by automatic rollback and restart recovery. A non-throwing git-only
// restore never implies that Python was restored. A freeze is best-effort only.
export async function recoverOperation(s: AppSettings, pending: PendingUpdate, log: LogFn,
  deps = recoveryDependencies): Promise<RestoreResult> {
  const result: RestoreResult = { code: "skipped", python: "skipped", plugins: "skipped", config: "skipped", success: false, message: "", errors: [] };
  if (pending.status === "corrupt") throw new Error(pending.error || "恢复记录损坏");
  deps.write(s.rootDir, { ...pending, status: "executing" });
  try {
    if (pending.phase !== "backup") {
      if (!pending.backupId) throw new Error("缺少本次备份记录，禁止猜测恢复来源");
      try {
        Object.assign(result, await deps.restore(s, pending.backupId, log));
        // Only replay updater-owned stashes after archive restore, not before it.
        const remaining = pending.operation === "restore" ? 0 : await deps.popStash(s, log);
        if (remaining) throw new Error(`仍有 ${remaining} 条本地改动保留在 stash，请处理冲突后重试`);
      } catch (e: any) { result.code = "failed"; result.errors.push(e.message); }
      if (result.python !== "ok" && pending.phase === "deps" && pending.withDeps !== false) {
        const snap = join(backup.backupRoot(s.rootDir), pending.backupId, "pip_freeze.txt");
        try {
          if (!existsSync(snap)) throw new Error("缺少本次操作的 pip 快照，不能使用其他操作的快照");
          await deps.install(s, snap, log);
          result.python = "best-effort";
          log("warn", "pip 快照已回装（尽力恢复，不删除新增包，不保证离线精确复原）");
        } catch (e: any) { result.python = "failed"; result.errors.push(e.message); }
      }
    }
    result.success = !result.errors.length;
    result.message = result.success
      ? (result.python === "best-effort" ? "代码已恢复；依赖快照已尽力回装，不保证精确复原" : pending.phase === "backup" ? "中断发生于变更前，环境未修改" : "备份范围内恢复完成；未包含的组件保持原样")
      : `部分恢复或恢复失败: ${result.errors.join("; ")}`;
    deps.write(s.rootDir, { ...pending, status: result.success ? "verifying" : result.code === "ok" ? "partial" : "failed", result });
    if (result.success) deps.clear(s.rootDir);
  } catch (e: any) {
    result.success = false;
    result.errors.push(e.message);
    result.message = `恢复未完成: ${result.errors.join("; ")}`;
    deps.write(s.rootDir, { ...pending, status: "failed", error: e.message, result });
  }
  log(result.success ? "info" : "error", result.message);
  return result;
}
