import { app } from "electron";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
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

export function loadSettings(): AppSettings {
  try {
    const path = settingsPath();
    if (!existsSync(path)) return DEFAULT_SETTINGS;
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      windowWidth: parsed.windowWidth ?? DEFAULT_SETTINGS.windowWidth,
      windowHeight: parsed.windowHeight ?? DEFAULT_SETTINGS.windowHeight,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: AppSettings): void {
  try {
    const path = settingsPath();
    writeFileSync(path, JSON.stringify(settings, null, 2), "utf-8");
  } catch {
    // ignore
  }
}
