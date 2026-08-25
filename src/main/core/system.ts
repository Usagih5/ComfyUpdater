import os from "os";
import { exec } from "child_process";
import { promisify } from "util";
import si from "systeminformation";
import type { SystemInfo } from "../../shared/types.js";

const execAsync = promisify(exec);

async function wmicCpuTemp(): Promise<number | null> {
  try {
    const { stdout } = await execAsync(
      'wmic /namespace:\\\\root\\\\wmi PATH MSAcpi_ThermalZoneTemperature Get CurrentTemperature /value'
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

  // CPU 型号
  const cpuData = await si.cpu();
  const cpuModel = cpuData.brand || cpuData.manufacturer + " " + cpuData.brand || "Unknown CPU";

  // GPU 型号（列出全部显卡：核显 + 独显）
  const graphics = await si.graphics();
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
  const gpuModel = primaryGpu ? primaryGpu.model : "Unknown GPU";
  const gpuTempC = primaryGpu ? primaryGpu.tempC : null;

  // CPU 温度：优先 systeminformation，读不到再用 Windows WMI
  let cpuTempC: number | null = null;
  try {
    const temp = await si.cpuTemperature();
    if (typeof temp.main === "number" && temp.main > 0) cpuTempC = Math.round(temp.main);
  } catch {
    // ignore
  }
  if (cpuTempC === null && os.platform() === "win32") {
    cpuTempC = await wmicCpuTemp();
  }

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
