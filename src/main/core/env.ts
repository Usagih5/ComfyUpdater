import { spawn, SpawnOptions, ChildProcess, execFile } from "child_process";
import { AppSettings } from "../../shared/types.js";

// progress 为特殊的"伪日志级别"：不进日志列表，只用于驱动渲染侧进度条。
// 约定 text 格式为 "百分比|阶段描述"，如 "42|备份 python 依赖"。
export type LogLevel = "info" | "warn" | "error" | "progress";
export type LogFn = (level: LogLevel, text: string) => void;

// 异步执行并捕获输出（替代 execFileSync，避免阻塞主进程事件循环）
export function execFileAsync(
  cmd: string,
  args: string[],
  options: SpawnOptions & { timeout?: number }
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: 20000, windowsHide: true, ...options },
      (err, stdout, stderr) => {
        resolve({
          code: err ? 1 : 0,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      }
    );
  });
}

// 构建带代理注入的环境变量
export function buildEnv(settings: AppSettings, cwd?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (settings.proxyHost && settings.proxyPort) {
    const proxy = `http://${settings.proxyHost}:${settings.proxyPort}`;
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
    env.http_proxy = proxy;
    env.https_proxy = proxy;
  }
  if (cwd) {
    env.PWD = cwd;
  }
  return env;
}

// 流式执行命令，逐行回调日志。
// stderrLevel：stderr 输出按什么级别记录。git 把进度/位移提示都写到 stderr，
// 按默认 error 记录会让成功的操作满屏红字，git 命令应传 "info"。
export function runStream(
  cmd: string,
  args: string[],
  options: SpawnOptions & { stderrLevel?: "info" | "error" },
  onLog: LogFn,
  onExit?: (code: number | null) => void
): ChildProcess {
  const stderrLevel = options.stderrLevel === "info" ? "info" : "error";
  const child = spawn(cmd, args, { ...options, env: options.env || process.env });

  const handle = (data: Buffer) => {
    const text = data.toString().replace(/\r?\n$/, "");
    if (text) onLog("info", text);
  };
  child.stdout?.on("data", handle);
  child.stderr?.on("data", (data: Buffer) => {
    const text = data.toString().replace(/\r?\n$/, "");
    if (text) onLog(stderrLevel, text);
  });

  child.on("error", (err) => onLog("error", `进程错误: ${err.message}`));
  child.on("close", (code) => {
    if (code !== 0) onLog("error", `命令退出码: ${code}`);
    onExit?.(code);
  });

  return child;
}

// 等待命令结束，返回退出码
export function runAsync(
  cmd: string,
  args: string[],
  options: SpawnOptions & { stderrLevel?: "info" | "error" },
  onLog?: LogFn
): Promise<number> {
  return new Promise((resolve) => {
    const child = runStream(
      cmd,
      args,
      options,
      onLog ||
        (() => {}),
      (code) => resolve(code ?? -1)
    );
    void child;
  });
}
