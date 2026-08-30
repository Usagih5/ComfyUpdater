// 搭建假 ComfyUI 便携环境（全程本地、离线），用于核心模块回归测试。
// 结构与官方便携版一致：ComfyUI(git 仓库) + python_embeded + update 脚本 + run bat，
// 数据目录（models/output/input/user/custom_nodes）放哨兵文件，供「永不覆盖」断言用。
import { execFile } from "child_process";
import { promisify } from "util";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { join, dirname, resolve } from "path";
import { fileURLToPath } from "url";

const execFileAsync = promisify(execFile);
const TESTS = dirname(fileURLToPath(import.meta.url));

async function git(args, cwd) {
  const r = await execFileAsync("git", args, { cwd });
  return r.stdout;
}

function cscPath() {
  for (const p of [
    "C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe",
    "C:/Windows/Microsoft.NET/Framework/v4.0.30319/csc.exe",
  ]) {
    if (existsSync(p)) return p;
  }
  throw new Error("未找到 .NET Framework csc.exe（编译假 python 桩需要）");
}

export async function buildFakeEnv(baseDir) {
  // 统一转绝对路径：内部 git 命令会切换 cwd，相对路径会解析错位
  baseDir = resolve(baseDir);
  rmSync(baseDir, { recursive: true, force: true });
  const env = join(baseDir, "env");
  const root = join(env, "ComfyUpdaterRoot");
  const repo = join(root, "ComfyUI");
  mkdirSync(env, { recursive: true });

  // --- 本地 bare 仓库充当 origin，HEAD 停在 v0.2.0（模拟便携版 detached HEAD） ---
  await git(["init", "--bare", "-q", join(env, "origin.git")], env);
  await git(["clone", "-q", join(env, "origin.git"), repo], env);
  await git(["config", "user.email", "test@local"], repo);
  await git(["config", "user.name", "Tester"], repo);

  const mkFiles = async (v) => {
    mkdirSync(join(repo, "comfy/ldm/models"), { recursive: true });
    mkdirSync(join(repo, "comfy_api/input"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "models/\noutput/\ninput/\nuser/\ncustom_nodes/\n__pycache__/\n*.pyc\n");
    writeFileSync(join(repo, "main.py"), `print('${v}')\n`);
    writeFileSync(join(repo, "comfy/ldm/models/autoencoder.py"), `# autoencoder core code (${v})\n`);
    writeFileSync(join(repo, "comfy_api/input/__init__.py"), `# api input types (${v})\n`);
    writeFileSync(join(repo, "requirements.txt"), "torch>=2.0\n");
  };
  const commit = async (msg) => {
    await git(["add", "-A"], repo);
    await git(["commit", "-qm", msg], repo);
  };

  // 时间线特意包含 v0.10.0：验证版本列表按数值而非字典序排序
  await mkFiles("v0.1.0"); await commit("v0.1.0"); await git(["tag", "v0.1.0"], repo);
  await mkFiles("v0.2.0"); writeFileSync(join(repo, "feature_02.py"), "feature02\n"); await commit("v0.2.0"); await git(["tag", "v0.2.0"], repo);
  await mkFiles("v0.10.0"); writeFileSync(join(repo, "feature_10.py"), "feature10\n"); await commit("v0.10.0"); await git(["tag", "v0.10.0"], repo);
  await mkFiles("v0.3.0"); await git(["rm", "-q", "feature_10.py", "feature_02.py"], repo);
  writeFileSync(join(repo, "feature_03.txt"), "feature03\n"); await commit("v0.3.0");
  await mkFiles("v0.4.0"); await git(["rm", "-q", "feature_03.txt"], repo);
  writeFileSync(join(repo, "feature_04.txt"), "feature04\n"); await commit("v0.4.0");

  // v0.3.0/v0.4.0 不打 tag，供「fetch 后出现新版本」场景使用
  const hashes = {
    "v0.1.0": (await git(["rev-parse", "v0.1.0"], repo)).trim(),
    "v0.2.0": (await git(["rev-parse", "v0.2.0"], repo)).trim(),
    "v0.10.0": (await git(["rev-parse", "v0.10.0"], repo)).trim(),
    "v0.3.0": (await git(["rev-parse", "HEAD~1"], repo)).trim(),
    "v0.4.0": (await git(["rev-parse", "HEAD"], repo)).trim(),
  };
  writeFileSync(join(env, "commits.json"), JSON.stringify(hashes, null, 2));
  await git(["push", "-q", "origin", "master", "refs/tags/v0.1.0", "refs/tags/v0.2.0", "refs/tags/v0.10.0"], repo);
  await git(["checkout", "-q", "v0.2.0"], repo);

  // --- 数据目录哨兵 ---
  mkdirSync(join(repo, "models/checkpoints"), { recursive: true });
  mkdirSync(join(repo, "output"), { recursive: true });
  mkdirSync(join(repo, "input"), { recursive: true });
  mkdirSync(join(repo, "user"), { recursive: true });
  mkdirSync(join(repo, "custom_nodes/my_node"), { recursive: true });
  writeFileSync(join(repo, "models/checkpoints/model_a.safetensors"), "MODEL_DATA_V1\n");
  writeFileSync(join(repo, "output/render_001.png"), "OUTPUT_PNG_V1\n");
  writeFileSync(join(repo, "input/in.png"), "INPUT_V1\n");
  writeFileSync(join(repo, "user/default_workflows.json"), '{"workflows": []}\n');
  writeFileSync(join(repo, "custom_nodes/my_node/__init__.py"), "# MY_NODE_V1\n");

  // --- 假 python_embeded ---
  const py = join(root, "python_embeded");
  mkdirSync(join(py, "Lib/site-packages/torch-2.8.0+cu126.dist-info"), { recursive: true });
  writeFileSync(join(py, "Lib/site-packages/torch-2.8.0+cu126.dist-info/METADATA"), "Metadata-Version: 2.1\n");
  await execFileAsync(cscPath(), [
    "-nologo", `-out:${join(py, "python.exe")}`, join(TESTS, "fakepython.cs"),
  ]);
  if (!existsSync(join(py, "python.exe"))) throw new Error("假 python.exe 编译失败");

  // --- 便携版脚本 ---
  mkdirSync(join(root, "update"), { recursive: true });
  writeFileSync(join(root, "update/update_comfyui.bat"), "@echo off\r\n");
  writeFileSync(join(root, "update/update_comfyui_and_python_dependencies.bat"), "@echo off\r\n");
  writeFileSync(join(root, "run_nvidia_gpu.bat"), "@echo off\r\n(echo gpu-launched) >> \"%TEST_LAUNCH_MARKER%\"\r\n");
  writeFileSync(join(root, "run_cpu.bat"), "@echo off\r\n(echo cpu-launched) >> \"%TEST_LAUNCH_MARKER%\"\r\n");

  return { envDir: env, rootDir: root, repoDir: repo, pyDir: py, backupsDir: join(env, "_comfyup_backups"), hashes };
}
