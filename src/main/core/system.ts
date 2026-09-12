import os from "os";
import { join } from "path";
import { exec } from "child_process";
import { promisify } from "util";
import si from "systeminformation";
import type { SystemInfo } from "../../shared/types.js";

const execAsync = promisify(exec);

// 自动关闭 ComfyUI 相关进程（升级/还原前经用户确认后调用）。
// taskkill /T 连子进程一起结束；杀完轮询确认真正退出（句柄释放可能有延迟），
// 最多等 8 秒，等不到视为失败交还用户处理。
export async function closeComfyUIProcesses(
  rootDir: string
): Promise<{ ok: boolean; killed: number; error?: string }> {
  try {
    const { running, pids } = await isComfyUIRunning(rootDir);
    if (!running) return { ok: true, killed: 0 };
    for (const pid of pids) {
      await new Promise<void>((resolve) => {
        const child = exec(`taskkill /PID ${pid} /T /F`, { windowsHide: true }, () => resolve());
        void child;
      });
    }
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const now = await isComfyUIRunning(rootDir);
      if (!now.running) return { ok: true, killed: pids.length };
    }
    return { ok: false, killed: 0, error: "进程未能退出，请手动关闭后重试" };
  } catch (e: any) {
    return { ok: false, killed: 0, error: e?.message || String(e) };
  }
}

// 检测 ComfyUI 是否正在运行：查找可执行文件位于 <rootDir>/python_embeded 的进程。
// 升级/还原会覆盖 python_embeded 与 site-packages，Windows 会锁定运行中的
// 可执行文件和已加载的模块，带锁操作会失败甚至产出混合状态，必须提前阻断。
// 检测失败抛错：未知不等于未运行，调用方必须拒绝覆盖/关闭成功的判断。
export async function isComfyUIRunning(
  rootDir: string
): Promise<{ running: boolean; pids: number[] }> {
  try {
    // 用 -EncodedCommand 传脚本：嵌套引号经 cmd.exe 转发时会被拆解，
    // 直接 -Command "..." 在 $() 插值处会碎掉（实测确认）
    const script = [
      `$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Filter "Name='python.exe' or Name='pythonw.exe'" -ErrorAction Stop |`,
      `ForEach-Object { "$($_.ProcessId)|$($_.ExecutablePath)" }`,
    ].join(" ");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const { stdout } = await execAsync(`powershell -NoProfile -EncodedCommand ${encoded}`, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    });
    const prefix = join(rootDir, "python_embeded").toLowerCase();
    const pids: number[] = [];
    for (const line of String(stdout || "").split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\|(.+)$/);
      if (!line.trim()) continue;
      if (!m || !m[2].trim() || !Number.isSafeInteger(Number(m[1])) || Number(m[1]) <= 0) {
        throw new Error("进程列表不完整或不可读");
      }
      const exePath = m[2].trim().toLowerCase();
      if (exePath && exePath.startsWith(prefix.toLowerCase() + "\\")) {
        pids.push(Number(m[1]));
      }
    }
    return { running: pids.length > 0, pids };
  } catch (err: any) {
    throw new Error(`无法确认 ComfyUI 进程状态，请重试或检查进程查询权限: ${err?.message || err}`);
  }
}

// Default portable endpoint only: a responding foreign service is never readiness.
export async function getComfyUIServiceState(rootDir: string): Promise<{ running: boolean; ready: boolean; portOccupied: boolean }> {
  const processes = await isComfyUIRunning(rootDir);
  const script = "$ErrorActionPreference='Stop'; Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq 8188 | Select-Object -ExpandProperty OwningProcess";
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const { stdout } = await execAsync(`powershell -NoProfile -EncodedCommand ${encoded}`, { encoding: "utf8", windowsHide: true, timeout: 10000 });
  const owners = String(stdout).trim().split(/\s+/).filter(Boolean).map(Number);
  if (owners.some(p => !Number.isSafeInteger(p) || p <= 0)) throw new Error("无法确认端口归属");
  const owned = owners.length > 0 && owners.every(p => processes.pids.includes(p));
  let ready = false;
  if (owned) {
    try {
      const response = await fetch("http://127.0.0.1:8188/queue", { signal: AbortSignal.timeout(2000), redirect: "error" });
      const body = await response.json() as any;
      ready = response.ok && Array.isArray(body.queue_running) && Array.isArray(body.queue_pending);
    } catch { /* A listener is not necessarily a ready ComfyUI service. */ }
  }
  return { running: processes.running, ready, portOccupied: owners.length > 0 };
}

// 给可能慢的外部命令加硬超时，避免阻塞首屏（wmic/nvidia-smi 在某些机器上 3~6s 才返回）
function execWithTimeout(cmd: string, ms: number): Promise<string> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: string) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    const child = exec(cmd, { encoding: "utf8", windowsHide: true }, (_err, stdout) => finish(stdout || ""));
    setTimeout(() => {
      if (!done) {
        try { child.kill(); } catch { /* ignore */ }
        finish("");
      }
    }, ms);
  });
}

async function runCmd(cmd: string, ms = 2000): Promise<string> {
  try {
    return await execWithTimeout(cmd, ms);
  } catch {
    return "";
  }
}

async function getNvidiaTemp(): Promise<number | null> {
  const out = await runCmd(
    'nvidia-smi --query-gpu=temperature.gpu --format=csv,noheader,nounits',
    2000
  );
  if (!out) return null;
  const vals = out.split("\n").map((s) => parseFloat(s.trim())).filter((n) => !Number.isNaN(n) && n > 0);
  return vals.length ? Math.round(vals[0]) : null;
}

// ---------- LibreHardwareMonitor WMI 探测 ----------
// 用户安装并运行 LHM 后，它会把真实传感器温度发布到 root/LibreHardwareMonitor。
// 这里读取 Temperature 类传感器，作为 CPU / AMD 核显温度的兜底数据源。
// 探测结果做缓存：没装 LHM 时 60s 内不再尝试（避免每次轮询都白跑一次失败的 WMI 查询）。
let lhmCache: { at: number; sensors: { parent: string; name: string; value: number }[] | null } | null = null;

async function lhmTemperatureSensors(): Promise<{ parent: string; name: string; value: number }[] | null> {
  const ttl = lhmCache?.sensors ? 5000 : 60_000;
  if (lhmCache && Date.now() - lhmCache.at < ttl) return lhmCache.sensors;
  try {
    // 用 -EncodedCommand 传脚本，避免嵌套引号被 cmd.exe 拆碎
    const script =
      `Get-CimInstance -Namespace root/LibreHardwareMonitor -ClassName Sensor ` +
      `-Filter "SensorType='Temperature'" | ` +
      `ForEach-Object { "{0}|{1}|{2}" -f $_.Parent, $_.Name, $_.Value }`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const { stdout } = await execAsync(`powershell -NoProfile -EncodedCommand ${encoded}`, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 4000,
    });
    const sensors: { parent: string; name: string; value: number }[] = [];
    for (const line of String(stdout || "").split(/\r?\n/)) {
      const m = line.trim().match(/^(\/[^\s|]+)\|([^|]+)\|([0-9.eE+-]+)$/);
      if (!m) continue;
      const v = parseFloat(m[3]);
      if (Number.isFinite(v) && v > -40 && v < 150) {
        sensors.push({ parent: m[1], name: m[2], value: v });
      }
    }
    lhmCache = { at: Date.now(), sensors: sensors.length ? sensors : null };
    return lhmCache.sensors;
  } catch {
    lhmCache = { at: Date.now(), sensors: null };
    return null;
  }
}

// 从 LHM 传感器里挑 CPU 温度：优先 Tctl/Tdie/Package（封装温度），否则取第一个 CPU 传感器
function lhmCpuTemp(sensors: { parent: string; name: string; value: number }[] | null): number | null {
  if (!sensors) return null;
  const cpu = sensors.filter((s) => s.parent.includes("/cpu"));
  if (!cpu.length) return null;
  const pkg = cpu.find((s) => /tctl|tdie|package/i.test(s.name));
  return Math.round((pkg ?? cpu[0]).value);
}

// 从 LHM 传感器里按 GPU 分组挑温度（优先 GPU Core / GPU Temperature）
function lhmGpuTemps(sensors: { parent: string; name: string; value: number }[] | null): number[] {
  if (!sensors) return [];
  const byParent = new Map<string, number>();
  for (const s of sensors) {
    if (!s.parent.includes("/gpu")) continue;
    const preferred = /gpu core|gpu temperature/i.test(s.name);
    const existing = byParent.get(s.parent);
    // 每块 GPU 取第一个命中的优先传感器；没有优先名时取第一个
    if (existing === undefined || (preferred && !/gpu core|gpu temperature/i.test(s.name))) {
      if (existing === undefined || preferred) byParent.set(s.parent, Math.round(s.value));
    }
  }
  return Array.from(byParent.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, v]) => v);
}

async function getCpuTemp(): Promise<number | null> {
  try {
    const temp = await si.cpuTemperature();
    if (typeof temp.main === "number" && temp.main > 0) return Math.round(temp.main);
  } catch { /* ignore */ }

  if (os.platform() === "win32") {
    // wmic 经常被卡住，仅作短超时兜底；超时则返回 null（CPU 温度降级为可选字段，不阻塞主流程）
    const out = await runCmd(
      'wmic /namespace:\\\\root\\\\wmi PATH MSAcpi_ThermalZoneTemperature Get CurrentTemperature /value',
      1200
    );
    const m = out.match(/CurrentTemperature=(\d+)/);
    if (m) {
      const k = parseInt(m[1], 10);
      return Math.round(k / 10 - 273.15);
    }
  }
  return null;
}

async function wmicCpuTemp(): Promise<number | null> {
  try {
    const stdout = await execWithTimeout(
      'wmic /namespace:\\\\root\\\\wmi PATH MSAcpi_ThermalZoneTemperature Get CurrentTemperature /value',
      1200
    );
    const m = stdout.match(/CurrentTemperature=(\d+)/);
    if (m) {
      const k = parseInt(m[1], 10);
      // 值是开尔文温度的 10 倍，例如 3272 => 327.2K => 54.05°C
      return Math.round(k / 10 - 273.15);
    }
  } catch {
    /* ignore */
  }
  return null;
}

export async function getSystemInfo(): Promise<SystemInfo> {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = totalBytes - freeBytes;

  // 五路并行：CPU 型号、GPU 列表、CPU 温度、nvidia-smi 温度、LHM 传感器
  // 总耗时 ≈ max(各项) 而不是 sum；之前串行 3~6s+ 现在 <1.5s
  const [cpuData, graphics, cpuTempC0, nvidiaTemp, lhmSensors] = await Promise.all([
    si.cpu(),
    si.graphics(),
    getCpuTemp(),
    getNvidiaTemp(),
    lhmTemperatureSensors(),
  ]);

  let cpuTempC = cpuTempC0;
  // 标准接口拿不到 CPU 温度（多数主板不向普通权限开放 ACPI）时，用 LHM 的真实传感器兜底
  if (cpuTempC === null) {
    cpuTempC = lhmCpuTemp(lhmSensors);
  }

  const cpuModel = cpuData.brand || cpuData.manufacturer + " " + cpuData.brand || "Unknown CPU";

  // GPU 型号（列出全部显卡：核显 + 独显）
  const gpus = (graphics.controllers || [])
    .map((g) => ({
      model: g.model || g.name || "Unknown GPU",
      vramMB: typeof g.vram === "number" && g.vram > 0 ? g.vram : null,
      tempC: typeof g.temperatureGpu === "number" ? g.temperatureGpu : null,
    }))
    .filter((g) => g.model && g.model !== "Unknown GPU");
  // 兼容旧字段：取第一个有显存的，没有则取第一个
  const primaryGpu =
    gpus.find((g) => g.vramMB && g.vramMB > 0) || gpus[0] || null;

  // GPU 温度：优先 nvidia-smi，否则用控制器自带数据
  if (nvidiaTemp !== null) {
    gpus.forEach((g) => {
      if (!g.tempC && /nvidia/i.test(g.model)) {
        g.tempC = nvidiaTemp;
      }
    });
  }
  // 仍缺温度的显卡用 LHM 传感器兜底。只在「缺温度的控制器数量 == LHM 的 GPU 数量」时
  // 按顺序配对，避免多卡时温度填错位置。
  const missingTemp = gpus.filter((g) => !g.tempC);
  const lhmGpus = lhmGpuTemps(lhmSensors);
  if (missingTemp.length > 0 && missingTemp.length === lhmGpus.length) {
    missingTemp.forEach((g, i) => {
      g.tempC = lhmGpus[i];
    });
  }
  const primaryGpuWithTemp =
    gpus.find((g) => g.tempC && g.tempC > 0) || primaryGpu;
  const gpuModel = primaryGpuWithTemp ? primaryGpuWithTemp.model : "Unknown GPU";
  const gpuTempC = primaryGpuWithTemp ? primaryGpuWithTemp.tempC : null;

  return {
    cpuModel: cpuModel.replace(/\s+/g, " ").trim(),
    cpuTempC,
    gpus,
    gpuModel,
    gpuTempC,
    memoryTotalGB: totalBytes / 1024 / 1024 / 1024,
    memoryUsedGB: usedBytes / 1024 / 1024 / 1024,
    memoryUsagePercent: Math.round((usedBytes / totalBytes) * 100),
    timestamp: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
  };
}
