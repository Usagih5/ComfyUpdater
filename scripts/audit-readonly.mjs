/**
 * ComfyUpdater 只读安全审计脚本
 * ------------------------------------------------------------
 * 目的：在不修改任何文件的前提下，预演「升级」与「还原」两条路径，
 *       验证工作流 / 模型 / 出图 / 节点等数据目录是否会被删除或覆盖。
 *
 * 【本脚本用到的所有命令均为只读】
 *   git status / ls-files / check-ignore / stash list / rev-parse --verify
 *   git clean --dry-run   —— 仅预演，不删除
 *   git fetch --dry-run   —— 仅探测，不更新引用
 *   7z l                  —— 仅列出归档内容，不解压
 *   其余为 fs 的 existsSync / readFileSync / readdirSync
 *
 * 运行：node scripts/audit-readonly.mjs
 */
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join, basename } from "path";
import { execFile, spawn } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

// ---------- 输出工具 ----------
const C = {
  g: (s) => `\x1b[32m${s}\x1b[0m`,
  y: (s) => `\x1b[33m${s}\x1b[0m`,
  r: (s) => `\x1b[31m${s}\x1b[0m`,
  d: (s) => `\x1b[2m${s}\x1b[0m`,
  b: (s) => `\x1b[1m${s}\x1b[0m`,
};
const PASS = C.g("PASS");
const WARN = C.y("WARN");
const FAIL = C.r("FAIL");
const INFO = C.d("INFO");

const findings = [];
function record(level, msg) {
  findings.push({ level, msg });
}
function section(title) {
  console.log("\n" + C.b("=".repeat(64)));
  console.log(C.b("  " + title));
  console.log(C.b("=".repeat(64)));
}

// ---------- 配置 ----------
const DATA_DIRS = ["models", "output", "input", "user", "custom_nodes"];
const settingsPath = join(process.env.APPDATA || "", "comfyupdater", "settings.json");

let settings;
try {
  settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
  console.log(`${INFO} 配置文件: ${settingsPath}`);
} catch {
  settings = { rootDir: "O:\\ComfyUI_cu126", proxyHost: "", proxyPort: "" };
  console.log(`${WARN} 未读到配置文件，使用默认目录 ${settings.rootDir}`);
}

const ROOT = settings.rootDir;
const REPO = join(ROOT, "ComfyUI");
const PY = join(ROOT, "python_embeded", "python.exe");
const BACKUP_ROOT = join(ROOT, "..", "_comfyup_backups");

// 带代理的环境（与 buildEnv 一致）
const env = { ...process.env };
if (settings.proxyHost && settings.proxyPort) {
  const p = `http://${settings.proxyHost}:${settings.proxyPort}`;
  env.HTTP_PROXY = p;
  env.HTTPS_PROXY = p;
  env.http_proxy = p;
  env.https_proxy = p;
}

async function git(args, opts = {}) {
  try {
    const r = await execFileAsync("git", args, {
      cwd: REPO,
      env,
      encoding: "utf-8",
      timeout: 60_000,
      windowsHide: true,
      ...opts,
    });
    return { code: 0, out: String(r.stdout || "") };
  } catch (e) {
    return { code: e.code ?? 1, out: String(e.stdout || "") + String(e.stderr || "") };
  }
}

async function find7z() {
  const candidates = [
    "7z",
    "C:\\Program Files\\7-Zip\\7z.exe",
    "C:\\Program Files (x86)\\7-Zip\\7z.exe",
  ];
  for (const c of candidates) {
    const ok = await new Promise((resolve) => {
      try {
        const ch = spawn(c, ["--help"], { stdio: "ignore", windowsHide: true });
        ch.on("error", () => resolve(false));
        ch.on("close", (code) => resolve(code === 0));
      } catch {
        resolve(false);
      }
    });
    if (ok) return c;
  }
  return null;
}

// ============================================================
// 1. 环境完整性
// ============================================================
section("1. 环境完整性");

console.log(`${INFO} 根目录: ${ROOT}`);
const checks = [
  ["ComfyUI 目录", REPO],
  ["python_embeded/python.exe", PY],
  ["update/update_comfyui.bat", join(ROOT, "update", "update_comfyui.bat")],
  [".git 仓库", join(REPO, ".git")],
];
let envOk = true;
for (const [label, p] of checks) {
  const ok = existsSync(p);
  if (!ok) envOk = false;
  console.log(`  ${ok ? PASS : FAIL}  ${label}  ${C.d(p)}`);
}
if (!envOk) record("FAIL", "环境不完整，升级/还原可能失败");

if (!existsSync(join(REPO, ".git"))) {
  console.log(`\n${FAIL} 无 git 仓库，版本切换不可用，后续 git 相关检查跳过。`);
}

// ============================================================
// 2. 数据目录保护（核心：会不会被删除）
// ============================================================
section("2. 数据目录保护 —— 升级时会不会被删除");

console.log(`${INFO} 升级会执行两条危险命令：`);
console.log(`${INFO}   git stash --include-untracked   (switchTo)`);
console.log(`${INFO}   git clean -fd                   (switchTo / 回滚)`);
console.log(`${INFO}   git checkout --force            (回滚 / 版本对齐)`);
console.log(`${INFO} 数据目录安全的唯一前提是：被 .gitignore 忽略 且 未被 git 跟踪。\n`);

// 2.1 .gitignore 内容
const giPath = join(REPO, ".gitignore");
if (existsSync(giPath)) {
  console.log(`${INFO} .gitignore 存在于 ${giPath}`);
} else {
  console.log(`${FAIL} 未找到 .gitignore！数据目录毫无保护`);
  record("FAIL", "缺少 .gitignore，git clean -fd 会删除所有未跟踪的数据目录");
}

// 2.2 逐目录检查：是否被忽略 + 是否被跟踪
console.log(`\n${C.b("  目录级检查")}`);
console.log(`  ${"目录".padEnd(14)} ${"磁盘存在".padEnd(10)} ${"被gitignore忽略".padEnd(18)} ${"被git跟踪"}`);
console.log(`  ${"-".repeat(60)}`);

let allIgnored = true;
let anyTracked = false;
for (const d of DATA_DIRS) {
  const onDisk = existsSync(join(REPO, d));

  // git check-ignore: exit 0 = 被忽略
  // 【必须加 --no-index】默认行为会跳过"已被 git 跟踪"的路径并将其判定为未忽略，
  // 导致 ComfyUI 官方占位文件（被仓库跟踪）污染整目录的判定结果，产生误报。
  const ig = await git(["check-ignore", "-v", "--no-index", d]);
  const ignored = ig.code === 0;
  if (onDisk && !ignored) allIgnored = false;

  // git ls-files: 被跟踪的文件（危险）
  const ls = await git(["ls-files", d]);
  const trackedCount = ls.out.trim() ? ls.out.trim().split(/\r?\n/).length : 0;
  if (trackedCount > 0) anyTracked = true;

  const status = (v) => v;
  console.log(
    `  ${d.padEnd(14)} ` +
      `${(onDisk ? "是" : "否").padEnd(12)} ` +
      `${(ignored ? C.g("是 " + (ig.out.trim().split("\t").slice(-1)[0] || "").slice(0, 14)) : C.r("否")).padEnd(28)} ` +
      `${trackedCount > 0 ? C.r(trackedCount + " 个文件") : C.g("无")}`
  );

  if (onDisk && !ignored) {
    record("FAIL", `${d}/ 未被 .gitignore 忽略 —— git clean -fd 会删除它，stash -u 也会把它移走`);
  }
  if (trackedCount > 0) {
    // 降为 WARN：ComfyUI 官方仓库本身就跟踪了一批占位文件
    // （如 models/*/put_xxx_here、models/configs/*.yaml），它们被删改属正常版本变更，
    // 不等于用户数据有风险 —— 需结合下面的明细人工确认。
    record("WARN", `${d}/ 有 ${trackedCount} 个文件被 git 跟踪 —— checkout 时可能被删除，需确认是否为用户数据`);
  }
}

// 2.2b 被跟踪文件明细：区分「官方占位文件」与「用户真实数据」
if (anyTracked) {
  console.log(`\n${C.b("  被 git 跟踪的数据目录文件明细")}`);
  console.log(`  ${INFO} 需人工分辨：官方占位/示例文件 = 无害；用户模型/工作流/节点 = 高危`);
  for (const d of DATA_DIRS) {
    const ls = await git(["ls-files", d]);
    const files = ls.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!files.length) continue;
    console.log(`  ${C.y(d + "/")} (${files.length} 个):`);
    files.slice(0, 8).forEach((f) => console.log(`      · ${f}`));
    if (files.length > 8) console.log(`      ${C.d(`... 其余 ${files.length - 8} 个省略`)}`);
  }
}

// 2.3 git clean -fd --dry-run 预演（关键：模拟升级时的真实删除行为）
console.log(`\n${C.b("  git clean -fd --dry-run 预演（升级/回滚时实际执行的删除动作）")}`);
const clean = await git(["clean", "-fd", "--dry-run"], { timeout: 120_000 });
if (clean.code !== 0) {
  console.log(`  ${FAIL} 命令执行失败: ${clean.out.trim().slice(0, 200)}`);
  record("FAIL", "git clean --dry-run 执行失败，保护状态未知（不可视为安全）");
} else {
  const lines = clean.out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const dataHits = [];
  const otherHits = [];
  for (const line of lines) {
    const m = line.match(/Would (?:remove|skip)\s+(.+)$/i);
    const target = m ? m[1] : line;
    const first = target.split(/[\\/]/)[0];
    if (DATA_DIRS.includes(first)) dataHits.push(target);
    else otherHits.push(target);
  }

  if (dataHits.length === 0) {
    console.log(`  ${PASS} 数据目录零命中 —— models/output/input/user/custom_nodes 均不会被删除`);
  } else {
    console.log(`  ${FAIL} 检测到 ${dataHits.length} 项数据目录内容会被删除（示例）：`);
    dataHits.slice(0, 10).forEach((t) => console.log(`      ${C.r("· " + t)}`));
    record("FAIL", `git clean 会删除 ${dataHits.length} 项数据目录内容`);
  }

  if (otherHits.length > 0) {
    console.log(`  ${WARN} 另有 ${otherHits.length} 项非数据文件会被删除（示例）：`);
    otherHits.slice(0, 10).forEach((t) => console.log(`      ${C.y("· " + t)}`));
    if (otherHits.length > 10) console.log(`      ${C.d(`... 其余 ${otherHits.length - 10} 项省略`)}`);
    const userCfg = otherHits.filter((t) => /extra_model_paths|\.yaml$|\.json$/i.test(t));
    if (userCfg.length) {
      record("WARN", `会被删除的未跟踪文件中含用户配置: ${userCfg.slice(0, 3).join(", ")}`);
    }
    record("WARN", `${otherHits.length} 项未跟踪的非数据文件会被 clean 删除`);
  } else {
    console.log(`  ${PASS} 无其他未跟踪文件会被删除`);
  }
}

// 2.4 工作区脏状态 —— stash 会吞掉这些改动
console.log(`\n${C.b("  工作区改动（switchTo 的 stash 会把这些改动压入 stash 栈，且代码里从不 pop）")}`);
const st = await git(["status", "--porcelain"]);
const dirty = st.out
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter(Boolean);
if (dirty.length === 0) {
  console.log(`  ${PASS} 工作区干净，stash 不会产生副作用`);
} else {
  console.log(`  ${WARN} 有 ${dirty.length} 项改动（前 15 条）：`);
  dirty.slice(0, 15).forEach((l) => console.log(`      ${C.y("· " + l)}`));
  if (dirty.length > 15) console.log(`      ${C.d(`... 其余 ${dirty.length - 15} 条省略`)}`);
  record("WARN", `工作区有 ${dirty.length} 项改动，升级时会被 stash 且不会自动恢复`);
}

// 2.5 stash 栈
const stash = await git(["stash", "list"]);
if (stash.out.trim()) {
  const n = stash.out.trim().split(/\r?\n/).length;
  console.log(`  ${WARN} stash 栈中已有 ${n} 条记录（历史升级遗留，需手动 git stash pop 才能取回）`);
  record("WARN", `stash 栈有 ${n} 条未恢复记录`);
} else {
  console.log(`  ${PASS} stash 栈为空`);
}

// ============================================================
// 3. 升级路径预演
// ============================================================
section("3. 升级路径预演（不执行切换）");

if (!existsSync(join(REPO, ".git"))) {
  console.log(`${FAIL} 无 git 仓库，跳过。`);
} else {
  const head = await git(["rev-parse", "HEAD"]);
  const curTag = await git(["describe", "--tags"]);
  console.log(`${INFO} 当前 HEAD : ${head.out.trim()}`);
  console.log(`${INFO} 当前版本 : ${curTag.out.trim() || "(无 tag)"}`);

  // 3.1 tag 可解析性
  const tags = await git(["tag", "--list"]);
  const tagList = tags.out
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean);
  const stable = tagList.filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
  console.log(`\n  ${INFO} 本地共 ${tagList.length} 个 tag（稳定版 ${stable.length} 个）`);

  const probe = [stable[0], stable[1], "master"].filter(Boolean);
  for (const t of probe) {
    const r = await git(["rev-parse", "--verify", `${t}^{commit}`]);
    console.log(`  ${r.code === 0 ? PASS : FAIL}  目标 ${t.padEnd(12)} 可解析 ${C.d(r.out.trim().slice(0, 10))}`);
    if (r.code !== 0) record("FAIL", `目标版本 ${t} 无法解析，切换会失败`);
  }

  // 3.2 网络 / fetch 探测（--dry-run 不改引用）
  console.log(`\n${C.b("  git fetch --tags --dry-run（探测网络与远端，不更新任何引用）")}`);
  const fetchDry = await git(["fetch", "--tags", "--force", "--dry-run"], { timeout: 60_000 });
  if (fetchDry.code === 0) {
    const out = fetchDry.out.trim();
    console.log(`  ${PASS} fetch 探测成功${out ? "，有可更新引用" : "，无新引用"}`);
    if (out) console.log(C.d(out.split(/\r?\n/).slice(0, 5).map((l) => "      " + l).join("\n")));
  } else {
    console.log(`  ${WARN} fetch 探测失败（不影响已有 tag 的切换，但拿不到新版本）`);
    console.log(`      ${C.d(fetchDry.out.trim().split(/\r?\n/).slice(0, 3).join(" | "))}`);
    record("WARN", "git fetch 失败，无法获取新版本（代理/网络问题）");
  }

  // 3.3 回滚能力验证：currentRef 返回的 commit 是否是合法 rev
  const fullCommit = head.out.trim();
  const rb = await git(["rev-parse", "--verify", `${fullCommit}^{commit}`]);
  console.log(`\n  ${rb.code === 0 ? PASS : FAIL}  回滚目标 commit 可解析（失败兜底依赖它）`);

  // 3.4 checkout 删除预测 —— 升级时唯一会删除「已跟踪」文件的途径
  // git checkout 会删除「当前 HEAD 跟踪、但目标版本不存在」的文件；
  // 而 clean -fd 只删未跟踪文件。因此这一项才是数据目录的真实风险面。
  console.log(`\n${C.b("  checkout 删除预测：切到目标版本时，哪些已跟踪文件会被 git 删除")}`);
  const latestStable = (await git(["tag", "--list", "--sort=-v:refname"]))
    .out.split(/\r?\n/)
    .map((t) => t.trim())
    .filter((t) => /^v\d+\.\d+\.\d+$/.test(t))[0];
  const target = latestStable || "master";
  console.log(`  ${INFO} 以最新稳定版 ${target} 为例`);

  const curFiles = (await git(["ls-files"]))
    .out.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const tgtOut = (await git(["ls-tree", "-r", "--name-only", target])).out;
  const tgtSet = new Set(
    tgtOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  );

  if (tgtSet.size === 0) {
    console.log(`  ${WARN} 无法读取目标版本文件列表，跳过预测`);
  } else {
    const willDelete = curFiles.filter((f) => !tgtSet.has(f));
    console.log(`  ${INFO} 当前跟踪 ${curFiles.length} 个文件 / 目标版本 ${tgtSet.size} 个 / 差异 ${willDelete.length} 个`);
    const inData = willDelete.filter((f) => DATA_DIRS.includes(f.split(/[\\/]/)[0]));
    const inCode = willDelete.filter((f) => !DATA_DIRS.includes(f.split(/[\\/]/)[0]));

    if (inData.length === 0) {
      console.log(`  ${PASS} 数据目录中无任何文件会被删除`);
    } else {
      console.log(`  ${FAIL} 数据目录中 ${inData.length} 个文件会被删除：`);
      inData.slice(0, 20).forEach((f) => console.log(`      ${C.r("· " + f)}`));
      record("FAIL", `切到 ${target} 会删除数据目录中 ${inData.length} 个已跟踪文件`);
    }
    console.log(`  ${INFO} 代码目录中 ${inCode.length} 个文件会被删除（版本差异，属正常）`);
    inCode.slice(0, 8).forEach((f) => console.log(`      ${C.d("· " + f)}`));
    if (inCode.length > 8) console.log(`      ${C.d(`... 其余 ${inCode.length - 8} 个省略`)}`);
  }
}

// ============================================================
// 4. 备份与还原预演
// ============================================================
section("4. 备份与还原预演（不解压、不还原）");

const manifestPath = join(BACKUP_ROOT, "manifest.json");
console.log(`${INFO} 备份根目录: ${BACKUP_ROOT}`);

if (!existsSync(BACKUP_ROOT)) {
  console.log(`${WARN} 备份目录不存在 —— 尚未做过任何备份`);
  record("WARN", "无备份，升级失败时只能靠 git 回滚代码，python 依赖无法还原");
} else {
  let manifests = [];
  try {
    manifests = JSON.parse(readFileSync(manifestPath, "utf-8"));
    console.log(`${PASS} manifest 读取成功，共 ${manifests.length} 条备份`);
  } catch (e) {
    console.log(`${FAIL} manifest 解析失败: ${e.message}`);
    record("FAIL", "manifest.json 损坏，备份列表与还原都会失效");
  }

  const sevenZip = await find7z();
  if (!sevenZip) {
    console.log(`${WARN} 未检测到 7z —— 无法验证归档内容，也无法执行备份/还原`);
    record("FAIL", "系统未安装 7-Zip，备份与还原功能不可用");
  }

  for (const m of manifests.slice(0, 5)) {
    console.log(`\n  ${C.b("备份 " + m.id)}  ${C.d(m.createdAt || "")}`);
    console.log(`    类型=${m.type} 版本=${m.comfyuiTag} commit=${String(m.comfyuiCommit || "").slice(0, 10)}`);
    const dir = join(BACKUP_ROOT, m.id);
    const comfyArc = join(dir, "ComfyUI.7z");
    const pyArc = join(dir, "python_embeded.7z");

    // 归档存在性
    for (const [label, p] of [["ComfyUI.7z", comfyArc], ["python_embeded.7z", pyArc]]) {
      if (existsSync(p)) {
        const mb = (statSync(p).size / 1024 / 1024).toFixed(1);
        console.log(`    ${PASS} ${label.padEnd(20)} ${mb} MB`);
      } else {
        const isPy = label.startsWith("python");
        console.log(`    ${isPy ? WARN : FAIL} ${label.padEnd(20)} 缺失`);
        if (!isPy) record("FAIL", `备份 ${m.id} 缺少 ComfyUI.7z，无法还原代码`);
      }
    }

    // 回滚 commit 是否还在仓库中（还原后版本对齐的前提）
    if (m.comfyuiCommit && /^[0-9a-f]{40}$/i.test(m.comfyuiCommit)) {
      const r = await git(["rev-parse", "--verify", `${m.comfyuiCommit}^{commit}`]);
      if (r.code === 0) {
        console.log(`    ${PASS} 回滚 commit 仍在仓库中，版本对齐可成功`);
      } else {
        console.log(`    ${WARN} 回滚 commit 已不在仓库中，还原后无法对齐版本（会残留新版文件）`);
        record("WARN", `备份 ${m.id} 的 commit 已丢失，还原后会有新版文件残留`);
      }
    } else if (m.type !== "git-only") {
      console.log(`    ${WARN} 未记录有效 commit，还原后无法自动清理新版残留文件`);
    }

    // 归档内是否误含数据目录 —— 决定"还原会不会覆盖我的数据"
    if (sevenZip && existsSync(comfyArc)) {
      const listed = await new Promise((resolve) => {
        const ch = spawn(sevenZip, ["l", comfyArc, "-ba", "-slt"], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let out = "";
        ch.stdout?.on("data", (d) => (out += d.toString()));
        ch.stderr?.on("data", () => {});
        ch.on("close", () => resolve(out));
      });
      const hits = {};
      for (const d of DATA_DIRS) {
        const re = new RegExp(`(^|[\\\\/])${d}[\\\\/]`, "i");
        const n = listed.split(/\r?\n/).filter((l) => re.test(l)).length;
        if (n > 0) hits[d] = n;
      }
      const keys = Object.keys(hits);
      if (keys.length === 0) {
        console.log(`    ${PASS} 归档内不含数据目录 —— 还原不会覆盖 models/节点/工作流`);
      } else {
        console.log(`    ${FAIL} 归档内含有数据目录内容，还原时会覆盖：`);
        for (const k of keys) console.log(`        ${C.r("· " + k + ": " + hits[k] + " 项")}`);
        record("FAIL", `备份 ${m.id} 的归档含数据目录 ${keys.join("/")}，还原会覆盖用户数据`);
      }
    }
  }
  if (manifests.length > 5) console.log(`\n  ${INFO} 其余 ${manifests.length - 5} 条备份未逐一校验`);

  // 孤儿备份
  try {
    const known = new Set(manifests.map((m) => m.id));
    const orphans = readdirSync(BACKUP_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith("bk_") && !known.has(e.name));
    if (orphans.length) {
      console.log(`\n  ${WARN} 发现 ${orphans.length} 个孤儿备份目录（半成品，占空间但不可还原）`);
      orphans.forEach((o) => console.log(`      ${C.y("· " + o.name)}`));
    } else {
      console.log(`\n  ${PASS} 无孤儿备份目录`);
    }
  } catch {}
}

// ============================================================
// 5. 汇总
// ============================================================
section("审计结论");

const fails = findings.filter((f) => f.level === "FAIL");
const warns = findings.filter((f) => f.level === "WARN");

if (findings.length === 0) {
  console.log(`${PASS} 未发现任何风险项。`);
} else {
  console.log(`${C.b("发现 " + fails.length + " 个阻断项 / " + warns.length + " 个警告项：")}\n`);
  fails.forEach((f, i) => console.log(`  ${FAIL} [${i + 1}] ${f.msg}`));
  warns.forEach((f, i) => console.log(`  ${WARN} [W${i + 1}] ${f.msg}`));
}

console.log(`\n${C.d("说明：本脚本全程只读，未修改、删除或还原任何文件。")}`);
console.log(`${C.d("git clean 使用 --dry-run，git fetch 使用 --dry-run，7z 使用 l（列表）。")}\n`);
