import { spawn } from "child_process";
import { join } from "path";
import { AppSettings } from "../../shared/types.js";
import { LogFn } from "./env.js";

// 启动 ComfyUI（不阻塞，脱离主进程独立运行）
export function launch(settings: AppSettings, mode: "gpu" | "cpu", onLog: LogFn): void {
  const bat = mode === "gpu" ? "run_nvidia_gpu.bat" : "run_cpu.bat";
  const target = join(settings.rootDir, bat);
  onLog("info", `启动 ${bat} ...`);

  const child = spawn(
    "cmd.exe",
    ["/c", "start", "", target],
    {
      cwd: settings.rootDir,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      // 静音 torch/pynvml 的 FutureWarning 刷屏（无害弃用警告）
      env: { ...process.env, PYTHONWARNINGS: "ignore" },
    }
  );
  child.unref();
  onLog("info", "已请求启动，ComfyUI 控制台窗口将独立弹出");
}
