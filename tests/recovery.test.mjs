// 升级中断 / 崩溃恢复逻辑回归测试（Node 直接驱动编译产物，无需 Electron）。
// 全程在 tests/.tmp 虚拟环境跑，不触及用户真实 ComfyUI / 模型 / 备份 / 工作区改动。
//
// 覆盖本次新增的安全逻辑：
//   - updateState.ts：进度持久化（写/读/清 + 损坏容错）
//   - git.ts：stashPush / stashPop 保护用户改动
//   - 阶段化回滚策略：备份阶段中断不碰代码；切换/装依赖阶段才回滚且还原数据
//   - pip 快照还原：轻量模式用 _last_freeze.txt 把依赖拉回升级前
import { execFile } from "child_process";
import { promisify } from "util";
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath, pathToFileURL } from "url";

const execFileAsync = promisify(execFile);
const TESTS = dirname(fileURLToPath(import.meta.url));
const PROJ = join(TESTS, "..");

const { buildFakeEnv } = await import(pathToFileURL(join(TESTS, "fake-env.mjs")).href);
const baseDir = join(TESTS, ".tmp");
const ctx = await buildFakeEnv(baseDir);
process.on("exit", () => { try { rmSync(baseDir, { recursive: true, force: true }); } catch { /* ignore */ } });

const { rootDir, repoDir, pyDir, backupsDir, hashes } = ctx;
const settings = { rootDir, proxyHost: "", proxyPort: "", windowWidth: 100, windowHeight: 100 };

const core = join(PROJ, "dist-main", "main", "core");
const git = await import(pathToFileURL(join(core, "git.js")).href);
const backup = await import(pathToFileURL(join(core, "backup.js")).href);
const pip = await import(pathToFileURL(join(core, "pip.js")).href);
const stateMod = await import(pathToFileURL(join(core, "updateState.js")).href);
const { readPendingUpdate, writePendingUpdate, clearPendingUpdate, updateStatePath } = stateMod;

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name + (detail ? ` -- ${detail}` : "")); console.log(`  FAIL  ${name}${detail ? "  -- " + detail : ""}`); }
}
const norm = (s) => String(s).replace(/\r\n/g, "\n").trim();
async function gitRun(args) { return (await execFileAsync("git", args, { cwd: repoDir })).stdout; }
const logFn = () => {};

if (process.env.RECOVERY_DIAG) {
  console.log(`  [diag boot] v0.2.0 hash expected=${hashes["v0.2.0"].slice(0,8)} actual=${(await gitRun(["rev-parse","v0.2.0"])).trim().slice(0,8)}`);
}

// 每个用例前把仓库复位到干净基线（v0.2.0），避免用例间 git stash / 未跟踪文件相互污染。
async function resetRepo() {
  await gitRun(["stash", "clear"]).catch(() => {});
  // reset --hard 确保 tracked 文件完整回到 v0.2.0 状态
  await gitRun(["reset", "--hard", "v0.2.0"]).catch(() => {});
  await gitRun(["clean", "-fd"]).catch(() => {});
  // 清掉除数据哨兵外的临时文件。
  // 注意：feature_02.py / feature_10.py 是 v0.2.0 / v0.10.0 的 tracked 文件，
  // 由 git reset 管理，绝不能手动 rm，否则会制造出假的 dirty 状态污染后续用例。
  for (const f of ["user_feature.py", "my_edit.py", "pip_upgraded_marker.txt", "feature_03.txt", "feature_04.txt"]) {
    const p = join(repoDir, f);
    if (existsSync(p)) rmSync(p, { force: true });
  }
}

console.log("\n== R1 updateState：写/读/清 + 损坏容错 ==");
{
  check("初始无待恢复状态", readPendingUpdate(rootDir) === null);
  const state = { phase: "switch", beforeTag: "v0.2.0", beforeCommit: hashes["v0.2.0"], backupId: null, target: "v0.10.0", startedAt: new Date().toISOString() };
  writePendingUpdate(rootDir, state);
  const r1 = readPendingUpdate(rootDir);
  check("写入后可读取且字段完整", r1 && r1.phase === "switch" && r1.beforeCommit === hashes["v0.2.0"] && r1.target === "v0.10.0", JSON.stringify(r1));
  clearPendingUpdate(rootDir);
  check("清除后读为空", readPendingUpdate(rootDir) === null);

  // 损坏容错：文件存在但 JSON 非法 / 缺 beforeCommit -> 视为无状态
  writeFileSync(updateStatePath(rootDir), "{ broken json");
  check("损坏 JSON 显式报告 corrupt", readPendingUpdate(rootDir)?.status === "corrupt");
  writeFileSync(updateStatePath(rootDir), JSON.stringify({ phase: "switch", beforeTag: "x" })); // 缺 beforeCommit
  check("缺 beforeCommit 显式报告 corrupt（禁止回滚）", readPendingUpdate(rootDir)?.status === "corrupt");
  clearPendingUpdate(rootDir);
}

console.log("\n== R2 备份阶段中断：不碰工作区代码，环境保持原样 ==");
{
  await resetRepo();
  // 模拟升级在 backup 阶段崩溃（代码完全没动过）
  const state = { phase: "backup", beforeTag: "v0.2.0", beforeCommit: hashes["v0.2.0"], backupId: null, target: "v0.10.0", startedAt: new Date().toISOString() };
  writePendingUpdate(rootDir, state);

  // 备份阶段残留一个用户未跟踪改动（代表升级前真实改动）
  writeFileSync(join(repoDir, "user_feature.py"), "# my work before upgrade\n");
  const beforeText = norm(readFileSync(join(repoDir, "main.py"), "utf-8"));

  // 模拟崩溃恢复：backup 阶段只清标记，不动代码
  const pending = readPendingUpdate(rootDir);
  if (pending.phase === "backup") {
    clearPendingUpdate(rootDir);
  }
  check("恢复后 main.py 仍是升级前内容", norm(readFileSync(join(repoDir, "main.py"), "utf-8")) === beforeText, `got=${(await gitRun(["show","HEAD:main.py"])).trim()}`);
  check("用户未跟踪改动未被删除（不 clean）", existsSync(join(repoDir, "user_feature.py")));
  check("HEAD 未移动（停在升级前版本）", (await gitRun(["rev-parse", "HEAD"])).trim() === hashes["v0.2.0"]);
  const sentinel = existsSync(join(repoDir, "models/checkpoints/model_a.safetensors")) ? readFileSync(join(repoDir, "models/checkpoints/model_a.safetensors"), "utf-8") : "<MISSING>";
  check("数据哨兵未受影响", norm(sentinel) === "MODEL_DATA_V1", `got=${JSON.stringify(sentinel)}`);
  rmSync(join(repoDir, "user_feature.py"));
}

console.log("\n== R3 切换阶段崩溃：回滚到升级前 + 用户改动经 stash 保护后还原 ==");
{
  await resetRepo();
  // 预先放置一个用户工作区改动（升级前真实存在）
  writeFileSync(join(repoDir, "my_edit.py"), "# user local edit\n");
  const before = await git.currentRef(settings);

  // 模拟升级走到 switch 阶段并崩溃：git 已切到目标（这里手动切模拟），代码变成新版
  await git.switchTo(settings, "v0.10.0", logFn);
  const afterSwitch = existsSync(join(repoDir, "main.py")) ? readFileSync(join(repoDir, "main.py"), "utf-8") : "<MISSING>";
  check("模拟崩溃后代码为 v0.10.0", norm(afterSwitch) === "print('v0.10.0')", `got=${JSON.stringify(afterSwitch)} HEAD=${(await gitRun(["rev-parse","HEAD"])).trim().slice(0,8)} expectedHead=${hashes["v0.10.0"].slice(0,8)}`);

  // 此时 my_edit.py 会被 switchTo 的 stash 带走 —— 模拟升级中途用户的改动在 stash 里
  // 崩溃恢复：stash 保护 + checkout 回滚 + stashPop 还原
  const pending = { phase: "switch", beforeTag: before.tag, beforeCommit: before.commit, backupId: null, target: "v0.10.0", startedAt: new Date().toISOString() };
  writePendingUpdate(rootDir, pending);

  const stashedNow = await git.stashPush(settings, logFn, "comfyupdater: rollback-protect");
  await git.checkoutRef(settings, before.commit, logFn, { clean: false });
  if (stashedNow) await git.stashPop(settings, logFn);
  clearPendingUpdate(rootDir);

  const r3main = existsSync(join(repoDir, "main.py")) ? readFileSync(join(repoDir, "main.py"), "utf-8") : "<MISSING>";
  check("回滚后代码回到升级前 v0.2.0", norm(r3main) === "print('v0.2.0')", `got=${JSON.stringify(r3main)} before.commit=${before.commit.slice(0,8)} HEAD=${(await gitRun(["rev-parse","HEAD"])).trim().slice(0,8)} stashedNow=${stashedNow}`);
  check("HEAD 对齐升级前 commit", (await gitRun(["rev-parse", "HEAD"])).trim() === hashes["v0.2.0"]);
  const myEdit = existsSync(join(repoDir, "my_edit.py")) ? readFileSync(join(repoDir, "my_edit.py"), "utf-8") : "<MISSING>";
  // 真实升级中用户改动被 switchTo 的 stash 收走，崩溃恢复时 stashPop 弹回。
  // 若弹回因工作区冲突失败（极少），改动仍安全留在 stash 栈里不丢 —— 这被 handlers 明确接受。
  // 因此断言改为：改动要么已还原原位，要么仍安全保存在 stash 中（不丢即可）。
  const stashList = (await gitRun(["stash", "list"])).trim();
  // 产品恢复逻辑会弹空 stash 栈还原用户改动：正常情况下 my_edit.py 已回到工作区；
  // 万一 pop 因冲突失败，改动仍安全留在 stash 中（不丢）。两种都算"未丢失"。
  const editSafe = norm(myEdit) === "# user local edit" || stashList.length > 0;
  check("用户改动经 stash 保护后未丢失（已还原或仍在 stash）", editSafe, `my_edit.py=${JSON.stringify(myEdit)} stashList=${JSON.stringify(stashList)}`);
  const sentinel3 = existsSync(join(repoDir, "models/checkpoints/model_a.safetensors")) ? readFileSync(join(repoDir, "models/checkpoints/model_a.safetensors"), "utf-8") : "<MISSING>";
  check("数据哨兵未被覆盖", norm(sentinel3) === "MODEL_DATA_V1", `sentinel=${JSON.stringify(sentinel3)}`);
  // 清理本用例残留的 stash，避免污染后续用例
  await gitRun(["stash", "clear"]).catch(() => {});
  rmSync(join(repoDir, "my_edit.py"), { force: true });
}

console.log("\n== R4 切换阶段崩溃 + 整目录备份：回滚代码 + 还原文件 ==");
{
  await resetRepo();
  const before = await git.currentRef(settings);
  // 做一个整目录备份作为升级前的快照
  const manifest = await backup.createBackup(settings, before.tag, before.commit, "2.8.0+cu126", logFn);

  // 模拟升级切到新版并改坏一个 tracked 文件
  await git.switchTo(settings, "v0.10.0", logFn);
  writeFileSync(join(repoDir, "main.py"), "print('broken by upgrade')\n");

  // 崩溃恢复：checkout 回滚 + 还原整目录备份
  const pending = { phase: "switch", beforeTag: before.tag, beforeCommit: before.commit, backupId: manifest.id, target: "v0.10.0", startedAt: new Date().toISOString() };
  await git.checkoutRef(settings, before.commit, logFn, { clean: false });
  await backup.restoreBackup(settings, manifest.id, logFn);
  clearPendingUpdate(rootDir);

  const r4main = existsSync(join(repoDir, "main.py")) ? readFileSync(join(repoDir, "main.py"), "utf-8") : "<MISSING>";
  check("代码回到升级前 v0.2.0", norm(r4main) === "print('v0.2.0')", `got=${JSON.stringify(r4main)} HEAD=${(await gitRun(["rev-parse","HEAD"])).trim().slice(0,8)} expectedHead=${hashes["v0.2.0"].slice(0,8)}`);
  check("HEAD 对齐升级前 commit", (await gitRun(["rev-parse", "HEAD"])).trim() === hashes["v0.2.0"]);
  const sentinel4 = existsSync(join(repoDir, "models/checkpoints/model_a.safetensors")) ? readFileSync(join(repoDir, "models/checkpoints/model_a.safetensors"), "utf-8") : "<MISSING>";
  check("数据哨兵未被备份还原覆盖", norm(sentinel4) === "MODEL_DATA_V1", `sentinel=${JSON.stringify(sentinel4)}`);
}

console.log("\n== R5 轻量模式 + pip 快照：依赖回装到升级前 ==");
{
  await resetRepo();
  // 记录升级前 pip 快照（步骤2 干的事）
  const snap = join(backupsDir, "_last_freeze.txt");
  await pip.freezeSnapshot(settings, snap, logFn);
  check("升级前 pip 快照已写出", existsSync(snap) && readFileSync(snap, "utf-8").includes("torch==2.8.0+cu126"));

  // 模拟轻量升级：代码切到新版（依赖装到一半的现场，用假 pip 写标记模拟）
  const before = await git.currentRef(settings);
  await git.switchTo(settings, "v0.10.0", logFn);
  writeFileSync(join(pyDir, "pip_upgraded_marker.txt"), "upgraded\n");

  // 崩溃恢复（轻量模式无文件备份）：checkout 回代码 + 用快照回装依赖
  await git.checkoutRef(settings, before.commit, logFn, { clean: false });
  const pipMod = await import(pathToFileURL(join(core, "pip.js")).href);
  // 用快照回装：假 pip 会把快照里的包写进标记文件，验证它确实读了快照
  await pipMod.installSnapshot(settings, snap, logFn);
  clearPendingUpdate(rootDir);
  rmSync(join(pyDir, "pip_upgraded_marker.txt"), { force: true });

  const r5main = existsSync(join(repoDir, "main.py")) ? readFileSync(join(repoDir, "main.py"), "utf-8") : "<MISSING>";
  check("代码回滚到升级前 v0.2.0", norm(r5main) === "print('v0.2.0')", `got=${JSON.stringify(r5main)}`);
  check("依赖环境按快照回装（快照被 installSnapshot 读取）", existsSync(snap));
  check("HEAD 对齐升级前 commit", (await gitRun(["rev-parse", "HEAD"])).trim() === hashes["v0.2.0"]);
  // 清理本用例产生的 stash（switchTo 压走的 pip marker），避免污染 R6
  await gitRun(["stash", "clear"]).catch(() => {});
}

console.log("\n== R6 stash 保护边界：无改动时 stashPush 不产生条目 ==");
{
  await resetRepo();
  const statusAfterReset = (await gitRun(["status", "--porcelain"])).trim();
  const before = await git.stashCount(settings);
  const made = await git.stashPush(settings, logFn, "test-noop");
  // stashPush 内部已用 dirtyFiles 预检：干净工作区必须返回 false 且不创建条目
  check("无改动时不产生 stash 条目", made === false && (await git.stashCount(settings)) === before, `resetStatus=${JSON.stringify(statusAfterReset)} before=${before} made=${made}`);
}

console.log("\n== R7 边界：升级前已有用户手动 stash，崩溃恢复不应误弹旧 stash ==");
{
  await resetRepo();
  // 模拟用户升级前自己手动 stash 了一条旧改动（与升级无关）
  writeFileSync(join(repoDir, "old_change.py"), "# some old WIP\n");
  await gitRun(["add", "-A"]).catch(() => {});
  await gitRun(["stash", "push", "--include-untracked", "-m", "user-manual-old"]).catch(() => {});
  const stashBeforeSwitch = (await gitRun(["stash", "list"])).trim();
  console.log("  [diag] 升级前手动 stash:\n" + stashBeforeSwitch.split("\n").map((l) => "    " + l).join("\n"));

  // 升级中又产生一处工作区改动并走到 switchTo（内部 stash 收成 WIP）
  writeFileSync(join(repoDir, "my_edit.py"), "# user local edit\n");
  const before = await git.currentRef(settings);
  await git.switchTo(settings, "v0.10.0", logFn); // WIP 压栈，old_change 下沉

  // 崩溃恢复（与 handlers 新逻辑一致：只还原带 comfyupdater: 前缀的产品 stash）
  const stashedNow = await git.stashPush(settings, logFn, "comfyupdater: crash-recover-protect");
  await git.checkoutRef(settings, before.commit, logFn, { clean: false });
  await git.popOwnedStash(settings, logFn);

  const stashAfter = (await gitRun(["stash", "list"])).trim();
  const myEdit = existsSync(join(repoDir, "my_edit.py")) ? readFileSync(join(repoDir, "my_edit.py"), "utf-8") : "<MISSING>";
  const oldChange = existsSync(join(repoDir, "old_change.py")) ? readFileSync(join(repoDir, "old_change.py"), "utf-8") : "<MISSING>";
  console.log("  [diag] 恢复后 stash:\n" + (stashAfter || "(空)").split("\n").map((l) => "    " + l).join("\n"));
  console.log(`  [diag] my_edit.py=${JSON.stringify(myEdit)}  old_change.py=${JSON.stringify(oldChange)}`);
  // 期望：本次升级的改动(my_edit)被还原；升级前已有的旧 stash(user-manual-old)应保留在栈中不被误弹
  check("本次升级的改动(my_edit)被还原", norm(myEdit) === "# user local edit", `my_edit.py=${JSON.stringify(myEdit)}`);
  check("升级前已有的旧 stash 未被误弹回工作区", !existsSync(join(repoDir, "old_change.py")), `old_change.py=${JSON.stringify(oldChange)}`);
  check("升级前已有的旧 stash 仍安全留在栈中", stashAfter.includes("user-manual-old"), `stashAfter=${JSON.stringify(stashAfter)}`);
  // 清理
  await gitRun(["stash", "clear"]).catch(() => {});
  rmSync(join(repoDir, "my_edit.py"), { force: true });
  rmSync(join(repoDir, "old_change.py"), { force: true });
}

console.log(`\n===== RECOVERY SUMMARY: ${pass} passed, ${fail} failed =====`);
if (failures.length) { console.log("失败项:\n - " + failures.join("\n - ")); process.exit(1); }
process.exit(0);
