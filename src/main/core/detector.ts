import { existsSync } from "fs";
import { join } from "path";
import { AppSettings, DetectResult } from "../../shared/types.js";
import { pythonExe } from "./pip.js";
import { isGitRepo, currentRef, getRemoteUrl, gitDirPath } from "./git.js";
import { detectTorch, detectPython } from "./pip.js";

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
      const isOfficial = /comfyanonymous\/ComfyUI(\.git)?$/i.test(url);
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

  result.valid = result.hasPython && result.hasGitRepo && result.hasUpdateScripts;
  return result;
}

