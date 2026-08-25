import { existsSync, readdirSync, statSync } from "fs";
import { join } from "path";

function isComfyRoot(dir: string): boolean {
  return (
    existsSync(join(dir, "ComfyUI")) &&
    existsSync(join(dir, "python_embeded", "python.exe")) &&
    existsSync(join(dir, "update", "update_comfyui.bat"))
  );
}

function scanDir(parent: string, depth: number): string[] {
  const found: string[] = [];
  if (depth <= 0) return found;
  try {
    const items = readdirSync(parent);
    for (const item of items) {
      const full = join(parent, item);
      try {
        const st = statSync(full);
        if (!st.isDirectory()) continue;
        if (isComfyRoot(full)) {
          found.push(full);
        } else if (depth > 1) {
          found.push(...scanDir(full, depth - 1));
        }
      } catch {
        // ignore permission errors
      }
    }
  } catch {
    // ignore permission errors
  }
  return found;
}

export function findComfyUIPaths(): string[] {
  const results: string[] = [];
  const drives = [];
  // 常见盘符 A-Z，优先扫描有 ComfyUI 习惯的盘
  for (let i = 65; i <= 90; i++) {
    drives.push(String.fromCharCode(i) + ":");
  }

  const commonNames = ["ComfyUI", "comfyui", "ComfyUI_cu126", "ComfyUI_cu124", "ComfyUI_windows"];

  for (const drive of drives) {
    if (!existsSync(drive)) continue;
    // 根目录常见命名
    for (const name of commonNames) {
      const candidate = join(drive, name);
      if (existsSync(candidate) && isComfyRoot(candidate)) {
        results.push(candidate);
      }
    }
    // 向下浅扫一层（如 D:\AI\ComfyUI_cu126）
    try {
      const top = readdirSync(drive);
      for (const item of top) {
        const full = join(drive, item);
        try {
          if (statSync(full).isDirectory()) {
            if (isComfyRoot(full)) {
              results.push(full);
            } else {
              results.push(...scanDir(full, 1));
            }
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore permission errors
    }
  }

  // 去重并保持顺序
  return Array.from(new Set(results));
}
