import { existsSync } from "fs";
import { join } from "path";
import { AppSettings, DetectResult, ProtectionCheck } from "../../shared/types.js";
import { pythonExe } from "./pip.js";
import { isGitRepo, currentRef, getRemoteUrl, gitDirPath, gitDir } from "./git.js";
import { detectTorch, detectPython } from "./pip.js";
import { isComfyUIRunning } from "./system.js";

export async function detect(settings: AppSettings): Promise<DetectResult> {
  const result: DetectResult = {
    valid: false,
    rootDir: settings.rootDir,
    hasPython: false,
    pythonPath: pythonExe(settings),
    pythonVersion: "",
    hasGitRepo: false,
    hasUpdateScripts: false,
    torchVersion: "",
    currentTag: "",
    currentCommit: "",
    issues: [],
  };

  // python_embeded 存在性
  if (!existsSync(result.pythonPath)) {
    result.issues.push("未找到 python_embeded/python.exe，请确认 ComfyUI 根目录正确");
  } else {
    result.hasPython = true;
    result.pythonVersion = await detectPython(settings);
  }

  // git 仓库
  result.hasGitRepo = await isGitRepo(settings.rootDir);
  result.issues.push(`git 探测路径: ${gitDirPath(settings.rootDir)}`);
  if (!result.hasGitRepo) {
    result.issues.push("ComfyUI 目录无 .git 仓库，无法做版本切换");
  } else {
    const ref = await currentRef(settings);
    result.currentTag = ref.tag;
    result.currentCommit = ref.commit;
    // 读取 origin remote，判断是否为官方仓库
    try {
      const url = await getRemoteUrl(settings);
      // 官方仓库已从 comfyanonymous/ComfyUI 迁移到 Comfy-Org/ComfyUI（旧地址 301 重定向），
      // 两个组织名都算官方；兼容 .git 后缀与 SSH 形式
      const isOfficial = /(?:comfyanonymous|Comfy-Org)\/ComfyUI(\.git)?$/i.test(url);
      result.issues.push(
        `origin: ${url || "(无)"} ${isOfficial ? "✓ 官方仓库" : url ? "✗ 非官方仓库" : ""}`
      );
    } catch {
      result.issues.push("origin: (读取失败)");
    }
  }

  // update 脚本
  const updateDir = join(settings.rootDir, "update");
  result.hasUpdateScripts = existsSync(join(updateDir, "update_comfyui.bat"));
  if (!result.hasUpdateScripts) {
    result.issues.push("未找到 update 脚本目录，可能非标准便携版");
  }

  // torch
  if (result.hasPython) {
    result.torchVersion = await detectTorch(settings);
    if (!result.torchVersion) {
      result.issues.push("torch 探测失败，python 环境可能不完整");
    }
  }

  // ComfyUI 是否正在运行：运行中时升级/还原会撞上文件锁，
  // 在自检阶段就标出来（版本页会显示为红牌阻断项），而不是等点了升级才报错。
  // 仅作提示，不影响 valid —— 运行中不是环境缺陷，是暂时状态。
  if (result.hasPython) {
    try {
      const run = await isComfyUIRunning(settings.rootDir);
      result.comfyuiRunning = run.running;
      if (run.running) {
        result.issues.push(`⚠ ComfyUI 正在运行 (PID: ${run.pids.join(", ")})，升级/还原前请先关闭 ComfyUI`);
      }
    } catch (err: any) {
      result.comfyuiRunning = undefined;
      result.issues.push(`ComfyUI 运行状态未知，升级/还原将安全拒绝：${err?.message || err}`);
    }
  }

  // 数据目录保护检查（升级前最重要的安全自检）
  // 升级/回滚会执行 git clean -fd，数据目录之所以安全，完全依赖 .gitignore。
  // 一旦 .gitignore 漏配（或目录被 git 跟踪），clean 就会把模型/出图/工作流删掉。
  // 这里用 --dry-run 预演一次，把风险在升级前暴露出来。
  if (result.hasGitRepo) {
    const chk = await checkDataDirProtection(settings);
    result.protectionCheck = chk;
    if (!chk.ok) {
      // 检查没跑成 ≠ 安全。必须如实告知，绝不能显示「已受保护」。
      result.issues.push(`数据目录保护状态未知：${chk.error || "检查未能执行"}`);
      result.issues.push("   升级前请点击版本页的「立即检查」按钮重试，或手动备份数据目录");
      result.dataDirsProtected = undefined; // 未知，不谎报安全
    } else if (chk.risky.length > 0) {
      result.issues.push(`⚠ 数据目录未受保护，升级时可能被删除: ${chk.risky.join("、")}`);
      result.issues.push("   请先备份数据，并检查 .gitignore 及 Git 已跟踪文件；已跟踪文件不能仅靠 .gitignore 保护");
      result.dataDirsProtected = false;
    } else {
      result.dataDirsProtected = true;
      result.issues.push("数据目录已受 .gitignore 保护 ✓（模型/出图/工作流/节点不会被删除）");
    }
  }

  result.valid =
    result.hasPython &&
    result.hasGitRepo &&
    result.hasUpdateScripts &&
    result.dataDirsProtected !== false;
  return result;
}

// 需要被 .gitignore 保护的数据目录（与 backup.EXCLUDE_DIRS 保持一致的语义）
const DATA_DIRS = ["models", "output", "input", "user", "custom_nodes"];

// 用 git clean -fd --dry-run 预演，找出"会被删除"的数据文件。
// 用 git clean -fd --dry-run 预演，判断数据目录是否安全。
// ok=false 与 risky=[] 含义完全不同：
//   ok=true,  risky=[] → 确实安全
//   ok=false, risky=[] → 检查没跑成，不代表安全（UI 必须区别对待）
export async function checkDataDirProtection(
  settings: AppSettings
): Promise<ProtectionCheck> {
  // 必须用工作目录（ComfyUI 子目录）作为 cwd，不能用 .git 目录。
  // gitDirPath() 返回的是 ".../ComfyUI/.git"，在 .git 目录下执行 git 命令
  // 会失败，异常若被静默吞掉将永远返回「无风险」——假阴性比不检查更危险。
  const workDir = gitDir(settings.rootDir);
  if (!existsSync(workDir)) {
    return { ok: false, risky: [], error: `目录不存在: ${workDir}` };
  }

  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);

  let stdout = "";
  let tracked = "";
  try {
    const files = await execFileAsync("git", ["ls-files", "-z"], {
      cwd: workDir, encoding: "utf-8", windowsHide: true, timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    tracked = String(files.stdout || "");
    const res = await execFileAsync("git", ["clean", "-fd", "--dry-run"], {
      cwd: workDir,
      encoding: "utf-8",
      windowsHide: true,
      timeout: 30_000,
    });
    stdout = String(res.stdout || "");
  } catch (e: any) {
    return { ok: false, risky: [], error: e?.message || "git clean 执行失败" };
  }

  const risky = new Set<string>();
  const samples: string[] = [];
  for (const path of tracked.split("\0")) {
    const first = path.split("/")[0];
    if (DATA_DIRS.includes(first)) {
      risky.add(first + "/");
      if (samples.length < 5) samples.push(`[已被 Git 跟踪] ${path}`);
    }
  }
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // git clean --dry-run 输出形如 "Would remove models/checkpoints/x.safetensors"
    const m = line.match(/Would remove\s+(.+)$/i);
    const target = m ? m[1] : line;
    const first = target.split(/[\\/]/)[0];
    if (DATA_DIRS.includes(first)) {
      risky.add(first + "/");
      if (samples.length < 5) samples.push(target);
    }
  }
  return { ok: true, risky: Array.from(risky), samples };
}

