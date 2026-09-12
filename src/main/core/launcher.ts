import { spawn } from "child_process";
import { join } from "path";
import { existsSync } from "fs";
import { AppSettings } from "../../shared/types.js";
import { LogFn } from "./env.js";

// 启动 ComfyUI（不阻塞，脱离主进程独立运行）
// 用 Windows Terminal (wt.exe) 拉起，与桌面快捷方式一致：
//   wt.exe -p "命令提示符" -d "<rootDir>" cmd /k "<bat>"
//
// 关键点：
//   1. WindowsApps\wt.exe 是 0 字节的 App Execution Alias（重定向器），
//      直接 spawn 它在 detached 模式下会报"找不到网络路径"。
//   2. 正确做法：spawn cmd.exe，让 cmd 去解析 alias（跟用户在 cmd 里敲 wt 一样）。
//   3. 不设 windowsHide：否则 WT 窗口会被隐藏。
//   4. 必须监听 error 事件并把结果回传，否则启动失败会被静默吞掉（前端无反馈）。

export function launch(
  settings: AppSettings,
  mode: "gpu" | "cpu",
  onLog: LogFn
): Promise<{ ok: boolean; error?: string }> {
  const bat = mode === "gpu" ? "run_nvidia_gpu.bat" : "run_cpu.bat";
  const target = join(settings.rootDir, bat);
  if (!existsSync(target) || !existsSync(join(settings.rootDir, "python_embeded", "python.exe"))) {
    return Promise.resolve({ ok: false, error: "启动脚本或内嵌 Python 不存在" });
  }
  onLog("info", `启动 ${bat} ...`);

  // spawn cmd.exe 让它去执行 wt.exe（cmd 能正确解析 App Execution Alias）
  // 等价于用户在命令行里输入：wt -p "命令提示符" -d <dir> cmd /k <bat>
  return new Promise((resolve) => {
  const fail = (err: Error) => {
    onLog("error", `启动失败: ${err.message}`);
    resolve({ ok: false, error: err.message });
  };
  try {
  const child = spawn(
    process.env.comspec || "cmd.exe",
    ["/c", "wt.exe", "-p", "命令提示符", "-d", settings.rootDir, "cmd", "/k", target],
    {
      cwd: settings.rootDir,
      detached: true,
      stdio: "ignore",
      // 不能 windowsHide=true，否则 WT 窗口会被隐藏
      env: { ...process.env, PYTHONWARNINGS: "ignore" },
    }
  );

  // 关键：监听 error，把启动失败暴露给前端，否则静默吞掉无反馈
  child.once("error", fail);
  // 等待 cmd 完成交接；spawn 成功不代表 wt.exe 可用。
  child.once("exit", (code, signal) => {
    if (code !== 0) {
      fail(new Error(`Windows Terminal 启动命令失败 (${code ?? signal})`));
      return;
    }
    child.unref();
    onLog("info", "Windows Terminal 启动命令已完成，ComfyUI 就绪状态请查看控制台");
    resolve({ ok: true });
  });
  } catch (err: any) {
    fail(err instanceof Error ? err : new Error(String(err)));
  }
  });
}
