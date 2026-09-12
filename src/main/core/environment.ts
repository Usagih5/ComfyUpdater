import { createHash } from "crypto";
import { realpathSync } from "fs";
import { resolve, join } from "path";

// M0 manages fixed locations. Moving/importing an environment requires explicit
// confirmation (not implemented); never silently adopt sibling/legacy backups.
export function environmentId(rootDir: string): string {
  let path = resolve(rootDir);
  try { path = realpathSync.native(path); } catch { /* A missing environment still has a distinct identity. */ }
  if (process.platform === "win32") path = path.toLowerCase();
  return createHash("sha256").update(path).digest("hex");
}
export function environmentBackupRoot(rootDir: string): string {
  return join(rootDir, "..", "_comfyup_backups", "environments", environmentId(rootDir));
}
