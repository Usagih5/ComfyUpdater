// 核心模块回归测试（Node 直接驱动编译产物，无需 Electron）。
// 用法：npm test（= npm run build:main && node tests/core.test.mjs）
// 假环境搭建在 tests/.tmp 下，进程退出时自动清理，不占空间。
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, renameSync, appendFileSync, copyFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath, pathToFileURL } from "url";

const execFileAsync = promisify(execFile);
const TESTS = dirname(fileURLToPath(import.meta.url));
const PROJ = join(TESTS, "..");

const { buildFakeEnv } = await import(pathToFileURL(join(TESTS, "fake-env.mjs")).href);
const baseDir = join(TESTS, ".tmp");
const ctx = await buildFakeEnv(baseDir);
process.on("exit", () => { try { rmSync(baseDir, { recursive: true, force: true }); } catch { /* ignore */ } });

const { rootDir, repoDir, pyDir, hashes } = ctx;
const settings = { rootDir, proxyHost: "", proxyPort: "", windowWidth: 100, windowHeight: 100 };

const core = join(PROJ, "dist-main", "main", "core");
const { detect, checkDataDirProtection } = await import(pathToFileURL(join(core, "detector.js")).href);
const backup = await import(pathToFileURL(join(core, "backup.js")).href);
const backupsDir = backup.backupRoot(rootDir);
const git = await import(pathToFileURL(join(core, "git.js")).href);
const pip = await import(pathToFileURL(join(core, "pip.js")).href);
const system = await import(pathToFileURL(join(core, "system.js")).href);

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name + (detail ? ` -- ${detail}` : "")); console.log(`  FAIL  ${name}${detail ? "  -- " + detail : ""}`); }
}
const norm = (s) => String(s).replace(/\r\n/g, "\n").trim();
async function gitRun(args) {
  return (await execFileAsync("git", args, { cwd: repoDir })).stdout;
}
function sevenZipList(arc) {
  return new Promise((resolve) => {
    const ch = spawn("7z", ["l", arc, "-ba", "-slt"], { windowsHide: true });
    let out = "";
    ch.stdout?.on("data", (d) => (out += d.toString()));
    ch.on("close", () => {
      const paths = [];
      for (const block of out.split(/\r?\n\r?\n/)) {
        const m = block.match(/^Path = (.+)$/m);
        if (m) paths.push(m[1].trim());
      }
      resolve(paths);
    });
  });
}
const progressLog = (() => {
  const events = [];
  const fn = (level, text) => { if (level === "progress") events.push(text); };
  fn.events = events;
  return fn;
})();
const logFn = () => {};

console.log("\n== T1 detect() 环境自检 ==");
{
  const d = await detect(settings);
  check("valid=true", d.valid === true, JSON.stringify(d.issues));
  check("hasPython", d.hasPython === true);
  check("pythonVersion", d.pythonVersion.includes("Python 3.10"), d.pythonVersion);
  check("hasGitRepo", d.hasGitRepo === true);
  check("hasUpdateScripts", d.hasUpdateScripts === true);
  check("torchVersion=2.8.0+cu126", d.torchVersion === "2.8.0+cu126", d.torchVersion);
  check("currentTag=v0.2.0", d.currentTag === "v0.2.0", d.currentTag);
  check("dataDirsProtected=true", d.dataDirsProtected === true);
}

console.log("\n== T2 版本列表：数值排序 / master commit / 非标 tag 兜底 ==");
{
  try { await execFileAsync("git", ["tag", "v0.3.0rc1", hashes["v0.3.0"]], { cwd: repoDir }); } catch {}
  const list = await git.listVersions(settings);
  const tags = list.map((v) => v.tag);
  check("数值排序正确（v0.10.0 > v0.2.0 > v0.1.0）",
    tags.indexOf("v0.10.0") < tags.indexOf("v0.2.0") && tags.indexOf("v0.2.0") < tags.indexOf("v0.1.0"), JSON.stringify(tags));
  check("非标 tag（v0.3.0rc1）不破坏排序且非稳定版",
    tags.includes("v0.3.0rc1") && list.find((v) => v.tag === "v0.3.0rc1")?.isStable === false);
  check("master 有 commit 短哈希", typeof list.find((v) => v.tag === "master")?.commit === "string" &&
    /^[0-9a-f]{7,}$/.test(list.find((v) => v.tag === "master").commit), JSON.stringify(list.find((v) => v.tag === "master")));
  await execFileAsync("git", ["tag", "-d", "v0.3.0rc1"], { cwd: repoDir }).catch(() => {});
}

console.log("\n== T3 数据目录保护检查 ==");
{
  const ok = await checkDataDirProtection(settings);
  check("安全时 ok=true 且 risky=[]", ok.ok === true && ok.risky.length === 0, JSON.stringify(ok));
  const gi = join(repoDir, ".gitignore");
  const bak = gi + ".bak";
  renameSync(gi, bak);
  const bad = await checkDataDirProtection(settings);
  renameSync(bak, gi);
  check("无 .gitignore 时 risky 覆盖 5 个数据目录", bad.ok === true && bad.risky.length === 5, JSON.stringify(bad));
  renameSync(gi, bak);
  const d = await detect(settings);
  renameSync(bak, gi);
  check("detect 将 dataDirsProtected=false 且 valid=false", d.dataDirsProtected === false && d.valid === false);
}

console.log("\n== T4 整目录备份 + manifest 原子写 + 磁盘预检 ==");
let manifest1 = null;
{
  progressLog.events.length = 0;
  manifest1 = await backup.createBackup(settings, "v0.2.0", hashes["v0.2.0"], "2.8.0+cu126", progressLog);
  check("manifest type=full 且 sizeBytes>0", manifest1.type === "full" && manifest1.sizeBytes > 0);
  check("进度回调到 100", progressLog.events.some((p) => p.startsWith("100|")));
  check("无 manifest.tmp 残留", !existsSync(join(backupsDir, "manifest.json.tmp")));

  const codeFiles = await sevenZipList(join(backupsDir, manifest1.id, "ComfyUI.7z"));
  check("归档含 main.py", codeFiles.includes("ComfyUI\\main.py"));
  check("回归：comfy/ldm/models/autoencoder.py 未被误排除", codeFiles.includes("ComfyUI\\comfy\\ldm\\models\\autoencoder.py"));
  check("回归：comfy_api/input/__init__.py 未被误排除", codeFiles.includes("ComfyUI\\comfy_api\\input\\__init__.py"));
  const leak = codeFiles.filter((p) => /^ComfyUI\\(models|output|input|user|custom_nodes)\\/i.test(p));
  check("归档不含用户数据目录", leak.length === 0, JSON.stringify(leak.slice(0, 3)));
  const pyFiles = await sevenZipList(join(backupsDir, manifest1.id, "python_embeded.7z"));
  check("python 归档含 python.exe", pyFiles.includes("python_embeded\\python.exe"));
}

console.log("\n== T5 manifest 损坏防护（.bak 回退 + 禁止孤儿清理） ==");
{
  // 再做一次备份：.bak 只在「已有 manifest 再写入」时生成，第二次写入后主/备齐备
  await backup.createBackup(settings, "v0.2.0", hashes["v0.2.0"], "2.8.0+cu126", logFn);
  check("第二次写入后 manifest.json.bak 生成", existsSync(join(backupsDir, "manifest.json.bak")));
  const healthyList = backup.readManifests(rootDir); // 损坏前的完整清单快照（含两次备份）
  const mp = join(backupsDir, "manifest.json");
  const bak = mp + ".bak";
  const orphan = join(backupsDir, "bk_777_orphan");
  mkdirSync(orphan, { recursive: true });
  writeFileSync(join(orphan, "junk.bin"), "x");

  // 场景 A：主文件损坏但 .bak 可读 —— 列表走 .bak，孤儿清理必须禁止
  // （.bak 滞后一次写入，此刻最新备份在 .bak 里不存在，清理=误删）
  writeFileSync(mp, "{ this is broken json");
  check("主文件损坏时 isMainManifestBroken=true", backup.isMainManifestBroken(rootDir) === true);
  check("主备皆可读判 false（还有 .bak 可用）", backup.isManifestCorrupt(rootDir) === false);
  check("readManifests 回退到 .bak", backup.readManifests(rootDir).some((m) => m.id === manifest1.id));
  check("损坏时孤儿扫描返回空（禁止误删）", (await backup.listOrphanBackups(rootDir)).length === 0);
  check("损坏时孤儿清理不执行", (await backup.cleanOrphanBackups(rootDir)).cleaned === 0);

  // 场景 B：主文件损坏且无 .bak —— 彻底损坏态
  renameSync(bak, bak + ".off");
  check("主备皆损时 isManifestCorrupt=true", backup.isManifestCorrupt(rootDir) === true);
  check("彻底损坏时孤儿扫描仍返回空", (await backup.listOrphanBackups(rootDir)).length === 0);
  renameSync(bak + ".off", bak);

  // 场景 C：用户修复主清单（恢复为损坏前的完整列表）—— 孤儿清理恢复正常，且只删半成品
  writeFileSync(mp, JSON.stringify(healthyList, null, 2));
  check("恢复后列表完整", backup.readManifests(rootDir).length === healthyList.length);
  const res = await backup.cleanOrphanBackups(rootDir);
  check("恢复后孤儿清理只删半成品", res.cleaned >= 1 && !existsSync(orphan), JSON.stringify(res));
  check("正常备份全部保留", backup.readManifests(rootDir).length === healthyList.length);
}

console.log("\n== T6 整目录还原：代码恢复 + 数据绝不覆盖 ==");
{
  const dataFile = join(repoDir, "models", "checkpoints", "model_a.safetensors");
  writeFileSync(join(repoDir, "main.py"), "print('corrupted')");
  rmSync(join(repoDir, "feature_02.py"));
  writeFileSync(join(repoDir, "untracked_new.py"), "# leftover");
  writeFileSync(dataFile, "MODEL_DATA_MODIFIED");
  await backup.restoreBackup(settings, manifest1.id, logFn);
  check("main.py 恢复为 v0.2.0", norm(readFileSync(join(repoDir, "main.py"), "utf-8")) === "print('v0.2.0')");
  check("被删文件回来了", existsSync(join(repoDir, "feature_02.py")));
  check("数据哨兵未被覆盖", norm(readFileSync(dataFile, "utf-8")) === "MODEL_DATA_MODIFIED");
  check("HEAD 对齐到备份 commit", (await gitRun(["rev-parse", "HEAD"])).trim() === hashes["v0.2.0"]);
  check("未跟踪文件按设计保留", existsSync(join(repoDir, "untracked_new.py")));
  rmSync(join(repoDir, "untracked_new.py"));
}

console.log("\n== T7 轻量备份与还原 ==");
{
  const id = backup.createGitOnlyBackup(settings, "v0.2.0", hashes["v0.2.0"], "2.8.0+cu126");
  await gitRun(["checkout", "-q", "v0.1.0"]);
  await backup.restoreBackup(settings, id, logFn);
  check("轻量还原切回记录的 commit", (await gitRun(["rev-parse", "HEAD"])).trim() === hashes["v0.2.0"]);
  check("代码为 v0.2.0", norm(readFileSync(join(repoDir, "main.py"), "utf-8")) === "print('v0.2.0')");
}

console.log("\n== T8 switchTo stash / checkoutRef clean / 脏工作区助手 ==");
{
  writeFileSync(join(repoDir, "main.py"), "print('v0.2.0')\n# dirty\n");
  const dirty = await git.dirtyFiles(settings);
  check("dirtyFiles 检出脏工作区", dirty.length >= 1, JSON.stringify(dirty));
  await git.switchTo(settings, "v0.1.0", logFn);
  check("切换后代码为 v0.1.0", norm(readFileSync(join(repoDir, "main.py"), "utf-8")) === "print('v0.1.0')");
  check("脏改动被压入 stash", (await git.stashCount(settings)) === 1);
  await git.switchTo(settings, "v0.2.0", logFn);
  await execFileAsync("git", ["stash", "clear"], { cwd: repoDir });
  writeFileSync(join(repoDir, "leftover.py"), "# residue");
  await git.checkoutRef(settings, hashes["v0.2.0"], logFn, { clean: true });
  check("clean 移除未跟踪残留", !existsSync(join(repoDir, "leftover.py")));
  check("数据目录安然无恙",
    norm(readFileSync(join(repoDir, "models", "checkpoints", "model_a.safetensors"), "utf-8")) === "MODEL_DATA_MODIFIED");
}

console.log("\n== T9 pip：freeze 快照（无 shell 重定向）/ 哈希 / 依赖回装 ==");
{
  const snap = join(backupsDir, "_last_freeze.txt");
  await pip.freezeSnapshot(settings, snap, logFn);
  check("freezeSnapshot 写出快照", readFileSync(snap, "utf-8").includes("torch==2.8.0+cu126"));
  const h1 = await pip.requirementsHash(settings);
  const h2 = await pip.requirementsHash(settings);
  check("requirementsHash 稳定且为 sha1 十六进制", h1.length === 40 && h1 === h2);
  appendFileSync(join(repoDir, "requirements.txt"), "# changed\n");
  const h3 = await pip.requirementsHash(settings);
  check("requirements 内容变化时哈希变化", h3 !== h1);
  await pip.installRequirements(settings, logFn);
  check("installRequirements 调用假 pip", existsSync(join(pyDir, "pip_install_marker.txt")));
  rmSync(join(pyDir, "pip_install_marker.txt"), { force: true });
}

console.log("\n== T10 ComfyUI 运行检测（含 detect 自检联动） ==");
{
  const idle = await system.isComfyUIRunning(rootDir);
  check("空闲时检测为未运行", idle.running === false, JSON.stringify(idle));
  const dIdle = await detect(settings);
  check("detect.comfyuiRunning=false（空闲）", dIdle.comfyuiRunning === false);
  const child = spawn(join(pyDir, "python.exe"), ["-hang"], { detached: false, stdio: "ignore", windowsHide: true });
  await new Promise((r) => setTimeout(r, 1200));
  const running = await system.isComfyUIRunning(rootDir);
  check("python_embeded 内进程被检出", running.running === true && running.pids.includes(child.pid), JSON.stringify(running));
  const dRun = await detect(settings);
  check("detect.comfyuiRunning=true（运行中）", dRun.comfyuiRunning === true);
  check("自检 issues 含运行提示", dRun.issues.some((s) => s.includes("ComfyUI 正在运行")), JSON.stringify(dRun.issues.slice(-1)));
  check("运行中不影响 valid（环境本身完好）", dRun.valid === true);
  try { child.kill(); } catch {}
  await new Promise((r) => setTimeout(r, 800));
  const after = await system.isComfyUIRunning(rootDir);
  check("进程结束后恢复未运行", after.running === false);

  // 自动关闭流程：spawn 两个挂起进程 -> closeComfyUIProcesses 全部结束并确认退出
  const c1 = spawn(join(pyDir, "python.exe"), ["-hang"], { stdio: "ignore", windowsHide: true });
  const c2 = spawn(join(pyDir, "python.exe"), ["-hang"], { stdio: "ignore", windowsHide: true });
  await new Promise((r) => setTimeout(r, 1200));
  const before = await system.isComfyUIRunning(rootDir);
  check("自动关闭前两个进程均在运行", before.running === true && before.pids.length >= 2, JSON.stringify(before));
  const closed = await system.closeComfyUIProcesses(rootDir);
  check("closeComfyUIProcesses 成功", closed.ok === true && closed.killed >= 2, JSON.stringify(closed));
  check("自动关闭后确认无残留进程", (await system.isComfyUIRunning(rootDir)).running === false);
}

console.log("\n== T11 孤儿/删除/进度通道 ==");
{
  const orphans = await backup.listOrphanBackups(rootDir);
  check("无孤儿残留", orphans.length === 0, JSON.stringify(orphans));
  const list = backup.readManifests(rootDir);
  const before = list.length;
  const victim = list[list.length - 1];
  await backup.deleteBackup(rootDir, victim.id);
  check("deleteBackup 删除目录与清单", !existsSync(join(backupsDir, victim.id)) && backup.readManifests(rootDir).length === before - 1);
}

console.log(`\n===== CORE SUMMARY: ${pass} passed, ${fail} failed =====`);
if (failures.length) { console.log("失败项:\n - " + failures.join("\n - ")); process.exit(1); }
process.exit(0);
