import { join } from "path";
import { createHash } from "crypto";
import { existsSync, readdirSync, writeFileSync, createReadStream } from "fs";
import { AppSettings } from "../../shared/types.js";
import { buildEnv, runAsync, LogFn, execFileAsync } from "./env.js";

export function pythonExe(settings: AppSettings): string {
  return join(settings.rootDir, "python_embeded", "python.exe");
}

export function requirementsPath(settings: AppSettings): string {
  return join(settings.rootDir, "ComfyUI", "requirements.txt");
}

// 导出 pip freeze 快照。
// 不经 shell 重定向（此前 `python -m pip freeze > 文件` 的参数拼接不加引号，
// 根目录路径含空格时会写到错误位置），改为捕获 stdout 后自己写文件。
export async function freezeSnapshot(
  settings: AppSettings,
  outPath: string,
  onLog: LogFn
): Promise<void> {
  const res = await execFileAsync(
    pythonExe(settings),
    ["-m", "pip", "freeze"],
    { cwd: settings.rootDir, env: buildEnv(settings), timeout: 120_000 }
  );
  if (res.code !== 0) throw new Error("pip freeze 失败");
  writeFileSync(outPath, res.stdout, "utf-8");
}

// requirements.txt 的 sha1（文件缺失/读不了返回空串）。
// 用于「目标版本依赖清单与上次成功安装一致时跳过 pip install」，
// 便携版全量依赖检查动辄几分钟，这一步是升级耗时的常量大头。
export function requirementsHash(settings: AppSettings): Promise<string> {
  return new Promise((resolve) => {
    const hash = createHash("sha1");
    const stream = createReadStream(requirementsPath(settings));
    stream.on("data", (d) => hash.update(d));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", () => resolve(""));
  });
}

// 按 requirements.txt 更新依赖
export async function installRequirements(settings: AppSettings, onLog: LogFn): Promise<void> {
  const env = buildEnv(settings);
  // pip 把 notice / warning / progress 全写到 stderr，不能当 error 处理。
  // 否则 "[notice] A new release of pip is available" 会标红刷屏。
  const code = await runAsync(
    pythonExe(settings),
    ["-m", "pip", "install", "-r", requirementsPath(settings)],
    { cwd: settings.rootDir, env, stderrLevel: "info" },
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
    { cwd: settings.rootDir, env, stderrLevel: "info" },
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
