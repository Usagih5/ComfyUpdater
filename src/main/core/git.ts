import { existsSync, readFileSync, writeFileSync, appendFileSync } from "fs";
import { join } from "path";
import { execFile } from "child_process";
import { AppSettings, VersionInfo } from "../../shared/types.js";
import { buildEnv, runAsync, LogFn, execFileAsync } from "./env.js";

export function gitDir(rootDir: string): string {
  return join(rootDir, "ComfyUI");
}

// 设置当前仓库代理（不污染全局）
export async function setProxy(settings: AppSettings, onLog: LogFn): Promise<void> {
  if (!settings.proxyHost || !settings.proxyPort) return;
  const proxy = `http://${settings.proxyHost}:${settings.proxyPort}`;
  await runAsync(
    "git",
    ["config", "http.proxy", proxy],
    { cwd: gitDir(settings.rootDir), env: buildEnv(settings), stderrLevel: "info" },
    onLog
  );
  await runAsync(
    "git",
    ["config", "https.proxy", proxy],
    { cwd: gitDir(settings.rootDir), env: buildEnv(settings), stderrLevel: "info" },
    onLog
  );
}

export async function fetchTags(settings: AppSettings, onLog: LogFn): Promise<void> {
  await setProxy(settings, onLog);
  const code = await runAsync(
    "git",
    ["fetch", "--tags", "--force"],
    { cwd: gitDir(settings.rootDir), env: buildEnv(settings), stderrLevel: "info" },
    onLog
  );
  if (code !== 0) throw new Error("git fetch --tags 失败");
}

// GitHub releases 源码包大小缓存
let releaseSizeCache: Map<string, number> | null = null;

async function fetchReleaseSizeMap(): Promise<Map<string, number>> {
  if (releaseSizeCache) return releaseSizeCache;
  releaseSizeCache = new Map();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const res = await fetch("https://api.github.com/repos/comfyanonymous/ComfyUI/releases?per_page=100", {
      signal: controller.signal,
      headers: { "User-Agent": "ComfyUpdater" },
    });
    clearTimeout(timer);
    if (!res.ok) return releaseSizeCache;
    const releases = (await res.json()) as any[];
    for (const r of releases) {
      const tag = r.tag_name as string | undefined;
      const assets = r.assets as any[] | undefined;
      if (!tag || !assets) continue;
      const source = assets.find((a) => /source\.code\.(tar\.gz|zip)/i.test(a.name || ""));
      if (source && typeof source.size === "number") {
        releaseSizeCache.set(tag, source.size);
      }
    }
  } catch {
    /* 忽略网络失败 */
  }
  return releaseSizeCache;
}

// 异步获取 GitHub release 源码包大小，逐个回调（先快后补）
export async function fetchReleaseSizes(
  settings: AppSettings,
  onSize: (tag: string, bytes: number) => void
): Promise<void> {
  const sizeMap = await fetchReleaseSizeMap();
  for (const [tag, bytes] of sizeMap.entries()) {
    onSize(tag, bytes);
  }
}

// 列出所有 tag（按版本号排序），并标记当前
export async function listVersions(settings: AppSettings): Promise<Omit<VersionInfo, "isCurrent">[]> {
  const repo = gitDir(settings.rootDir);
  const env = buildEnv(settings);

  const tags = await new Promise<string>((resolve) => {
    execFile("git", ["tag", "--list"], { cwd: repo, env }, (err: Error | null, out: string) => {
      resolve(err ? "" : out);
    });
  });
  const list = tags
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((tag) => ({ tag, isStable: /^v\d+\.\d+\.\d+$/.test(tag) }));

  // 版本号排序（稳定版在前）。
  // 非 vX.Y.Z 格式的 tag（如 v0.3.0rc1）会解析出 NaN，此时退化为字符串比较保证顺序稳定。
  list.sort((a, b) => {
    const pa = a.tag.replace(/^v/, "").split(".").map(Number);
    const pb = b.tag.replace(/^v/, "").split(".").map(Number);
    if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) {
      return b.tag.localeCompare(a.tag);
    }
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = pa[i] || 0;
      const y = pb[i] || 0;
      if (x !== y) return y - x; // 降序
    }
    return 0;
  });

  // 追加 master（开发版）
  list.push({ tag: "master", isStable: false });

  // 一次性批量获取所有 tag 的 commit + 提交日期（避免每 tag 起两个 git 进程）
  const metaMap = new Map<string, { commit: string; publishedAt: string }>();
  const tagOnlyList = list.filter((v) => v.tag !== "master");
  if (tagOnlyList.length > 0) {
    const bulk = await new Promise<string>((resolve) => {
      let out = "";
      const child = execFile(
        "git",
        [
          "for-each-ref",
          "--format=%(refname:short)|%(objectname:short)|%(creatordate:iso8601)",
          "refs/tags",
        ],
        { cwd: repo, env }
      );
      child.stdout?.on("data", (data: Buffer) => {
        out += data.toString();
      });
      child.stderr?.on("data", () => {});
      child.on("exit", () => resolve(out));
    });
    for (const line of bulk.split(/\r?\n/)) {
      const [tag, commit, date] = line.trim().split("|");
      if (tag && commit) {
        metaMap.set(tag, { commit: commit.slice(0, 7), publishedAt: date || "" });
      }
    }
  }

  // master 补上 commit 短哈希，展示与 tag 一致（无 master 分支时留空）
  let masterCommit = "";
  try {
    const m = await execFileAsync("git", ["rev-parse", "--short", "master"], { cwd: repo, env });
    if (m.code === 0) masterCommit = m.stdout.trim();
  } catch {
    /* ignore */
  }

  return list.map((v) => ({
    ...v,
    commit:
      v.tag === "master"
        ? masterCommit || undefined
        : metaMap.get(v.tag)?.commit,
    publishedAt: v.tag === "master" ? "" : metaMap.get(v.tag)?.publishedAt || "",
    sizeBytes: 0,
  }));
}

export async function currentRef(settings: AppSettings): Promise<{ tag: string; commit: string }> {
  const repo = gitDir(settings.rootDir);
  const env = buildEnv(settings);
  // 全异步并行执行；tag 解析三级回退：精确 tag → 最近 tag(describe) → 分支名
  const [head, exact, near, branch] = await Promise.all([
    execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo, env }),
    execFileAsync("git", ["describe", "--tags", "--exact-match", "HEAD"], { cwd: repo, env }),
    execFileAsync("git", ["describe", "--tags"], { cwd: repo, env }),
    execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo, env }),
  ]);
  const commit = head.code === 0 ? head.stdout.trim() : "";
  let tag = "";
  if (exact.code === 0 && exact.stdout.trim()) {
    tag = exact.stdout.trim(); // 正好在 tag 上：v0.31.1
  } else if (near.code === 0 && near.stdout.trim()) {
    // git describe --tags 返回最近 tag + 偏移：v0.22.0-83-gcd45f42a
    // 截断成友好格式：v0.22.0 (+83)，去掉长哈希
    const m = near.stdout.trim().match(/^(.+)-(\d+)-g[0-9a-f]+$/);
    tag = m ? `${m[1]} (+${m[2]})` : near.stdout.trim();
  } else if (branch.code === 0 && branch.stdout.trim() && branch.stdout.trim() !== "HEAD") {
    tag = branch.stdout.trim();
  } else {
    tag = commit ? commit.slice(0, 7) : "unknown"; // 兜底显示短哈希
  }
  return { tag, commit };
}

// 借鉴 ComfyUI-Manager switch：stash + checkout + clean
export async function switchTo(settings: AppSettings, target: string, onLog: LogFn): Promise<void> {
  await setProxy(settings, onLog);
  const repo = gitDir(settings.rootDir);
  const env = buildEnv(settings, repo);

  // 注意：所有 ComfyUpdater 自己产生的 stash 都统一带 "comfyupdater:" 前缀标记，
  // 以便崩溃恢复时只还原"我们压的"条目，不碰用户升级前自己手动 stash 的历史改动。
  await runAsync(
    "git",
    ["stash", "push", "--include-untracked", "-m", "comfyupdater: switch-protect"],
    { cwd: repo, env, stderrLevel: "info" },
    onLog
  );
  const code = await runAsync("git", ["checkout", target], { cwd: repo, env, stderrLevel: "info" }, onLog);
  if (code !== 0) throw new Error(`切换到 ${target} 失败`);
  await runAsync("git", ["clean", "-fd"], { cwd: repo, env, stderrLevel: "info" }, onLog);
}

// 工作区未提交改动（porcelain 行列表）。
// 升级切换会把它们 stash 走且不自动恢复，升级前应据此向用户发出明确警告。
export async function dirtyFiles(settings: AppSettings): Promise<string[]> {
  const r = await execFileAsync("git", ["status", "--porcelain"], {
    cwd: gitDir(settings.rootDir),
    env: buildEnv(settings),
  });
  if (r.code !== 0) return [];
  return r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// 把当前工作区改动（含未跟踪文件）压入 stash 保护起来，返回是否真的产生了新条目。
//
// 用于回滚前保护用户改动：回滚要执行 checkout --force，它会丢弃工作区一切改动。
// 若升级在 switchTo 的 stash 之前就失败（或 stash 本身失败），用户改动仍在工作区，
// 此时直接 checkout 会造成不可逆丢失。先压栈再回滚，改动就多一层保险。
export async function stashPush(
  settings: AppSettings,
  onLog: LogFn,
  message: string
): Promise<boolean> {
  const repo = gitDir(settings.rootDir);
  const env = buildEnv(settings, repo);
  // 预检：工作区无改动时直接返回 false。
  // 否则部分 git 版本在干净工作区下 `git stash push` 仍会创建一条空条目
  // （exit 0 + "No local changes to save"），导致"是否真的保护了改动"误判为 true，
  // 进而回滚后多余的 stashPop 会弹错条目、扰乱 stash 栈。
  const dirty = await dirtyFiles(settings);
  if (dirty.length === 0) return false;
  const before = await stashCount(settings);
  const code = await runAsync(
    "git",
    ["stash", "push", "--include-untracked", "-m", message],
    { cwd: repo, env, stderrLevel: "info" },
    onLog
  );
  if (code !== 0) return false;
  const after = await stashCount(settings);
  return after > before;
}

// 尝试把最近一次 stash 弹回工作区。成功返回 true。
// 冲突或工作区不干净时会失败 —— 此时改动仍安全留在 stash 里，不会被丢弃。
export async function stashPop(settings: AppSettings, onLog: LogFn): Promise<boolean> {
  const repo = gitDir(settings.rootDir);
  const env = buildEnv(settings, repo);
  const code = await runAsync(
    "git",
    ["stash", "pop"],
    { cwd: repo, env, stderrLevel: "info" },
    onLog
  );
  return code === 0;
}

// 只还原 ComfyUpdater 自己产生的 stash 条目，不碰用户升级前手动 stash 的历史改动。
//
// 所有产品产生的 stash 都带 "comfyupdater:" 前缀（见 stashPush / switchTo）。
// 崩溃恢复时从栈顶向下弹：栈顶若是我们压的（switch-protect / rollback-protect /
// crash-recover-protect）就弹回还原用户改动；一旦遇到不带前缀的条目（用户的旧
// stash）立即停手，绝不越界；遇到冲突弹不动也停（改动安全留在栈里）。这样即便
// 用户升级前自己 `git stash` 过，也不会被误弹回工作区造成混淆或覆盖。
// 返回：弹完后栈里仍剩下的「comfyupdater:」前缀条目数（即我们未能自动还原的条目）。
// 调用方可据此只统计「我们自己的」未还原条数，避免把用户升级前的旧 stash 条数也算进提示里。
export async function popOwnedStash(settings: AppSettings, onLog: LogFn): Promise<number> {
  const repo = gitDir(settings.rootDir);
  const env = buildEnv(settings, repo);
  while (true) {
    // 注意：runAsync 返回的是退出码而非 stdout，这里必须用 execFileAsync 取列表文本
    const r = await execFileAsync("git", ["stash", "list"], { cwd: repo, env });
    if (r.code !== 0) break;
    const list = r.stdout.trim();
    // 没有我们自己的条目了（含用户旧 stash 已出现在栈顶）就停
    if (!list.includes("comfyupdater:")) break;
    const top = list.split(/\r?\n/)[0];
    if (!top.includes("comfyupdater:")) break;
    if (!(await stashPop(settings, onLog))) break;
  }
  // 统计剩余我方条目数：只数带前缀的，用户的旧 stash 不算
  const r = await execFileAsync("git", ["stash", "list"], { cwd: repo, env });
  if (r.code !== 0) return 0;
  return r.stdout
    .split(/\r?\n/)
    .filter((s) => s.trim().includes("comfyupdater:"))
    .length;
}

// stash 栈条数（升级完成后提示用户找回历史改动用）
export async function stashCount(settings: AppSettings): Promise<number> {
  const r = await execFileAsync("git", ["stash", "list"], {
    cwd: gitDir(settings.rootDir),
    env: buildEnv(settings),
  });
  if (r.code !== 0) return 0;
  return r.stdout.split(/\r?\n/).filter((s) => s.trim()).length;
}

// 精确切换到指定 ref（tag / 分支 / 完整 commit hash），用于回滚与还原。
// 与 switchTo 的两点关键差异：
// 1) 不做 stash —— 回滚时若再 stash，会把"升级留下的残留改动"压入 stash 栈，
//    用户原始工作区改动被层层堆叠，再也回不来。
// 2) 用 --force 强制覆盖 —— 回滚必须无视工作区的中间态改动，确保干净落到目标提交。
//
// 【为什么回滚必须传完整 commit 而不是 tag】
// currentRef() 在 HEAD 不正落在 tag 上时，返回的是 git describe 压缩后的
// 展示格式，形如 "v0.22.0 (+83)"（见该函数实现）。这并不是一个合法的 git rev，
// 拿它执行 `git checkout` 必然失败。因此回滚一律使用 before.commit（完整 hash）。
//
// 【clean 选项：默认关闭是有意的】
// 还原场景要保留用户自行放置的未跟踪文件（如自写节点脚本），故默认不 clean；
// 仅升级回滚时显式开启，用于清除升级过程残留的未跟踪文件。
// 注意：命令 checkout 本身就会删除「当前 HEAD 跟踪、但目标 commit 中不存在」
// 的文件，因此残留的新版文件不依赖 clean 也能被清除。
export async function checkoutRef(
  settings: AppSettings,
  ref: string,
  onLog: LogFn,
  opts: { clean?: boolean } = {}
): Promise<void> {
  await setProxy(settings, onLog);
  const repo = gitDir(settings.rootDir);
  const env = buildEnv(settings, repo);

  const code = await runAsync("git", ["checkout", "--force", ref], { cwd: repo, env, stderrLevel: "info" }, onLog);
  if (code !== 0) throw new Error(`切换到 ${ref} 失败`);
  if (opts.clean) {
    // 数据目录已被 .gitignore 保护，不会被误删
    await runAsync("git", ["clean", "-fd"], { cwd: repo, env, stderrLevel: "info" }, onLog);
  }
}

export async function isGitRepo(rootDir: string): Promise<boolean> {
  return existsSync(join(gitDir(rootDir), ".git"));
}

// 读取 origin remote 地址，用于判断是否为官方仓库
export async function getRemoteUrl(settings: AppSettings): Promise<string> {
  const repo = gitDir(settings.rootDir);
  const env = buildEnv(settings);
  const r = await execFileAsync("git", ["remote", "get-url", "origin"], { cwd: repo, env });
  return r.code === 0 ? r.stdout.trim() : "";
}

// 当前仓库 .git 目录的绝对路径（用于诊断日志）
export function gitDirPath(rootDir: string): string {
  return join(gitDir(rootDir), ".git");
}

// 用户数据目录，初始化 git 前必须确保被 .gitignore 忽略
const USER_DIRS = ["models/", "output/", "input/", "user/", "custom_nodes/", "*.7z", "backups/"];

function ensureGitignore(repo: string, onLog: LogFn): void {
  const gi = join(repo, ".gitignore");
  const needed = new Set(USER_DIRS);
  if (existsSync(gi)) {
    const content = readFileSync(gi, "utf-8");
    content.split(/\r?\n/).forEach((line) => {
      const t = line.trim();
      if (t && !t.startsWith("#")) needed.delete(t.replace(/^\//, ""));
    });
  }
  if (needed.size === 0) return;
  const lines = Array.from(needed);
  onLog("info", `补全 .gitignore 忽略项: ${lines.join(", ")}`);
  if (existsSync(gi)) {
    appendFileSync(gi, "\n# ComfyUpdater auto-added\n" + lines.join("\n") + "\n");
  } else {
    writeFileSync(gi, "# ComfyUpdater auto-added\n" + lines.join("\n") + "\n");
  }
}

// 把官方 zip 安装目录原地初始化为一个可用于版本切换的 git 仓库
export async function initGitRepo(settings: AppSettings, onLog: LogFn): Promise<void> {
  const repo = gitDir(settings.rootDir);
  const env = buildEnv(settings);
  await setProxy(settings, onLog);

  onLog("info", "在目标目录初始化 git 仓库...");
  const gitOpts = { cwd: repo, env, stderrLevel: "info" as const };
  let code = await runAsync("git", ["init"], gitOpts, onLog);
  if (code !== 0) throw new Error("git init 失败");

  code = await runAsync(
    "git",
    ["remote", "add", "origin", "https://github.com/comfyanonymous/ComfyUI.git"],
    gitOpts,
    onLog
  );
  // remote 可能已存在，忽略错误继续
  if (code !== 0) {
    onLog("warn", "remote add 失败或已存在，继续 fetch...");
  }

  onLog("info", "拉取官方仓库 tag 列表...");
  code = await runAsync("git", ["fetch", "origin", "--tags", "--depth", "1"], gitOpts, onLog);
  if (code !== 0) throw new Error("git fetch tags 失败");

  // 保护用户数据：确保 models/output/input/user/custom_nodes 被忽略
  ensureGitignore(repo, onLog);

  // 把当前 zip 已有文件提交为 baseline，否则 checkout tag 会冲突
  onLog("info", "将当前文件登记为初始快照...");
  await runAsync("git", ["config", "user.email", "comfyupdater@local"], gitOpts, onLog);
  await runAsync("git", ["config", "user.name", "ComfyUpdater"], gitOpts, onLog);
  await runAsync("git", ["add", "-A"], gitOpts, onLog);
  code = await runAsync("git", ["commit", "-m", "baseline: init from official zip"], gitOpts, onLog);
  if (code !== 0) {
    onLog("warn", "初始 commit 失败（可能是空提交），继续...");
  }
}

