// 临时调试：验证「ComfyUI 运行中」检测（跑完即删）
import { spawn } from "child_process";
import { pathToFileURL } from "url";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const PROJ = join(dirname(fileURLToPath(import.meta.url)), "..");
const system = await import(pathToFileURL(join(PROJ, "dist-main", "main", "core", "system.js")).href);
const py = process.argv[2];
const root = process.argv[3];
if (!py || !root) { console.error("usage: node debug-detect.mjs <python.exe> <rootDir>"); process.exit(1); }

console.log("idle:", JSON.stringify(await system.isComfyUIRunning(root)));
const child = spawn(py, ["-hang"], { stdio: "ignore", windowsHide: true });
console.log("spawned pid", child.pid);
await new Promise((r) => setTimeout(r, 1500));
console.log("running:", JSON.stringify(await system.isComfyUIRunning(root)));
try { child.kill(); } catch {}
await new Promise((r) => setTimeout(r, 800));
console.log("after kill:", JSON.stringify(await system.isComfyUIRunning(root)));
process.exit(0);
