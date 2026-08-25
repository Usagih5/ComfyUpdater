import os from "os";
import { exec } from "child_process";
import { promisify } from "util";
import si from "systeminformation";
import type { SystemInfo } from "../../shared/types.js";

const execAsync = promisify(exec);

async function runCmd(cmd: string): Promise<string> {
  try {
    const { stdout } = await execAsync(cmd, { encoding: "utf8", windowsHide: true });
    return stdout || "";
  } catch {
    return "";
  }
}

async function getNvidiaTemp(): Promise<number | null> {
  const out = await runCmd(
    'nvidia-smi --query-gpu=temperature.gpu --format=csv,noheader,nounits'
  );
  const vals = out.split("\n").map((s) => parseFloat(s.trim())).filter((n) => !Number.isNaN(n) && n > 0);
  return vals.length ? Math.round(vals[0]) : null;
}

async function getCpuTemp(): Promise<number | null> {
  try {
    const temp = await si.cpuTemperature();
    if (typeof temp.main === "number" && temp.main > 0) return Math.round(temp.main);
  } catch { /* ignore */ }

  if (os.platform() === "win32") {
    const out = await runCmd(
      'wmic /namespace:\\\\root\\\\wmi PATH MSAcpi_ThermalZoneTemperature Get CurrentTemperature /value'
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

  // CPU 温度
  const cpuTempC = await getCpuTemp();

  // GPU 温度：优先 nvidia-smi，否则用控制器自带数据
  const nvidiaTemp = await getNvidiaTemp();
  gpus.forEach((g) => {
    if (!g.tempC && /nvidia/i.test(g.model) && nvidiaTemp) {
      g.tempC = nvidiaTemp;
    }
  });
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
