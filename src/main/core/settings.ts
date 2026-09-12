import { app } from "electron";
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from "fs";
import { randomUUID } from "crypto";
import { join } from "path";
import { AppSettings } from "../../shared/types.js";

const SETTINGS_FILE = "settings.json";

export function settingsPath(): string {
  const dir = app.getPath("userData");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return join(dir, SETTINGS_FILE);
}

export const DEFAULT_SETTINGS: AppSettings = {
  rootDir: "O:\\ComfyUI_cu126",
  proxyHost: "127.0.0.1",
  proxyPort: "7897",
  windowWidth: 1600,
  windowHeight: 1200,
};

export function normalizeSettings(value: unknown): AppSettings {
  const raw = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  const text = (key: "rootDir" | "proxyHost" | "proxyPort") =>
    typeof raw[key] === "string" && !raw[key].includes("\0")
      ? raw[key].trim() : DEFAULT_SETTINGS[key];
  const size = (key: "windowWidth" | "windowHeight", min: number) => {
    const n = raw[key];
    return typeof n === "number" && Number.isFinite(n) && n > 0
      ? Math.max(min, Math.min(16384, Math.floor(n))) : DEFAULT_SETTINGS[key];
  };
  const port = text("proxyPort");
  return {
    ...raw,
    rootDir: text("rootDir") || DEFAULT_SETTINGS.rootDir,
    proxyHost: text("proxyHost"),
    proxyPort: port === "" || (/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)
      ? port : DEFAULT_SETTINGS.proxyPort,
    windowWidth: size("windowWidth", 960),
    windowHeight: size("windowHeight", 640),
  };
}

export function loadSettings(): AppSettings {
  try {
    const path = settingsPath();
    if (!existsSync(path)) return DEFAULT_SETTINGS;
    const raw = readFileSync(path, "utf-8");
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: AppSettings): void {
  const path = settingsPath();
  const temp = `${path}.${randomUUID()}.tmp`;
  let created = false;
  try {
    writeFileSync(temp, "", { encoding: "utf-8", flag: "wx" });
    created = true;
    writeFileSync(temp, JSON.stringify(normalizeSettings(settings), null, 2), "utf-8");
    renameSync(temp, path);
  } finally {
    if (created && existsSync(temp)) {
      try { unlinkSync(temp); } catch { /* Preserve the original write/rename error. */ }
    }
  }
}
