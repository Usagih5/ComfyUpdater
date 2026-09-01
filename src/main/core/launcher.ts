import { spawn } from "child_process";
import { join } from "path";
import { AppSettings } from "../../shared/types.js";
import { LogFn } from "./env.js";

// 启动 ComfyUI（不阻塞，脱离主进程独立运行）
// 用 Windows Terminal (wt.exe) 拉起，与桌面快捷方式一致：
//   start "" "wt.exe" -p "命令提示符" -d "<rootDir>" cmd /k "<bat>"
//
// 关键点：
//   1. wt.exe 是 0 字节的 App Execution Alias，spawn 直接调它经常失败
//   2. 用 cmd.exe + start "" 来启动是最稳的方案——start 本身就是 Windows 的"另开窗口执行"
//   3. 不设 windowsHide：否则子进程的 WT 窗口会被隐藏
export function launch(settings: AppSettings, mode: "gpu" | "cpu", onLog: LogFn): void {
  const bat = mode === "gpu" ? "run_nvidia_gpu.bat" : "run_cpu.bat";
  const target = join(settings.rootDir, bat);
  onLog("info", `启动 ${bat} ...`);

  // start "" 会新开一个 cmd 窗口来执行后面的命令，
  // 然后由它去拉起 wt.exe（Windows 自己处理 App Execution Alias 解析）
  const command = `start "" "wt.exe" -p "命令提示符" -d "${settings.rootDir}" cmd /k "${target}"`;
  const child = spawn(
    "cmd.exe",
    ["/c", command],
    {
      cwd: settings.rootDir,
      detached: true,
      stdio: "ignore",
      // 注意：不能 windowsHide=true，否则 start 拉起的 WT 窗口也会被隐藏
      // 静音 torch/pynvml 的 FutureWarning 刷屏（无害弃用警告）
      env: { ...process.env, PYTHONWARNINGS: "ignore" },
    }
  );
  child.unref();
  onLog("info", "已通过 Windows Terminal 启动，ComfyUI 控制台窗口将独立弹出");
}
