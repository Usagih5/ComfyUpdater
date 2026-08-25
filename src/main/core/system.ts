import os from "os";
import { exec } from "child_process";
import { promisify } from "util";
import si from "systeminformation";
import type { SystemInfo } from "../../shared/types.js";

const execAsync = promisify(exec);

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

  // 四路并行：CPU 型号、GPU 列表、CPU 温度、nvidia-smi 温度
  // 总耗时 ≈ max(各项) 而不是 sum；之前串行 3~6s+ 现在 <1.5s
  const [cpuData, graphics, cpuTempC, nvidiaTemp] = await Promise.all([
    si.cpu(),
    si.graphics(),
    getCpuTemp(),
    getNvidiaTemp(),
  ]);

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
