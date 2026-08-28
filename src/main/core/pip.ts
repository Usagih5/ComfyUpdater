import { join } from "path";
import { existsSync, readdirSync } from "fs";
import { AppSettings } from "../../shared/types.js";
import { buildEnv, runAsync, LogFn, execFileAsync } from "./env.js";

export function pythonExe(settings: AppSettings): string {
  return join(settings.rootDir, "python_embeded", "python.exe");
}

export function requirementsPath(settings: AppSettings): string {
  return join(settings.rootDir, "ComfyUI", "requirements.txt");
}

// 导出 pip freeze 快照
export async function freezeSnapshot(
  settings: AppSettings,
  outPath: string,
  onLog: LogFn
): Promise<void> {
  const env = buildEnv(settings);
  const code = await runAsync(
    pythonExe(settings),
    ["-m", "pip", "freeze", ">", outPath],
    { cwd: settings.rootDir, env, shell: true },
    onLog
  );
  if (code !== 0) throw new Error("pip freeze 失败");
}

// 按 requirements.txt 更新依赖
export async function installRequirements(settings: AppSettings, onLog: LogFn): Promise<void> {
  const env = buildEnv(settings);
  const code = await runAsync(
    pythonExe(settings),
    ["-m", "pip", "install", "-r", requirementsPath(settings)],
    { cwd: settings.rootDir, env },
    onLog
  );
  if (code !== 0) throw new Error("pip install -r requirements.txt 失败");
}

// 按快照文件回装依赖
export async function installSnapshot(
  settings: AppSettings,
  snapshotPath: string,
  onLog: LogFn
): Promise<void> {
  const env = buildEnv(settings);
  const code = await runAsync(
    pythonExe(settings),
    ["-m", "pip", "install", "-r", snapshotPath],
    { cwd: settings.rootDir, env },
    onLog
  );
  if (code !== 0) throw new Error("pip install -r snapshot 失败");
}

// 探测 torch 版本（零进程启动：直接读 site-packages 的 dist-info 目录名，
// 避免 import torch 加载 CUDA 库导致主进程同步阻塞数秒）
export async function detectTorch(settings: AppSettings): Promise<string> {
  const site = join(
    settings.rootDir,
    "python_embeded",
    "Lib",
    "site-packages"
  );
  try {
    if (existsSync(site)) {
      const entries = readdirSync(site);
      // torch-2.8.0+cu126.dist-info / torch-2.8.0.dist-info
      const m = entries.find((e) => /^torch-\d.+\.dist-info$/i.test(e));
      if (m) return m.replace(/^torch-/i, "").replace(/\.dist-info$/i, "");
    }
  } catch {
    /* 落到异步探测 */
  }
  // 兜底：异步跑 python（不再用同步阻塞）
  // 必须 try/catch：execFileAsync 在 spawn 阶段失败（python.exe 缺失、损坏、
  // 被占用）时是 reject 而非返回非 0 code，异常会一路冒泡让整个备份失败。
  // torch 版本只是元信息，探测不到应返回空串，绝不能阻断备份。
  try {
    const res = await execFileAsync(
      pythonExe(settings),
      ["-c", "import torch; print(torch.__version__)"],
      { cwd: settings.rootDir, env: buildEnv(settings), timeout: 30000 }
    );
    return res.code === 0 ? res.stdout.trim() : "";
  } catch {
    return "";
  }
}

// 探测 python 版本（异步，不阻塞主进程）
export async function detectPython(settings: AppSettings): Promise<string> {
  try {
    const res = await execFileAsync(pythonExe(settings), ["--version"], {
      timeout: 10000,
    });
    return res.code === 0 ? res.stdout.trim() : "";
  } catch {
    return "";
  }
}
