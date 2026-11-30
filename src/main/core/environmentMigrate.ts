import { migrationFiles, migrationPackageIdentity, previewMigrationConflicts, hashMigrationFile, type MigrationConflict, type MigrationPackageIdentity } from './migrationConflicts.js';
import { execFile, spawn } from 'node:child_process';
import { promises as fs, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { get } from 'node:http';
import { pathKey } from './workspaces.js';
import { validateWorkspace, writeManagedJson, safePath } from './workspaces.js';
import { openSqliteReadOnly } from './sqliteRead.js';
import { contained, readBoundedJson } from './nodeSafety.js';
import { redact } from './launchProfiles.js';
import { validMigrationRecord, validMigrationPlan, MIGRATION_REGENERATE } from '../../shared/migrationValidation.js';

// 迁移到新版官方便携环境的专用引擎。合同：
// - 原环境（root() 指向的当前环境）全程只读，绝不写入；模型引用走
//   ComfyUI 官方 extra_model_paths.yaml 机制，不创建任何链接。
// - 用户数据 = 上游便携布局之外的内容：models/input/output/user/custom_nodes
//   的内容 + 原环境根目录下非标准目录 + extra_model_paths.yaml（如存在）。
// - 新环境来自用户手动下载/解压的官方便携包，本引擎不联网下载。

export const PORTABLE_TOP_DIRS = ['comfyui', 'python_embeded', 'update', '_comfyup_backups'] as const;
const USER_LOG_PATTERN = /comfyui(\.prev\d*)?\.log$/i;
const DATA_DIRS = ['models', 'input', 'output', 'user', 'userdata', 'custom_nodes'] as const;
const MIGRATION_YAML_KEY = 'comfyupdater_migration';

export interface MigrationCommand { tool: 'python'; args: string[]; cwd: string; indexUrl?: string; constraints?: string; extra?: string[] }
export interface MigrationExecutor { execute(command: MigrationCommand): Promise<{ stdout: string }> }
export interface MigrationRuntime {
  launch(root: string, profile: { name: string; mode: 'gpu' | 'cpu'; port: number; extraArgs: string[] }): Promise<{ ok: boolean; error?: string }>;
  state(root: string): Promise<{ state: string; ready: boolean; running: boolean; logs?: string[]; error?: string }>;
  stop(root: string): Promise<{ ok: boolean }>;
}
export interface MigrationItem { kind: string; label: string; source: string; strategy: 'copy' | 'reference' | 'skip'; bytes: number; entries: number }
// 迁移进度阶段：scan 统计源环境 → archive 校验/解压安装包 → preflight 只读预检 →
// copy 复制用户数据 → deps 装节点依赖。生成计划（scan/archive/preflight）与执行共用同一条通道。
export type MigrationStage = 'scan' | 'archive' | 'preflight' | 'extract' | 'copy' | 'deps';
export interface MigrationProgress {
  stage: MigrationStage;
  /** 0–100；无法精确估算的阶段（扫描巨型目录）停在阶段基线上，由 detail 递增表明仍在推进 */
  percent: number;
  label: string;
  copiedBytes: number;
  totalBytes: number;
  /** 细粒度补充：已扫描条目数 / 当前文件数 / 7z 百分比等 */
  detail?: string;
}
export interface MigrationPlanPreview {
  schema: 1; token: string; sourceRoot: string; targetRoot: string; packagePath: string; packageKind: 'archive' | 'directory';
  items: MigrationItem[]; extraCandidates: string[]; referencedCategories: string[];
  copiedBytes: number; requiredBytes: number; freeBytes: number; createdAt: string;
  preflight?: MigrationPreflight;
  conflicts?: MigrationConflict[]; conflictsStatus?: 'pending' | 'ready'; packageIdentity?: MigrationPackageIdentity;
  archiveWrapper?: string | null;
  ownership?: MigrationOwnership; preparedArchive?: boolean;
  journal?: { files: Record<string, {sha256: string; source: string}>; packageReady: boolean; groups: string[] };
  phase?: string; error?: string;
}
export interface MigrationVersionCell { name: string; from: string; to: string; note?: string }
export interface DbMigrationWarn { revision: string; downRevision: string | null; note: string; affectedTags?: number; affectedAssets?: number }
export interface DbMigrationLoss { revision: string; table: string; rows: number | null; kind: 'drop-table' | 'delete-rows' }
export interface NodePreflight {
  name: string; hasRequirements: boolean; requirementsRaw?: string; hasInstallScript: boolean;
  pythonRequires?: string | null; gitDeps: string[]; usesRembg: boolean;
  /** 与目标环境实际版本冲突的固定项（如 torch==2.1.0、numpy<2）；pip 会因约束文件报错 */
  pinConflicts: string[];
}
export interface MigrationPreflight {
  versionSpan: MigrationVersionCell[];
  dbMigrations: {
    current: string | null; target: string | null; steps: DbMigrationWarn[];
    willDropTags: number; willDropAssets: number; autoBacksUp: boolean;
    /** 逐步展开的「丢哪张表、丢几行」，只统计用户库里真实存在的表 */
    losses: DbMigrationLoss[];
    /** 源库各表当前行数，便于在 UI 上解释「本来就没有数据」 */
    tableCounts: Record<string, number>;
    walView?: 'unknown' | 'main-file-only'; unknownRisk?: boolean;
  };
  nodes: NodePreflight[];
  gitAvailable: boolean;
  notes: string[];
}
export interface MigrationRecord extends MigrationPlanPreview {
  stage: 'planned' | 'copied' | 'deps' | 'verified'; name: string; tag: 'stable' | 'experimental';
  workspaceId?: string; yamlFile?: string; installScripts: string[];
  ownership?: MigrationOwnership; recoveryPoint?: MigrationRecoveryPoint;
  depsResults?: { name: string; kind: 'requirements' | 'install.py'; ok: boolean; error?: string }[];
  verifyReport?: { ready: boolean; classes: number | null; importFailed: string[]; notes: string[]; logTail: string[] };
}

export interface MigrationOwnership { id: string; targetRoot: string; sourceRoot: string; token: string; dev: number; ino: number }
export interface MigrationRecoveryPoint { directory: string; files: { name: string; sha256: string; bytes: number }[]; walView: 'unknown' | 'main-file-only'; stable: true }
const OWNER_FILE = '.comfyup-migration-owner.json';
const reservedMigrationTop = (name: string) => [OWNER_FILE, '.comfyup-staging', '_comfyup_backups', '_comfyup_migrate_tmp'].includes(name.toLowerCase());
export async function assertMigrationPath(root: string, candidate: string): Promise<void> {
  if (!contained(root, candidate)) throw new Error('路径超出迁移目标');
  const canonical = await safePath(root);
  if (path.resolve(canonical).toLowerCase() !== path.resolve(root).toLowerCase()) throw new Error('迁移目标身份变化');
  let current = path.resolve(candidate);
  while (true) {
    try { const st = await fs.lstat(current); await safePath(current); if (st.isFile() && st.nlink !== 1) throw new Error('拒绝硬链接: ' + current); break; }
    catch (e: any) { if (e.code !== 'ENOENT') throw e; const parent = path.dirname(current); if (parent === current) throw e; current = parent; }
  }
}
export async function assertMigrationOwnership(record: Pick<MigrationRecord, 'ownership' | 'targetRoot' | 'sourceRoot' | 'token'>): Promise<void> {
  const owner = record.ownership;
  if (!owner || owner.targetRoot !== record.targetRoot || owner.sourceRoot !== record.sourceRoot || owner.token !== record.token) throw new Error('迁移目标缺少有效所有权绑定，请重新生成迁移');
  await safePath(record.targetRoot);
  const st = await fs.lstat(record.targetRoot);
  const file = path.join(record.targetRoot, OWNER_FILE);
  await assertMigrationPath(record.targetRoot, file);
  const disk = await readBoundedJson(file, 8192);
  if (st.dev !== owner.dev || st.ino !== owner.ino || JSON.stringify(disk) !== JSON.stringify(owner)) throw new Error('迁移目标所有权或目录身份变化');
}
async function streamHash(file: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256'); let bytes = 0;
  const handle = await fs.open(file, 'r');
  try { for await (const chunk of handle.createReadStream({ autoClose: false })) { hash.update(chunk); bytes += chunk.length; } }
  finally { await handle.close(); }
  return { sha256: hash.digest('hex'), bytes };
}
export async function captureMigrationRecoveryPoint(sourceRoot: string, targetRoot: string, guard: () => Promise<void>): Promise<MigrationRecoveryPoint> {
  const directory = path.join(targetRoot, '_comfyup_backups', 'migration-recovery-' + randomUUID());
  const source = path.join(sourceRoot, 'ComfyUI', 'user', 'comfyui.db');
  const snapshot = async () => {
    const files: MigrationRecoveryPoint['files'] = [];
    for (const suffix of ['', '-wal', '-shm']) {
      const file = source + suffix;
      try { await safePath(file); const st = await fs.lstat(file); if (!st.isFile() || st.nlink !== 1) throw new Error('数据库不是独立普通文件'); files.push({ name: 'comfyui.db' + suffix, ...await streamHash(file) }); }
      catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    }
    return files;
  };
  const before = await snapshot();
  await guard(); await assertMigrationPath(targetRoot, directory); await fs.mkdir(directory, { recursive: true });
  for (const file of before) {
    await guard(); const to = path.join(directory, file.name); await assertMigrationPath(targetRoot, to);
    await fs.copyFile(path.join(path.dirname(source), file.name), to, fsConstants.COPYFILE_EXCL);
    if ((await streamHash(to)).sha256 !== file.sha256) throw new Error('数据库恢复点复制期间发生变化');
  }
  if (JSON.stringify(before) !== JSON.stringify(await snapshot())) throw new Error('数据库/WAL/SHM 不稳定，拒绝继续迁移');
  return { directory, files: before, walView: before.some(f => f.name.endsWith('-wal')) ? 'unknown' : 'main-file-only', stable: true };
}

export function isHttpsUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !url.hostname || /[\s\x00-\x1f]/.test(value)) throw new Error('仅支持无凭据的 HTTPS 地址');
  return url.href;
}
function safeBasename(value: string): string {
  if (!value || value.length > 120 || /[\\/:*?"<>|\x00-\x1f]/.test(value) || /[. ]$/.test(value) ||
    /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(value) || value === '.' || value === '..') throw new Error('目录名不安全');
  return value;
}
function sevenZipCommand(sevenZip: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => execFile(sevenZip, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
    (error, stdout) => error ? reject(new Error(String((error as any).stderr || error.message).slice(-4096))) : resolve(String(stdout))));
}
// 带百分比回调的 7z 调用：-bsp1 让 7z 把进度写进 stdout（形如 " 17%"），逐块解析后回调。
// 仅收集最后 4096 字节作为错误摘要，避免把整个 listing 攒在内存里。
function sevenZipWithProgress(sevenZip: string, args: string[], timeoutMs: number, onPercent?: (percent: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(sevenZip, args, { windowsHide: true });
    const chunks: string[] = [];
    let tail = '';
    let last = -1;
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; child.kill(); reject(new Error('7-Zip 操作超时')); } }, timeoutMs);
    const scan = (text: string) => {
      if (!onPercent) return;
      const matches = [...text.matchAll(/(\d{1,3})%/g)];
      if (!matches.length) return;
      const value = Number(matches[matches.length - 1][1]);
      if (value !== last && value >= 0 && value <= 100) { last = value; onPercent(value); }
    };
    child.stdout?.on('data', (data: Buffer) => {
      const text = data.toString('utf8');
      chunks.push(text);
      tail = (tail + text).slice(-4096);
      scan(text);
    });
    child.stderr?.on('data', (data: Buffer) => { tail = (tail + data.toString('utf8')).slice(-4096); });
    child.on('error', error => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error(String(error))); } });
    child.on('close', code => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (code === 0 || code === 1) resolve(chunks.join('')); // 7z 退出码 1 = 有警告但可用
      else reject(new Error(tail || `7-Zip 退出码 ${code}`));
    });
  });
}
function checkArchivePathParts(parts: string[]): void {
  if (parts.some(p => !p || p === '.' || p === '..' || /[<>:"|?*\x00-\x1f]/.test(p) || /[. ]$/.test(p) ||
    /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p))) throw new Error(`归档条目不安全: ${parts.join('/')}`);
}
// 校验官方便携包：入口文件齐全、无链接/重解析点、顶层布局受限、且不夹带用户数据。
// GitHub 官方包会把全部内容包在顶层目录（如 ComfyUI_windows_portable/）里：识别并返回 wrapper，解压后上移一层。
// entries 是全部归档条目相对 wrapper 的路径（正斜杠），供预检解析包内 dist-info 版本，避免二次 7z l。
export async function validatePortableArchive(sevenZip: string, arc: string, progress?: (p: { phase: 'test' | 'list'; percent: number }) => void): Promise<{ entries: number; wrapper: string | null; extras: string[]; smuggledDataDirs: string[]; paths: string[] }> {
  await safePath(arc);
  const stat = await fs.lstat(arc);
  if (!stat.isFile()) throw new Error('安装包必须是普通文件');
  await sevenZipWithProgress(sevenZip, ['t', arc, '-y', '-bsp1'], 30 * 60_000, percent => progress?.({ phase: 'test', percent }));
  const listing = await sevenZipWithProgress(sevenZip, ['l', arc, '-slt', '-ba', '-sccUTF-8'], 10 * 60_000, percent => progress?.({ phase: 'list', percent }));
  const parsed: { parts: string[]; isFolder: boolean }[] = [];
  for (const block of listing.split(/\r?\n\r?\n/)) {
    const match = block.match(/^Path = (.+)$/m);
    if (!match) continue;
    const relative = match[1].replace(/\r$/, '');
    const parts = relative.split(/[\\/]/);
    checkArchivePathParts(parts);
    if (/^(Symbolic Link|Hard Link) = /m.test(block) || /^Attributes = .*([lL]|Reparse)/m.test(block)) throw new Error(`归档含链接/重解析点: ${relative}`);
    parsed.push({ parts, isFolder: /^Folder = \+/m.test(block) || /^Attributes = D/m.test(block) });
  }
  if (!parsed.length) throw new Error('归档没有有效条目');
  const tops = new Set(parsed.map(e => e.parts[0].toLowerCase()));
  let wrapper: string | null = null;
  if (tops.size === 1 && !PORTABLE_TOP_DIRS.includes([...tops][0] as any)) wrapper = parsed[0].parts[0];
  let mainEntry = false, pythonEntry = false, count = 0;
  const extras = new Set<string>();
  const smuggled = new Set<string>();
  const paths: string[] = [];
  for (const entry of parsed) {
    let parts = entry.parts;
    // 记录「归档内原始路径」（含 wrapper），后续要拿它喂 `7z e`；剥 wrapper 只用于布局校验。
    const archivePath = parts.join('/');
    if (wrapper) {
      if (parts[0].toLowerCase() !== wrapper.toLowerCase()) throw new Error(`归档顶层条目超出便携布局: ${parts.join('/')}`);
      parts = parts.slice(1);
      if (!parts.length) continue;            // wrapper 目录本身
    }
    const top = parts[0].toLowerCase();
    // 未知顶层目录视为包内自带内容（如 advanced/），放行并记录——与迁移原则一致：非上游内容一并带入新环境。
    // 包内 ComfyUI/ 下的用户数据目录（custom_nodes/input/output/user/models）同样放行并记录，不再视为夹带：
    // 用户自行打包的环境正是希望这些内容直接进入新环境；迁移执行时的合并写入绝不覆盖既有文件。
    if (parts.length === 1) {
      if (!entry.isFolder && !/\.(bat|txt|ico|md|gitignore|json|ya?ml)$/i.test(parts[0])) throw new Error(`归档顶层文件超出便携布局: ${parts.join('/')}`);
      if (entry.isFolder && !PORTABLE_TOP_DIRS.includes(top as any)) extras.add(parts[0]);
    } else if (!PORTABLE_TOP_DIRS.includes(top as any)) extras.add(parts[0]);
    else if (top === 'comfyui' && DATA_DIRS.includes(parts[1].toLowerCase() as any)) smuggled.add(parts[1]);
    if (parts.length === 2 && top === 'comfyui' && parts[1] === 'main.py' && !entry.isFolder) mainEntry = true;
    if (parts.length === 2 && top === 'python_embeded' && parts[1] === 'python.exe' && !entry.isFolder) pythonEntry = true;
    // 记录归档内原始路径（含 wrapper 目录，目录条目也记——.dist-info 是目录，版本只能从目录名读）。
    // 预检要用它做两件事：解析 dist-info 版本、拼 7z e 的路径参数。
    paths.push(archivePath);
    count++;
  }
  if (!mainEntry || !pythonEntry) throw new Error('归档缺少便携入口（ComfyUI/main.py 或 python_embeded/python.exe）');
  return { entries: count, wrapper, extras: [...extras].sort(), smuggledDataDirs: [...smuggled].sort(), paths };
}
export async function extractPortableArchive(sevenZip: string, arc: string, target: string, wrapper: string | null, onPercent?: (percent: number) => void, guard?: () => Promise<void>): Promise<void> {
  await guard?.();
  await safePath(path.dirname(target));
  await sevenZipWithProgress(sevenZip, ['x', arc, `-o${target}`, '-y', '-bsp1'], 60 * 60_000, onPercent);
  // 官方包带顶层包装目录时，把内容上移一层（同卷 rename，不复制）
  if (wrapper) {
    const inner = path.join(target, wrapper);
    await safePath(inner);
    for (const child of await fs.readdir(inner)) {
      await guard?.(); await safePath(path.join(inner, child));
      await assertMigrationPath(target, path.join(target, child));
      await fs.rename(path.join(inner, child), path.join(target, child));
    }
    await guard?.(); await fs.rmdir(inner);
  }
  await validateWorkspace(target);
}
// 只读统计：条目数与字节数；遇到链接/特殊文件直接失败（便携环境内不应存在）。
// onTick 用于把「已经走过多少条目」推给进度条——扫描大模型目录时无总字节数可比，条目数是最诚实的进展。
async function measureTree(root: string, maxEntries: number, onTick?: (entries: number) => void): Promise<{ bytes: number; entries: number }> {
  await safePath(root);
  let bytes = 0, entries = 0;
  async function walk(current: string, depth: number): Promise<void> {
    if (++entries > maxEntries) throw new Error('目录条目数超过统计上限');
    if (depth > 64) throw new Error('目录深度超限');
    if (onTick && entries % 512 === 0) onTick(entries);
    const st = await fs.lstat(current);
    if (st.isSymbolicLink()) throw new Error('环境内出现链接，拒绝统计: ' + current);
    if (st.isDirectory()) for (const name of (await fs.readdir(current)).sort()) await walk(path.join(current, name), depth + 1);
    else if (st.isFile()) { if (st.nlink !== 1) throw new Error('环境内出现硬链接: ' + current); bytes += st.size; }
    else throw new Error('不支持的特殊文件: ' + current);
  }
  await walk(root, 0);
  return { bytes, entries };
}
async function fileExists(file: string): Promise<boolean> {
  try { return (await fs.lstat(file)).isFile(); } catch (e: any) { if (e.code === 'ENOENT') return false; throw e; }
}
async function boundedModelCategories(modelsDir: string): Promise<string[]> {
  const result: string[] = [];
  for (const name of (await fs.readdir(modelsDir)).sort()) {
    const dir = path.join(modelsDir, name);
    const st = await fs.lstat(dir);
    if (!st.isDirectory() || name.startsWith('.') || name.startsWith('_')) continue;
    if ((await fs.readdir(dir)).length) result.push(name);
    if (result.length > 200) throw new Error('模型类别数异常');
  }
  return result;
}
function migrationYaml(categories: { kind: string; directory: string }[]): string {
  // JSON 带引号字符串是合法 YAML 标量，可安全转义反斜杠/冒号/#（与 modelPaths.ts 同一约定）。
  return '# ComfyUpdater 迁移引用：模型暂指向原环境目录；使用"实体化"复制后自动收缩。\n' + MIGRATION_YAML_KEY + ':\n' +
    categories.map(c => `  ${c.kind}: ${JSON.stringify(c.directory)}\n`).join('');
}
const SKIP_DIR_NAMES = new Set(['__pycache__', 'temp']);
const isUserNoise = (name: string) => USER_LOG_PATTERN.test(name) || /\.lock$/i.test(name);
const GIT_KNOWN_PATHS = ['C:\\Program Files\\Git\\cmd', 'C:\\Program Files (x86)\\Git\\cmd'];
let cachedGitDir: string | null | undefined;
// 探测本机 git 可执行目录，供 pip 安装 git+https:// 依赖时使用。只读、进程外探测一次并缓存。
async function findGitDir(): Promise<string | null> {
  if (cachedGitDir !== undefined) return cachedGitDir;
  const candidates: string[] = (process.env.PATH?.split(';') ?? []).filter(Boolean).concat(GIT_KNOWN_PATHS);
  for (const dir of candidates) {
    try {
      const stat = await fs.lstat(path.join(dir, 'git.exe'));
      if (stat.isFile()) { cachedGitDir = dir; return dir; }
    } catch { /* 继续探测 */ }
  }
  cachedGitDir = null;
  return null;
}
async function detectSitePackageVersionFromDir(sitePackages: string, pkg: string): Promise<string | null> {
  try { const names = await fs.readdir(sitePackages); return detectName([...names], pkg); } catch { return null; }
}
function detectName(names: string[], pkg: string): string | null {
  const origin = pkg.toLowerCase();
  // 兼容下划线/连字符两种 dist-info 命名（如 opencv_python-4.13.0.92.dist-info）
  const variants = [origin + '-', origin.split('-').join('_') + '-'];
  for (const prefix of variants) {
    const match = names.find(n => n.toLowerCase().startsWith(prefix) && /\.dist-info$/i.test(n));
    if (match) return match.slice(prefix.length, -'.dist-info'.length);
  }
  return null;
}
// 零进程探测某个便携环境 site-packages 里已装的包版本：匹配 dist-info 目录名。与 pip.ts detectTorch 同理。
async function detectSitePackageVersion(root: string, pkg: string): Promise<string | null> {
  const sp = path.join(root, 'python_embeded', 'Lib', 'site-packages');
  try { const names = await fs.readdir(sp); return detectName([...names], pkg); } catch { return null; }
}
const CONSTRAINT_PKGS = ['torch', 'torchvision', 'numpy'] as const;
interface AlembicStep {
  rev: string; down: string | null; destructive: boolean; note: string;
  dropTables: string[]; deleteFrom: string[]; dropColumns: string[]; createTables: string[];
  /** 通过「建 X_new → INSERT SELECT → DROP X → RENAME」重建的表：DROP 不丢数据 */
  rebuildTables: string[];
  /** 带 WHERE 的 DELETE：只删部分行，不算清空 */
  conditionalDeletes: string[];
  file: string;
}
// 7z `e -so a.py b.py` 把多个文件顺序拼进 stdout，没有分隔符。按「以 docstring 开头」切分：
// alembic revision 文件都以 """ 注释块起头，够稳；切不干净时由调用方回落到逐文件抽取。
function splitPythonFiles(text: string): string[] {
  const starts: number[] = [];
  const pattern = /^(?:"""|''')/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const before = text.slice(Math.max(0, match.index - 2), match.index);
    if (/[\r\n]/.test(before) || match.index === 0) starts.push(match.index);
  }
  if (starts.length <= 1) return [text];
  const chunks: string[] = [];
  for (let index = 0; index < starts.length; index++) {
    chunks.push(text.slice(starts[index], starts[index + 1] ?? text.length));
  }
  return chunks;
}
// 取某个顶层 def 的函数体（到下一个列 0 的 def/class 或文件尾）。
function extractFunctionBody(text: string, name: string): string {
  const start = new RegExp(`^def\\s+${name}\\s*\\(`, 'm').exec(text);
  if (!start) return '';
  const rest = text.slice(start.index);
  const end = /^(?:def|class)\s/m.exec(rest.slice(start[0].length));
  return end ? rest.slice(0, start[0].length + end.index) : rest;
}
// 按 down_revision 把 revision 排成升级顺序（拓扑排序；链断裂时退回文件名字典序）。
function orderAlembicChain(steps: AlembicStep[], _current: string | null): AlembicStep[] {
  const byRev = new Map(steps.map(step => [step.rev, step]));
  const ordered: AlembicStep[] = [];
  const seen = new Set<string>();
  const visit = (rev: string | null) => {
    if (!rev) return;
    const step = byRev.get(rev);
    if (!step || seen.has(rev)) return;
    seen.add(rev);
    visit(step.down);
    ordered.push(step);
  };
  for (const step of steps) if (!step.down) visit(step.rev);
  // 线性链之外的残余（多个 head / 孤立节点）按文件名追加，保证 steps 尽量完整。
  for (const step of [...steps].sort((a, b) => a.file.localeCompare(b.file))) if (!seen.has(step.rev)) { seen.add(step.rev); ordered.push(step); }
  return ordered;
}
function describeLosses(losses: { table: string; rows: number | null; kind: string }[]): string {
  if (!losses.length) return '';
  return losses.map(loss => loss.kind === 'drop-table' ? `删除表 ${loss.table}${loss.rows === null ? '' : `（${loss.rows} 行）`}` : `清空 ${loss.table} 的全部行${loss.rows === null ? '' : `（${loss.rows} 行）`}`).join('；');
}
// 判断节点 requirements 里有没有会被约束文件卡死的固定项。
// 只报「确定的冲突」：精确 `==` 且与目标包版本不同，或 `~=`/`<` 上界明显低于目标。
// 无关紧要的（比如 torch 不带版本、numpy 只写名字）不算，避免制造假警报。
function findPinConflicts(requirements: string, target: Record<string, string | null>): string[] {
  const conflicts: string[] = [];
  for (const raw of requirements.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || /^git\+|^-r\s|^-c\s|^--/.test(line)) continue;
    const match = line.match(/^([A-Za-z0-9_.-]+)\s*(==|~=|>=|<=|<|>)?\s*([A-Za-z0-9_.+!*-]+)?/);
    if (!match) continue;
    const key = match[1].toLowerCase().replace(/_/g, '-');
    const label = key === 'opencv-python-headless' || key === 'opencv-python' ? 'opencv' : key;
    const installed = target[label];
    if (!installed) continue;
    if (match[2] === '==' && match[3] && normalizeVersion(match[3]) !== normalizeVersion(installed)) conflicts.push(line);
    else if (match[2] === '<' && match[3] && compareVersions(installed, match[3]) >= 0) conflicts.push(line);
    else if (match[2] === '<=' && match[3] && compareVersions(installed, match[3]) > 0) conflicts.push(line);
    else if (match[2] === '~=' && match[3] && !installed.startsWith(match[3])) conflicts.push(line);
  }
  return conflicts;
}
function normalizeVersion(value: string): string { return value.toLowerCase().replace(/^v/, '').split('+')[0].trim(); }
function compareVersions(a: string, b: string): number {
  const parse = (value: string) => normalizeVersion(value).split(/[.\-]/).map(part => Number.parseInt(part, 10)).map(n => (Number.isFinite(n) ? n : 0));
  const left = parse(a), right = parse(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}
// 生成 pip 约束文件：锁死新环境里已有的 torch/torchvision/numpy 版本，避免某个节点的
// requirements 里写了 torch<2.14 / numpy<2 之类的范围时被 pip 降级换掉整个 cu130 环境。
async function prepareConstraints(root: string, constraintsPath: string): Promise<number> {
  await fs.mkdir(path.dirname(constraintsPath), { recursive: true });
  const lines: string[] = [];
  for (const pkg of CONSTRAINT_PKGS) {
    const version = await detectSitePackageVersion(root, pkg);
    if (version) lines.push(`${pkg}==${version}`);
  }
  await fs.writeFile(constraintsPath, lines.join('\n') + (lines.length ? '\n' : ''));
  return lines.length;
}

export function createMigrationExecutor(root: string, indexUrl?: string): MigrationExecutor {
  const resolved = path.resolve(root);
  const python = path.join(resolved, 'python_embeded', 'python.exe');
  const home = path.join(resolved, '_comfyup_backups', 'migration-executor-home');
  if (indexUrl) isHttpsUrl(indexUrl);
  async function run(args: string[], cwd: string, extra?: string[]): Promise<{ stdout: string }> {
    if (!contained(resolved, cwd)) throw new Error('执行目录超出迁移环境');
    const owner = await readBoundedJson(path.join(resolved, OWNER_FILE), 8192) as MigrationOwnership;
    if (owner.targetRoot !== resolved) throw new Error('执行目标所有权绑定无效');
    await assertMigrationOwnership({ ...owner, ownership: owner });
    await safePath(cwd);
    for (const file of [python, ...args.filter(a => path.isAbsolute(a)), ...(extra?.filter(a => path.isAbsolute(a)) ?? [])]) { await assertMigrationPath(resolved, file); await safePath(file); if (!(await fs.lstat(file)).isFile()) throw new Error('迁移执行目标缺失: ' + file); }
    await assertMigrationPath(resolved, home); await fs.mkdir(home, { recursive: true }); await safePath(home);
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']) if (process.env[key]) env[key] = process.env[key];
    const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const gitDir = await findGitDir();
    Object.assign(env, { PATH: gitDir ? `${gitDir};${system32}` : system32, HOME: home, USERPROFILE: home, TMP: home, TEMP: home,
      PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PIP_NO_INPUT: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_KEYRING_PROVIDER: 'disabled',
      PIP_CACHE_DIR: path.join(home, 'pip-cache'), XDG_CACHE_HOME: path.join(home, 'cache'), APPDATA: home, LOCALAPPDATA: home, PIP_CONFIG_FILE: 'NUL', ...(indexUrl ? { PIP_INDEX_URL: indexUrl } : {}) });
    return new Promise((ok, fail) => execFile(python, args, { cwd, env, shell: false, windowsHide: true, timeout: 45 * 60_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => error ? fail(new Error(String((error as any).stderr || error.message).slice(-8192))) : ok({ stdout: String(stdout) })));
  }
  return {
    async execute(command) {
      if (command.tool !== 'python' || !Array.isArray(command.args) || command.args.some(a => typeof a !== 'string' || /[\x00\r\n]/.test(a))) throw new Error('迁移执行命令不合法');
      if (command.indexUrl) isHttpsUrl(command.indexUrl);
      if (command.constraints && /[\x00\r\n]/.test(command.constraints)) throw new Error('约束文件路径不合法');
      if (command.args[0] === 'install-requirements' && command.args.length === 2) {
        const requirements = path.resolve(command.args[1]);
        if (!contained(resolved, requirements) || path.basename(requirements).toLowerCase() !== 'requirements.txt') throw new Error('仅允许安装迁移环境内的 requirements');
        let finalArgs = ['-I', '-B', '-m', 'pip', '--isolated', 'install', '--no-input', '--disable-pip-version-check', '-r', requirements];
        if (command.constraints) finalArgs.push('-c', path.resolve(command.constraints));
        for (const extraReq of command.extra ?? []) {
          const extraFile = path.resolve(extraReq);
          if (!contained(resolved, extraFile) || !/\.txt$/i.test(path.basename(extraFile))) throw new Error('仅允许安装迁移环境内的 requirements 清单');
          finalArgs.push('-r', extraFile);
        }
        if (command.indexUrl) finalArgs.push('-i', command.indexUrl);
        return run(finalArgs, path.dirname(requirements), command.extra?.length ? command.extra.map(a => path.resolve(a)) : undefined);
      }
      if (command.args[0] === 'install-script' && command.args.length === 2) {
        const script = path.resolve(command.args[1]);
        if (!contained(resolved, script) || path.basename(script).toLowerCase() !== 'install.py') throw new Error('仅允许执行迁移环境内的 install.py');
        return run(['-I', '-B', script], path.dirname(script));
      }
      if (command.args[0] === 'install-pinned') {
        // 仅升级 CUDA/torch：把目标环境的 torch/torchvision 换成指定版本（如 torch==2.14.1+cu130）。
        // 每个 pin 必须形如 package==version，禁止携带脚本/换行/额外命令。
        const pins = command.args.slice(1);
        if (!pins.length || pins.length > 8 || pins.some(p => !/^[A-Za-z0-9_.-]+==[A-Za-z0-9_.+]+$/.test(p) || /[\x00\r\n]/.test(p))) throw new Error('仅允许安装包==版本的固定安装');
        return run(['-I', '-B', '-m', 'pip', '--isolated', 'install', '--no-input', '--disable-pip-version-check', ...(command.indexUrl ? ['-i', command.indexUrl] : []), ...pins], resolved);
      }
      throw new Error('迁移执行器仅支持 requirements 安装与受控 install.py');
    },
  };
}
// 只读 JSON 探针：验证阶段读取新环境 /object_info；有大小与超时上限。
export function createJsonProbe(maxBytes = 48 * 1024 * 1024, timeoutMs = 30_000): (url: string) => Promise<any> {
  return (url) => new Promise((ok, fail) => {
    let parsed: URL;
    try { parsed = new URL(url); if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') throw new Error('仅允许本机 HTTP 探测'); } catch (e) { return fail(e instanceof Error ? e : new Error('仅允许本机 HTTP 探测')); }
    const request = get(parsed, res => {
      if (res.statusCode !== 200) { res.resume(); return fail(new Error(`探测返回 ${res.statusCode}`)); }
      const chunks: Buffer[] = []; let size = 0;
      res.on('data', (b: Buffer) => { size += b.length; if (size > maxBytes) { request.destroy(); fail(new Error('探测响应超出上限')); } else chunks.push(b); });
      res.on('end', () => { try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { fail(new Error('探测响应不是 JSON')); } });
      res.on('error', e => fail(new Error(String(e))));
    });
    request.setTimeout(timeoutMs, () => { request.destroy(); fail(new Error('探测超时')); });
    request.on('error', e => fail(new Error(String(e))));
  });
}
async function readRecord(file: string): Promise<MigrationRecord | null> {
  try {
    const value = await readBoundedJson(file, 64 * 1024 * 1024) as MigrationRecord;
    if (!validMigrationRecord(value)) throw new Error('迁移记录损坏：基础结构无效');
    return value;
  } catch (e: any) { if (e.code === 'ENOENT') return null; throw e; }
}
export interface MigrationDeps {
  root(): string;
  authorizePath(path: string): Promise<string>;
  assertStopped(): Promise<void>;
  confirm(title: string, detail: unknown): Promise<boolean>;
  onProgress?(progress: MigrationProgress): void;
  recordPath: string;
  sevenZip?: string;
  executor?(root: string, indexUrl?: string): MigrationExecutor | undefined;
  runtime?: MigrationRuntime;
  fetchJson?(url: string): Promise<any>;
  registerWorkspace?(input: { rootDir: string; name: string; tag: 'stable' | 'experimental' }): Promise<{ id: string }>;
  freeBytes?(directory: string): Promise<number>;
}
export function createMigrationService(d: MigrationDeps) {
  const previews = new Map<string, MigrationPlanPreview>();
  // 统一进度出口：生成计划与执行都走这里，UI 只有一条进度条（阶段基线上的百分比）。
  let stageBase = 0, stageSpan = 100, lastGlobal = 0;
  const emit = (stage: MigrationStage, percent: number, label: string, extra?: Partial<MigrationProgress>) => {
    const value = Math.max(0, Math.min(100, Math.round(stageBase + (stageSpan * Math.max(0, Math.min(100, percent))) / 100)));
    lastGlobal = value;
    d.onProgress?.({ stage, percent: value, label, copiedBytes: extra?.copiedBytes ?? 0, totalBytes: extra?.totalBytes ?? 0, detail: extra?.detail });
  };
  // 每个阶段占总进度的权重：校验/扫描/预检都比较慢（扫描 137 GB 要几分钟），给足权重。
  // deps 是执行完迁移后另起的独立操作，独占 0–100，不与 extract/copy 拼同一条基线。
  const STAGE_WEIGHTS: Record<MigrationStage, number> = { scan: 55, archive: 20, preflight: 25, extract: 55, copy: 45, deps: 100 };
  function beginStage(stage: MigrationStage, label: string, offset = 0, span = STAGE_WEIGHTS[stage]) {
    stageBase = offset; stageSpan = span;
    emit(stage, 0, label);
  }
  // 从「当前百分比」接着走：阶段内部再分段时用（如解压完 → 复制用户数据），
  // 这样既不会让进度倒退，也不会因为两个阶段各自映射 0–100 而反复冲到 100 再回落。
  function continueStage(stage: MigrationStage, label: string) {
    stageBase = lastGlobal; stageSpan = Math.max(0, 100 - lastGlobal);
    emit(stage, 0, label);
  }
  async function save(record: MigrationRecord): Promise<void> {
    await fs.mkdir(path.dirname(d.recordPath), { recursive: true });
    await writeManagedJson(d.recordPath, record);
  }
  async function requireRecord(workspaceId?: string): Promise<MigrationRecord> {
    const record = await readRecord(d.recordPath);
    if (!record) throw new Error('尚无迁移记录，请先生成迁移计划');
    if (workspaceId !== undefined && record.workspaceId !== workspaceId) throw new Error('迁移记录与该环境不匹配');
    if (record.stage !== 'planned') await assertMigrationOwnership(record);
    return record;
  }
  async function packageInfo(file: string, options?: { paths?: boolean }): Promise<{ kind: 'archive' | 'directory'; path: string; entries?: number; smuggledDataDirs?: string[]; paths?: string[]; wrapper?: string | null }> {
    const authorized = path.resolve(await d.authorizePath(path.resolve(file)));
    const stat = await fs.lstat(authorized);
    if (stat.isDirectory()) {
      await validateWorkspace(authorized);
      for (const top of await fs.readdir(authorized)) if (reservedMigrationTop(top)) throw new Error('安装包包含迁移保留路径: ' + top);
      return { kind: 'directory', path: authorized };
    }
    if (!d.sevenZip) throw new Error('未找到 7-Zip 解压器，无法校验 .7z。请安装 7-Zip（7-zip.org）后重试；或改点「选目录」选择已解压的便携包目录。');
    const archive = await validatePortableArchive(d.sevenZip, authorized, progress => {
      // 完整性测试约占 70%，清单解析占 30%（实测 2 GB 包：t ≈ 16 s、l ≈ 0.2 s，但清单解析在慢盘上也会久）
      const share = progress.phase === 'test' ? progress.percent * 0.7 : 70 + progress.percent * 0.3;
      emit('archive', share, progress.phase === 'test' ? '正在校验安装包完整性（读取全部压缩块）' : '正在读取安装包清单', { detail: `${progress.percent}%` });
    });
    return { kind: 'archive', path: authorized, entries: archive.entries, smuggledDataDirs: archive.smuggledDataDirs, paths: options?.paths ? archive.paths : undefined, wrapper: archive.wrapper };
  }
  async function measure(sourceRoot: string, relative: string, kind: string, onTick?: (entries: number) => void): Promise<MigrationItem> {
    const source = path.join(sourceRoot, relative);
    await safePath(source);
    const { bytes, entries } = await measureTree(source, 400_000, onTick);
    return { kind, label: relative, source, strategy: 'skip', bytes, entries };
  }
  async function plan(packageFile: string, targetInput: string, options: { models: 'reference' | 'copy' | 'skip'; extraDirs?: string[] }): Promise<MigrationPlanPreview> {
    // 进度预算：安装包校验/清单 20%，源环境扫描 55%，预检 15%，收尾 10%。
    const sourceRoot = path.resolve(await d.authorizePath(path.resolve(d.root())));
    beginStage('archive', '正在校验安装包', 0, 20);
    const info = await packageInfo(packageFile, { paths: true });
    if (info.kind === 'directory' && info.path.toLowerCase() === sourceRoot.toLowerCase()) throw new Error('安装包路径就是当前环境');
    const parent = path.dirname(path.resolve(targetInput));
    await d.authorizePath(parent);
    const targetRoot = path.join(await safePath(parent), safeBasename(path.basename(path.resolve(targetInput))));
    for (const [from, to, label] of [[sourceRoot, targetRoot, '新环境不能位于原环境内'], [targetRoot, sourceRoot, '新环境不能包含原环境']] as const) {
      const rel = path.relative(path.resolve(from), path.resolve(to));
      if (!rel || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))) throw new Error(label);
    }
    try {
      await fs.lstat(targetRoot);
      const prior = await readRecord(d.recordPath);
      if (prior?.preparedArchive && pathKey(prior.targetRoot) === pathKey(targetRoot)) {
        await assertMigrationOwnership(prior);
        throw new Error('该目标已由归档预检预留；请使用现有迁移计划继续，或点击恢复预览检查日志；若需更改包或策略，请选择新的空目标目录。预留现场不会自动删除。');
      }
      throw new Error('目标路径已存在，禁止覆盖');
    } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    if (contained(info.path, targetRoot) || contained(targetRoot, info.path) || contained(sourceRoot, info.path) || contained(info.path, sourceRoot)) throw new Error('安装包、源环境与目标不可重叠');
    if (!['reference', 'copy', 'skip'].includes(options.models)) throw new Error('模型策略无效');
    // 源环境扫描：按「已扫过的目录数」推百分比。四个待复制子树 + 可选的模型/额外目录，
    // 每个子树等权；单棵 137 GB 的树内部按条目数递增推送 detail，让用户看到确实在动。
    const units = 4 + (options.models === 'copy' ? 1 : 0) + new Set(options.extraDirs ?? []).size;
    let doneUnits = 0;
    const scanLabel = (label: string) => `正在统计 ${label} 的大小`;
    const scanTick = (label: string, entries: number) => emit('scan', (doneUnits / units) * 100 + Math.min(1, entries / 400_000) * (100 / units), scanLabel(label), { detail: `已扫描 ${entries.toLocaleString('en-US')} 个条目` });
    const finishUnit = (label: string) => { doneUnits++; emit('scan', (doneUnits / units) * 100, scanLabel(label), { detail: `${doneUnits}/${units}` }); };
    beginStage('scan', '正在扫描源环境', 20, 55);
    const items: MigrationItem[] = [];
    const sourceModels = path.join(sourceRoot, 'ComfyUI', 'models');
    const categories = await boundedModelCategories(sourceModels);
    items.push({ kind: 'models', label: 'ComfyUI/models', source: sourceModels, strategy: options.models, bytes: 0, entries: categories.length });
    if (options.models === 'copy') { items[0].bytes = (await measureTree(sourceModels, 400_000, n => scanTick('ComfyUI/models', n))).bytes; finishUnit('ComfyUI/models'); }
    for (const [relative, kind] of [['ComfyUI/input', 'input'], ['ComfyUI/output', 'output'], ['ComfyUI/user', 'user'], ['ComfyUI/custom_nodes', 'custom_nodes']] as const) {
      const item = await measure(sourceRoot, relative, kind, n => scanTick(relative, n));
      item.strategy = 'copy';
      items.push(item);
      finishUnit(relative);
    }
    if (await fileExists(path.join(sourceRoot, 'ComfyUI', 'extra_model_paths.yaml'))) {
      const source = path.join(sourceRoot, 'ComfyUI', 'extra_model_paths.yaml');
      items.push({ kind: 'extraYaml', label: 'ComfyUI/extra_model_paths.yaml', source, strategy: 'copy', bytes: (await fs.lstat(source)).size, entries: 1 });
    }
    const extraCandidates: string[] = [];
    for (const name of (await fs.readdir(sourceRoot)).sort()) {
      if ((await fs.lstat(path.join(sourceRoot, name))).isDirectory() && !PORTABLE_TOP_DIRS.includes(name.toLowerCase() as any) && name !== '.git') extraCandidates.push(name);
    }
    for (const name of new Set(options.extraDirs ?? [])) {
      if (!extraCandidates.includes(name)) throw new Error(`额外目录不在原环境根目录清单内: ${name}`);
      const item = await measure(sourceRoot, name, 'extraDir', n => scanTick(name, n));
      item.strategy = 'copy';
      items.push(item);
      finishUnit(name);
    }
    const copiedBytes = items.filter(i => i.strategy === 'copy').reduce((sum, i) => sum + i.bytes, 0);
    const archiveBytes = info.kind === 'archive' ? (await fs.lstat(info.path)).size : 0;
    const requiredBytes = Math.ceil((info.kind === 'archive' ? archiveBytes * 5 : (await measureTree(info.path,400_000)).bytes * 1.05) + copiedBytes * 1.05 + 512 * 1024 * 1024);
    const parentForSpace = path.dirname(targetRoot);
    const freeBytes = d.freeBytes ? await d.freeBytes(parentForSpace) : Number((await fs.statfs(parentForSpace)).bavail) * Number((await fs.statfs(parentForSpace)).bsize);
    if (!Number.isFinite(freeBytes) || freeBytes < requiredBytes) throw new Error(`磁盘空间不足：需要约 ${Math.ceil(requiredBytes / 1024 / 1024)} MiB，可用 ${Math.ceil((Number.isFinite(freeBytes) ? freeBytes : 0) / 1024 / 1024)} MiB`);
    beginStage('preflight', '正在绑定安装包 SHA-256', 75, 10);
    const packageIdentity = await migrationPackageIdentity(info.path, file => emit('preflight', 0, '正在计算安装包 SHA-256', { detail: file }));
    let ownership: MigrationOwnership | undefined;
    let packageRoot = info.path;
    if (info.kind === 'archive') {
      for (const entry of info.paths ?? []) { const top = entry.split('/')[info.wrapper ? 1 : 0]; if (top && reservedMigrationTop(top)) throw new Error('安装包包含迁移保留路径'); }
      await fs.mkdir(targetRoot); const stat = await fs.lstat(targetRoot);
      ownership = { id: randomUUID(), targetRoot, sourceRoot, token: randomUUID(), dev: stat.dev, ino: stat.ino };
      await fs.writeFile(path.join(targetRoot, OWNER_FILE), JSON.stringify(ownership), {flag:'wx'});
      packageRoot = path.join(targetRoot, '.comfyup-staging');
      emit('preflight', 0, '正在目标内解压预检安装包');
      await extractPortableArchive(d.sevenZip!, info.path, packageRoot, info.wrapper ?? null, percent => emit('preflight', percent, '正在目标内解压预检安装包'), () => assertMigrationOwnership({ownership, targetRoot, sourceRoot, token:ownership!.token}));
    }
    const conflicts = await previewMigrationConflicts(packageRoot, items, file => emit('preflight', 0, '正在比较重合文件 SHA-256', { detail: file }));
    const token = ownership?.token ?? createHash('sha256').update(JSON.stringify({ sourceRoot, targetRoot, packagePath: info.path, items, options, packageIdentity, conflicts })).digest('hex');
    beginStage('preflight', '正在做迁移前预检', 75, 25);
    const preflight = await buildPreflight(sourceRoot, info.path, info.kind, info.paths, info.wrapper ?? null);
    emit('preflight', 100, '迁移计划已生成');
    return { schema: 1, token, sourceRoot, targetRoot, packagePath: info.path, packageKind: info.kind, items, extraCandidates, referencedCategories: options.models === 'reference' ? categories : [], copiedBytes, requiredBytes, freeBytes, createdAt: new Date().toISOString(), preflight, conflicts, packageIdentity, ownership, preparedArchive: info.kind === 'archive', phase: info.kind === 'archive' ? 'prepared' : 'planned' };
  }
  // 迁移前预检（纯只读）：版本跨度表 / comfyui.db Alembic 破坏性步骤预警 / 节点依赖清单。
  // 任何单项读失败都不阻断执行，仅降级为 notes 提示；不触碰任何文件。
  // archivePaths：validatePortableArchive 已解析出的包内文件清单，用来一次性取出全部 dist-info 版本，
  // 避免为 numpy/opencv/Pillow 各跑一次 7z。wrapper：官方包顶层包装目录，由 validatePortableArchive
  // 明确给出——不要从 paths[0] 反推，7z 的清单顺序不是契约。
  async function buildPreflight(sourceRoot: string, packagePath: string, kind: 'archive' | 'directory', archivePaths?: string[], wrapper: string | null = null): Promise<MigrationPreflight> {
    const notes: string[] = [];
    const versionSpan: MigrationVersionCell[] = [];
    const pySrcRe = /python3(\d)(\d)\.dll/i;
    const readVersionFrom = async (root: string, pathPart: string): Promise<string | null> => {
      try { const text = await fs.readFile(path.join(root, pathPart), 'utf8'); const m = text.match(/__version__\s*=\s*["']([^"']+)["']/); return m ? m[1] : null; } catch { return null; }
    };
    // 源环境版本
    const srcComfy = await readVersionFrom(sourceRoot, 'ComfyUI/comfyui_version.py');
    const srcSite = path.join(sourceRoot, 'python_embeded', 'Lib', 'site-packages');
    const srcPyDir = await fs.readdir(path.join(sourceRoot, 'python_embeded')).catch(() => [] as string[]);
    let srcPy = '?', srcPyName = srcPyDir.find(n => pySrcRe.test(n));
    if (srcPyName) { const m = srcPyName.match(pySrcRe)!; srcPy = `3.${m[1]}${m[2]}`; }
    const VERSION_PKGS = [['torch', 'torch'], ['numpy', 'numpy'], ['opencv-python', 'opencv'], ['Pillow', 'Pillow'], ['transformers', 'transformers']] as const;
    const srcVersions: Record<string, string | null> = {};
    for (const [pkg, label] of VERSION_PKGS) srcVersions[label] = await detectSitePackageVersionFromDir(srcSite, pkg);
    // archivePaths 带 wrapper 前缀（ComfyUI_windows_portable/…）。用 validatePortableArchive 明确返回的
    // wrapper 剥前缀；wrapper 为空时清单本身就是相对路径，原样使用。
    const inner = (() => {
      const list = archivePaths ?? [];
      if (!list.length || !wrapper) return list;
      const prefix = wrapper + '/';
      return list.every(entry => entry.toLowerCase().startsWith(prefix.toLowerCase())) ? list.map(entry => entry.slice(prefix.length)) : list;
    })();
    // 目标包版本：dist-info 目录名即版本（torch-2.14.1+cu130.dist-info 等），只解析清单文本，零额外进程。
    const targetVersions: Record<string, string | null> = {};
    let targetComfy: string | null = null;
    let targetPy: string | null = null;
    try {
      if (kind === 'directory') {
        targetComfy = await readVersionFrom(packagePath, 'ComfyUI/comfyui_version.py');
        const targetSite = path.join(packagePath, 'python_embeded', 'Lib', 'site-packages');
        for (const [pkg, label] of VERSION_PKGS) targetVersions[label] = await detectSitePackageVersionFromDir(targetSite, pkg);
        targetPy = (await fs.readdir(path.join(packagePath, 'python_embeded')).catch(() => [] as string[])).find(n => pySrcRe.test(n))?.match(pySrcRe)!.slice(1).join('.').replace(/^/, '3.') ?? null;
      } else if (kind === 'archive' && d.sevenZip) {
        const distInfos: string[] = [];
        for (const entry of inner) {
          if (!/^python_embeded\/Lib\/site-packages\/[^/]+\.dist-info$/i.test(entry)) continue;
          distInfos.push((entry.split('/').pop() ?? ''));
          const dll = entry.match(/python_embeded\/(python3\d\dm?\.dll)/i);
          if (!targetPy && dll) targetPy = dll[1].match(pySrcRe)!.slice(1).join('.').replace(/^/, '3.');
        }
        for (const entry of inner) {
          if (targetPy) break;
          const dll = entry.match(/^python_embeded\/(python3\d\d)\.dll$/i);
          if (dll) targetPy = `3.${dll[1].slice(-2)}`;
        }
        for (const [pkg, label] of VERSION_PKGS) targetVersions[label] = detectName(distInfos, pkg);
        // ComfyUI 版本只存在于 py 文件内容里，必须解一段；只解这一个文件（实测 ~0.4 s）。
        const candidates = (archivePaths ?? []).filter(entry => /(^|\/)ComfyUI\/comfyui_version\.py$/i.test(entry));
        if (candidates.length) {
          const text = await sevenZipCommand(d.sevenZip, ['e', packagePath, '-so', candidates[0]], 60_000).catch(() => '');
          targetComfy = text.match(/__version__\s*=\s*["']([^"']+)["']/)?.[1] ?? null;
        }
      }
    } catch { notes.push('无法读取目标安装包版本信息（不影响迁移）。'); }
    // 目标侧缺失分两种：目标包确实不含（标 `—` 并加注）/ 包装目录读不到（标 `?`）。
    const cell = (name: string, from: string | null, to: string | null, missing = false, note?: string): MigrationVersionCell =>
      ({ name, from: from ?? '?', to: to ?? (missing ? '—' : '?'), ...(note ? { note } : {}) });
    versionSpan.push(cell('ComfyUI', srcComfy, targetComfy));
    versionSpan.push(cell('Python', srcPy !== '?' ? srcPy : null, targetPy));
    for (const [, label] of VERSION_PKGS) {
      const to = targetVersions[label];
      versionSpan.push(cell(label, srcVersions[label], to, kind === 'archive', to === null && kind === 'archive' ? `目标包不含 ${label}（若有节点需要，会在装依赖时单独装上）` : undefined));
    }
    // DB 迁移预警：只统计「当前库版本之后」才会执行、且 upgrade() 里真正会丢数据的操作；
    // 再用源库实际存在的表/行数换算「将丢失多少行」，而不是笼统说「破坏性」。
    let dbMigrations: MigrationPreflight['dbMigrations'] = { current: null, target: null, steps: [], willDropTags: 0, willDropAssets: 0, autoBacksUp: false, losses: [], tableCounts: {}, walView: 'unknown', unknownRisk: true };
    try {
      const dbPath = path.join(sourceRoot, 'ComfyUI', 'user', 'comfyui.db');
      const hasWal = await fileExists(dbPath + '-wal');
      const db = hasWal ? null : await openSqliteReadOnly(dbPath);
      if (hasWal) notes.push('源数据库存在 WAL；完整视图和损失行数未知。源库不会 checkpoint；执行后仅在目标保存恢复点。');
      const dbCurrent = db?.singleText('alembic_version', 'version_num') ?? null;
      const knownTables = db?.tables ?? [];
      const tableCounts: Record<string, number> = {};
      for (const table of knownTables) { const count = db?.countRows(table) ?? null; if (count !== null) tableCounts[table] = count; }
      const versionsDir = kind === 'archive' ? null : path.join(packagePath, 'ComfyUI', 'alembic_db', 'versions');
      const chain = await readAlembicChain(d.sevenZip, packagePath, kind, versionsDir, archivePaths);
      const ordered = orderAlembicChain(chain, dbCurrent);
      // 库已经走过的 revision 不会再跑，从它的下一个开始算（找不到时按全链算，宁可多提醒）。
      const currentIndex = dbCurrent ? ordered.findIndex(step => step.rev === dbCurrent) : -1;
      const pending = currentIndex >= 0 ? ordered.slice(currentIndex + 1) : ordered;
      const losses: NonNullable<MigrationPreflight['dbMigrations']['losses']> = [];
      const alive = new Set(knownTables);
      for (const step of pending) {
        for (const table of step.dropTables) {
          if (db && !alive.has(table)) continue;
          // 「删表重建」不算丢数据：同一迁移里 DELETE/INSERT 进 *_new 再 rename 回来，数据仍在。
          // Static rebuild recognition cannot establish lossless preservation.
          const rows = tableCounts[table];
          losses.push({ revision: step.rev, table, rows: rows ?? null, kind: 'drop-table' });
          alive.delete(table);
        }
        for (const table of step.deleteFrom) {
          if (db && !alive.has(table)) continue;
          // DELETE ... WHERE 只删部分行，不算「清空」，交给 note 说明即可。
          losses.push({ revision: step.rev, table, rows: step.conditionalDeletes.includes(table) ? null : tableCounts[table] ?? null, kind: 'delete-rows' });
        }
        for (const table of step.createTables) alive.add(table);
      }
      const realLoss = pending.filter(step => losses.some(loss => loss.revision === step.rev));
      const sumRows = (candidates: typeof losses) => candidates.reduce((sum, loss) => sum + (loss.rows ?? 0), 0);
      dbMigrations = {
        current: dbCurrent, target: ordered.length ? ordered[ordered.length - 1].rev : null,
        steps: realLoss.map(step => ({
          revision: step.rev, downRevision: step.down,
          note: step.note || describeLosses(losses.filter(loss => loss.revision === step.rev)),
          affectedTags: sumRows(losses.filter(loss => loss.revision === step.rev && loss.table === 'tags')),
          affectedAssets: sumRows(losses.filter(loss => loss.revision === step.rev && /^assets?$|asset_reference/.test(loss.table))),
        })),
        willDropTags: sumRows(losses.filter(loss => loss.table === 'tags')),
        willDropAssets: sumRows(losses.filter(loss => /^assets?$|asset_reference/.test(loss.table))),
        autoBacksUp: false, losses, tableCounts, walView: hasWal ? 'unknown' : 'main-file-only', unknownRisk: hasWal || !db || losses.some(loss => loss.rows === null),
      };
      if (!db && knownTables.length === 0) notes.push('未找到可读的 ComfyUI/user/comfyui.db，无法统计标签/资产数量；迁移后首次启动才会新建。');
    } catch (e) { notes.push(`无法读取迁移数据库状态（${e instanceof Error ? e.message : String(e)}）。`); }
    // 源环境节点依赖清单：跳过 __pycache__ 与 .disabled 这类非节点目录，避免出现在「待复制节点」里。
    const nodes: NodePreflight[] = [];
    try {
      const nodesDir = path.join(sourceRoot, 'ComfyUI', 'custom_nodes');
      for (const name of (await fs.readdir(nodesDir)).sort()) {
        if (name.startsWith('.') || name === '__pycache__') continue;
        const dir = path.join(nodesDir, name);
        const st = await fs.lstat(dir).catch(() => null); if (!st || !st.isDirectory()) continue;
        const reqPath = path.join(dir, 'requirements.txt');
        let requirementsRaw: string | undefined, gitDeps: string[] = [], usesRembg = false, pinConflicts: string[] = [];
        if (await fileExists(reqPath)) {
          requirementsRaw = await fs.readFile(reqPath, 'utf8');
          gitDeps = requirementsRaw.split(/\r?\n/).map(l => l.trim()).filter(l => /^git\+/i.test(l));
          usesRembg = /\brembg\b/i.test(requirementsRaw);
          pinConflicts = findPinConflicts(requirementsRaw, targetVersions);
        }
        let pythonRequires: string | null = null;
        const pyproject = path.join(dir, 'pyproject.toml');
        if (await fileExists(pyproject)) { const t = await fs.readFile(pyproject, 'utf8').catch(() => ''); pythonRequires = t.match(/requires-python\s*=\s*["']([^"']+)["']/)?.[1] ?? null; }
        nodes.push({ name, hasRequirements: !!requirementsRaw, requirementsRaw, hasInstallScript: await fileExists(path.join(dir, 'install.py')), pythonRequires, gitDeps, usesRembg, pinConflicts });
      }
    } catch { /* 节点清单读不到则留空 */ }
    return { versionSpan, dbMigrations, nodes, gitAvailable: (await findGitDir()) !== null, notes };
  }
  // 从目标 7z 包（或目录）解析 alembic revision 链，并按 upgrade() 里真实的 op 调用
  // 抽出「会动数据」的操作（drop_table / DELETE FROM / drop_column）。
  // 只看 upgrade() 函数体：downgrade()、注释、docstring 里提到 drop 都不算。
  async function readAlembicChain(sevenZip: string | undefined, packagePath: string, kind: 'archive' | 'directory', versionsDir?: string | null, archivePaths?: string[]): Promise<AlembicStep[]> {
    const files: AlembicStep[] = [];
    if (kind === 'directory' && versionsDir) {
      for (const f of await fs.readdir(versionsDir).catch(() => [] as string[])) {
        if (!/\.py$/.test(f)) continue;
        const text = await fs.readFile(path.join(versionsDir, f), 'utf8').catch(() => '');
        pushAlembicFile(files, f, text);
      }
      return files;
    }
    if (kind !== 'archive' || !sevenZip) return files;
    const names = (archivePaths ?? [])
      .filter(entry => /(^|\/)alembic_db\/versions\/[^/]+\.py$/i.test(entry))
      .slice(0, 200);
    if (!names.length) return files;
    // 一次 7z e 抽出全部 revision 文件（-so 顺序拼接），再按「以 docstring 开头」切分。
    // 逐文件调用要 9 个进程 ≈ 9×0.3 s，合起来一个进程 ≈ 0.28 s。
    const joined = await sevenZipCommand(sevenZip, ['e', packagePath, '-so', ...names], 120_000).catch(() => '');
    if (joined) {
      for (const chunk of splitPythonFiles(joined)) pushAlembicFile(files, 'revision.py', chunk);
      if (files.length) return files;
    }
    // 兜底：逐个抽（某些 7z 版本对多参数 -so 支持不一致）
    for (const name of names) {
      const text = await sevenZipCommand(sevenZip, ['e', packagePath, '-so', name], 60_000).catch(() => '');
      if (!text) continue;
      pushAlembicFile(files, name.split('/').pop()!, text);
    }
    return files;
  }
  function pushAlembicFile(out: AlembicStep[], filename: string, text: string) {
    const rev = text.match(/^revision\s*=\s*["']([^"']+)["']/m)?.[1];
    if (!rev) return;
    const down = text.match(/^down_revision\s*=\s*["']([^"']+)["']/m)?.[1] ?? null;
    const upgrade = extractFunctionBody(text, 'upgrade');
    const dropTables = [...upgrade.matchAll(/\bdrop_table\(\s*["']([^"']+)["']/g)].map(m => m[1].toLowerCase());
    // DELETE 分两种：整表清空（`DELETE FROM t` / `DELETE FROM t"`）和带条件的部分删除（`... WHERE ...`）。
    const deleteFrom: string[] = [];
    const conditionalDeletes: string[] = [];
    for (const match of upgrade.matchAll(/DELETE\s+FROM\s+([A-Za-z_][\w]*)/gi)) {
      const table = match[1].toLowerCase();
      // 取这条语句的剩余部分判断是否带 WHERE（语句以引号或换行结束）
      const rest = upgrade.slice(match.index! + match[0].length, match.index! + match[0].length + 400);
      const statement = rest.split(/["']\s*[,)]|;\s*\n/)[0] ?? '';
      if (/\bWHERE\b/i.test(statement)) conditionalDeletes.push(table);
      else deleteFrom.push(table);
    }
    const dropSomeTable = /DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["']?([A-Za-z_][\w]*)/i.test(upgrade);
    if (dropSomeTable) {
      const m = upgrade.match(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["']?([A-Za-z_][\w]*)/i);
      if (m && !dropTables.includes(m[1].toLowerCase())) dropTables.push(m[1].toLowerCase());
    }
    // 「删表重建」识别：同一迁移里 CREATE TABLE x_new + INSERT ... SELECT ... FROM x + DROP TABLE x + RENAME TO x
    // （0005 就是把 tags 重建为无 lowercase 约束的新表，数据会 INSERT 过去，不能报成「清空 24 个标签」）
    const rebuildTables: string[] = [];
    for (const rename of upgrade.matchAll(/ALTER\s+TABLE\s+([A-Za-z_][\w]*)\s+RENAME\s+TO\s+([A-Za-z_][\w]*)/gi)) {
      const source = rename[1].toLowerCase();
      const destination = rename[2].toLowerCase();
      const sourceSuffix = source.replace(/_new$/, '');
      if (sourceSuffix !== source && /\bINSERT\s+INTO\s+["']?[A-Za-z_][\w]*_new/i.test(upgrade) && /\bSELECT\b/i.test(upgrade)) rebuildTables.push(destination, sourceSuffix);
    }
    const dropColumns = [...upgrade.matchAll(/drop_column\(\s*["']([^"']+)["']/g)].map(m => m[1].toLowerCase());
    const createTables = [...upgrade.matchAll(/create_table\(\s*["']([^"']+)["']/g)].map(m => m[1].toLowerCase());
    const note = text.match(/This migration[^\n]*/i)?.[0]?.trim() ?? '';
    const destructive = dropTables.some(table => !rebuildTables.includes(table)) || deleteFrom.length > 0;
    out.push({ rev, down, destructive, note, dropTables, deleteFrom, dropColumns, createTables, rebuildTables: [...new Set(rebuildTables)], conditionalDeletes: [...new Set(conditionalDeletes)], file: filename });
  }
  async function commitPlan(token: string): Promise<MigrationRecord> {
    const preview = previews.get(token);
    if (!preview) throw new Error('迁移计划预览已过期，请重新生成');
    previews.delete(token);
    const record: MigrationRecord = { ...preview, stage: 'planned', name: '', tag: 'experimental', installScripts: [], journal: {files:{}, packageReady: false, groups:[]} };
    if (record.preparedArchive) {
      emit('preflight', 0, '正在记录解压文件 SHA-256');
      const staging = path.join(record.targetRoot, '.comfyup-staging');
      for (const file of await migrationFiles(staging)) record.journal!.files[file] = {sha256: await hashMigrationFile(path.join(staging,file)), source: ''};
      record.journal!.packageReady = true;
    }
    await save(record);
    return record;
  }
  async function execute(token: string, name: string, tag: 'stable' | 'experimental', resuming = false): Promise<MigrationRecord> {
    try { return await executeInner(token,name,tag,resuming); }
    catch(error) {
      const record=await readRecord(d.recordPath);
      // Only annotate the exact owned attempt, never adopt a foreign or tampered target.
      if(record?.token===token && record.ownership) {
        try { await assertMigrationOwnership(record); record.phase='failed'; record.error=error instanceof Error?error.message:String(error); await save(record); } catch { /* ownership failure leaves original evidence intact */ }
      }
      throw error;
    }
  }
  async function executeInner(token: string, name: string, tag: 'stable' | 'experimental', resuming = false): Promise<MigrationRecord> {
    const record = await requireRecord();
    if (record.stage !== 'planned' || record.token !== token) throw new Error('迁移计划已过期或不匹配，请重新生成');
    if (!validMigrationPlan(record)) throw new Error(MIGRATION_REGENERATE);
    if (typeof name !== 'string' || !name.trim() || name.length > 80) throw new Error('环境名称无效');
    if (!['stable', 'experimental'].includes(tag)) throw new Error('环境标签无效');
    await d.assertStopped();
    // Conflict decisions are refreshed after package evidence checks, never from a stale preview.
    const canonicalSource = await safePath(record.sourceRoot);
    if (pathKey(await safePath(path.resolve(d.root()))) !== pathKey(canonicalSource) || pathKey(path.resolve(record.sourceRoot)) !== pathKey(canonicalSource)) throw new Error('源环境身份已变化，请重新生成迁移计划');
    beginStage('preflight', '正在复核安装包身份', 0, 5);
    if (!record.packageIdentity || JSON.stringify(await migrationPackageIdentity(record.packagePath)) !== JSON.stringify(record.packageIdentity)) throw new Error('安装包身份变化，请重新生成计划');
    await safePath(record.packagePath);
    // Validate every persisted item before reserving a target or writing any record.
    const labels = new Set<string>();
    const fixed: Record<string, string> = { models: 'ComfyUI/models', input: 'ComfyUI/input', output: 'ComfyUI/output', user: 'ComfyUI/user', custom_nodes: 'ComfyUI/custom_nodes', extraYaml: 'ComfyUI/extra_model_paths.yaml' };
    for (const item of record.items) {
      const parts = item.label.split(/[\\/]/);
      checkArchivePathParts(parts);
      if (path.isAbsolute(item.label) || parts.some(p => p === '.' || p === '..') || labels.has(pathKey(parts.join('/')))) throw new Error('迁移条目路径无效或重复');
      labels.add(pathKey(parts.join('/')));
      const expected = path.join(canonicalSource, ...parts);
      if (!contained(canonicalSource, expected) || pathKey(path.resolve(item.source)) !== pathKey(expected) || pathKey(await safePath(item.source)) !== pathKey(expected)) throw new Error('迁移源条目绑定无效');
      if (item.kind === 'extraDir') {
        if (parts.length !== 1 || !record.extraCandidates.includes(parts[0]) || PORTABLE_TOP_DIRS.includes(parts[0].toLowerCase() as any) || reservedMigrationTop(parts[0])) throw new Error('额外迁移目录无效');
      } else if (!fixed[item.kind] || pathKey(parts.join('/')) !== pathKey(fixed[item.kind])) throw new Error('迁移条目类型与路径不匹配');
      if (item.kind !== 'models' && item.strategy !== 'copy') throw new Error('迁移条目策略无效');
      const stat = await fs.lstat(item.source);
      if (item.kind === 'extraYaml' ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) throw new Error('迁移源条目类型无效');
    }
    for (const kind of ['models', 'input', 'output', 'user', 'custom_nodes']) if (!record.items.some(item => item.kind === kind)) throw new Error('迁移计划缺少必要条目: ' + kind);
    for (const category of record.referencedCategories) safeBasename(category);
    if (record.referencedCategories.length && record.items.find(item => item.kind === 'models')?.strategy !== 'reference') throw new Error('模型引用与迁移策略不匹配');
    if (record.packageKind === 'directory') {
      for (const top of await fs.readdir(record.packagePath)) if (reservedMigrationTop(top)) throw new Error('安装包包含迁移保留路径: ' + top);
    }
    if (contained(record.sourceRoot, record.targetRoot) || contained(record.targetRoot, record.sourceRoot) || contained(record.packagePath, record.targetRoot) || contained(record.targetRoot, record.packagePath)) throw new Error('迁移路径重叠');
    const finalRoot = record.targetRoot;
    const partialRoot = path.join(finalRoot, '.comfyup-staging');
    // Reserve the final directory exclusively; all staging/recovery stays inside it.
    // Failures preserve owned artifacts for inspection, never silently resume or delete.
    let finalExists = false;
    try { await fs.lstat(finalRoot); finalExists = true; } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    if (finalExists && !record.preparedArchive && !resuming) throw new Error('目标路径已出现，禁止覆盖');
    if (record.preparedArchive || resuming) await assertMigrationOwnership(record);
    if (record.preparedArchive && !resuming) {
      const files=await migrationFiles(partialRoot);
      if(files.length!==Object.keys(record.journal?.files ?? {}).length) throw new Error('归档预检 staging 清单变化');
      for(const file of files) if(await hashMigrationFile(path.join(partialRoot,file))!==record.journal?.files[file]?.sha256) throw new Error('归档预检 staging 内容变化');
    }
    if (!resuming) {
      record.conflicts = await previewMigrationConflicts(record.preparedArchive ? partialRoot : record.packagePath, record.items);
      record.conflictsStatus = 'ready';
      if (!await d.confirm('确认迁移冲突策略', {conflicts:record.conflicts, nodes:'同名整节点保留包副本，完整复制源节点', database:'数据库文件组使用源恢复点'})) throw new Error('操作已取消');
    }
    // Never adopt an existing sibling directory, even when a prior run failed.
    await safePath(path.dirname(finalRoot));
    if (!record.preparedArchive && !resuming) {
    await fs.mkdir(finalRoot);
    const identity = await fs.lstat(finalRoot);
    record.ownership = { id: randomUUID(), targetRoot: finalRoot, sourceRoot: record.sourceRoot, token: record.token, dev: identity.dev, ino: identity.ino };
    await fs.writeFile(path.join(finalRoot, OWNER_FILE), JSON.stringify(record.ownership), { flag: 'wx' });
    }
    await save(record);
    await assertMigrationOwnership(record);
    if (!record.preparedArchive && !resuming) await fs.mkdir(partialRoot);
    try {
      beginStage('preflight', '正在初始化数据库备份与 SHA-256', 5, 5);
      record.phase = 'backup'; await save(record);
      if (!record.recoveryPoint) record.recoveryPoint = await captureMigrationRecoveryPoint(record.sourceRoot, finalRoot, () => assertMigrationOwnership(record));
      await save(record);
      const archiveBytes = record.packageKind === 'archive' ? (await fs.lstat(record.packagePath)).size : 0;
      const copyBytes = record.items.filter(i => i.strategy === 'copy').reduce((s, i) => s + Math.max(i.bytes, 0), 0);
      const totalBytes = copyBytes + archiveBytes;
      // 用户数据复制单独计数：copy 阶段从便携包解压结束的位置接着走（continueStage），
      // 若这里继续用「含包本体」的 doneBytes 换算百分比，一进阶段就会显示出远超实际的位置。
      let doneBytes = 0, copyDone = 0;
      const reportCopy = (label: string, addBytes: number) => {
        copyDone += addBytes;
        doneBytes += addBytes;
        const share = copyBytes > 0 ? Math.min(100, (copyDone / copyBytes) * 100) : 0;
        emit('copy', share, label, { copiedBytes: doneBytes + archiveBytes, totalBytes });
      };
      // 1) 便携包本体：解压或整体复制到 .partial
      if (!record.journal?.packageReady) {
        if (record.packageKind === 'archive') throw new Error('归档预检证据缺失');
        beginStage('copy', '正在复制便携包目录', 10, 45);
        await copyTreeProgress(record.packagePath, partialRoot, () => {});
        await validateWorkspace(partialRoot);
        record.journal = (await requireRecord()).journal!; record.journal.packageReady = true; await save(record);
      }
      // 从解压结束的位置接着走（不回头、也不提前冲满），copy 阶段内部仍是 0–100%。
      continueStage('copy', '正在复制用户数据');
      record.phase = 'copy'; await save(record);
      // 3) 按计划复制用户数据到 .partial（原环境只读；目标合并写入，绝不覆盖既有文件）
      for (const item of record.items) {
        if (item.strategy !== 'copy') continue;
        record.journal = (await requireRecord()).journal;
        const destination = path.join(partialRoot, item.label);
        await assertMigrationOwnership(record);
        if (!contained(record.sourceRoot, item.source) || pathKey(path.resolve(item.source)) !== pathKey(path.resolve(record.sourceRoot, item.label))) throw new Error('迁移源条目绑定无效');
        await safePath(item.source);
        if ((await fs.lstat(item.source)).isFile() && (await fs.lstat(item.source)).nlink !== 1) throw new Error('拒绝源硬链接');
        await assertMigrationPath(finalRoot, destination);
        await safePath(path.dirname(destination));
        if (item.kind === 'extraYaml') {
          await copyTreeProgress(item.source,destination,()=>reportCopy(item.label,item.bytes));
        } else {
          if (item.kind === 'user' && !record.journal!.groups.includes('user-config-db')) {
            const backup=path.join(finalRoot,'_comfyup_backups','package-user');
            try {
              await fs.lstat(destination); await assertMigrationPath(finalRoot,backup);
              await fs.rename(destination,backup);
              record.journal=(await requireRecord()).journal;
              for(const key of Object.keys(record.journal!.files)) if(pathKey(key).startsWith(pathKey(item.label)+path.sep)) delete record.journal!.files[key];
            } catch(e:any) {if(e.code!=='ENOENT')throw e;}
            record.journal!.groups.push('user-config-db'); await save(record);
          }
          if (item.kind === 'custom_nodes') {
            for (const node of await fs.readdir(item.source)) {
              const from = path.join(item.source,node), packaged = path.join(destination,node);
              if (!(await fs.lstat(from)).isDirectory()) continue;
              const group = 'node/' + node;
              const latest = await requireRecord(); record.journal = latest.journal;
              if (record.journal!.groups.includes(group)) continue;
              try {
                await fs.lstat(packaged);
                const backup = path.join(finalRoot,'_comfyup_backups','package-nodes',node);
                await assertMigrationPath(finalRoot,backup); await assertMigrationPath(finalRoot,packaged);
                await fs.mkdir(path.dirname(backup),{recursive:true});
                try { await fs.lstat(backup); throw new Error('节点副本已存在但日志缺失'); } catch(e:any) { if(e.code !== 'ENOENT') throw e; }
                await fs.rename(packaged,backup);
                for(const key of Object.keys(record.journal!.files)) if(pathKey(key).startsWith(pathKey(path.join(item.label,node))+path.sep)) delete record.journal!.files[key];
              } catch(e:any) { if(e.code !== 'ENOENT') throw e; }
              record.journal!.groups.push(group); await save(record);
            }
          }
          await copyTreeProgress(item.source, destination, (label, add) => reportCopy(`${item.label}/${label}`, add), copyFilter(item.kind === 'user'));
        }
      }
      record.journal = (await requireRecord()).journal;
      // 2) 模型引用：官方 extra_model_paths.yaml（零链接、零复制），先写以便后续合并追加
      if (record.items.find(i => i.kind === 'models')?.strategy === 'reference' && record.referencedCategories.length && !record.journal!.groups.includes('reference-yaml')) {
        const content = migrationYaml(record.referencedCategories.map(kind => ({ kind, directory: path.join(record.sourceRoot, 'ComfyUI', 'models', kind) })));
        const yamlFile = path.join(partialRoot, 'ComfyUI', 'extra_model_paths.yaml');
        await assertMigrationOwnership(record); await assertMigrationPath(finalRoot, yamlFile);
        const existing = await fs.readFile(yamlFile,'utf8').catch((e:any)=>{if(e.code==='ENOENT')return '';throw e;});
        if (new RegExp('^\\s*'+MIGRATION_YAML_KEY+'\\s*:','m').test(existing)) throw new Error('包 YAML 迁移键冲突');
        if(existing) { const backup=path.join(finalRoot,'_comfyup_backups','package-extra_model_paths.yaml'); await fs.copyFile(yamlFile,backup,fsConstants.COPYFILE_EXCL); }
        await fs.writeFile(yamlFile, existing+'\n'+content);
        record.journal!.files[path.relative(partialRoot,yamlFile)]={sha256:await hashMigrationFile(yamlFile),source:''};
        record.journal!.groups.push('reference-yaml');
        record.yamlFile = yamlFile; await save(record);
      }
      record.journal = (await requireRecord()).journal; await save(record);
      // The copied database set must match the stable recovery point, not a later live view.
      for (const file of record.recoveryPoint?.files ?? []) {
        await assertMigrationOwnership(record);
        const copied = path.join(partialRoot, 'ComfyUI', 'user', file.name);
        await assertMigrationPath(finalRoot, copied);
        if ((await streamHash(copied)).sha256 !== file.sha256) throw new Error('用户数据库复制后与恢复点不一致，拒绝发布');
      }
      // 4) 校验工作区结构后，在所有权目标内发布内容
      emit('copy', 97, '正在校验新环境结构', { copiedBytes: doneBytes, totalBytes });
      await validateWorkspace(partialRoot);
      // A concurrently created destination is foreign data, never remove it.
      for (const child of await fs.readdir(partialRoot)) {
        await assertMigrationOwnership(record);
        const destination = path.join(finalRoot, child);
        await assertMigrationPath(finalRoot, destination);
        try { await fs.lstat(destination); throw new Error('目标已有冲突条目: ' + child); } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
        await fs.rename(path.join(partialRoot, child), destination);
      }
      await assertMigrationOwnership(record); await fs.rmdir(partialRoot);
      // rename 后把记录里的 .partial 路径重定基到正式目录（extra_model_paths.yaml 也在其内）
      if (record.yamlFile && record.yamlFile.startsWith(partialRoot)) record.yamlFile = path.join(finalRoot, path.relative(partialRoot, record.yamlFile));
      // 5) 记录受控 install.py 候选清单
      const nodesDir = path.join(finalRoot, 'ComfyUI', 'custom_nodes');
      record.installScripts = [];
      for (const entry of (await fs.readdir(nodesDir)).sort()) {
        if ((await fs.lstat(path.join(nodesDir, entry)).then(st => st.isDirectory()).catch(() => false)) && await fileExists(path.join(nodesDir, entry, 'install.py'))) record.installScripts.push(entry);
      }
      await assertMigrationOwnership(record);
      const workspace = d.registerWorkspace ? await d.registerWorkspace({ rootDir: finalRoot, name: name.trim(), tag }) : undefined;
      record.workspaceId = workspace?.id;
      record.name = name.trim(); record.tag = tag;
      record.stage = 'copied'; record.phase = 'completed'; delete record.error;
      await save(record);
      emit('copy', 100, '迁移复制完成', { copiedBytes: doneBytes, totalBytes });
      return record;
    } catch (error) {
      record.journal = (await requireRecord()).journal; record.phase = 'failed'; record.error = error instanceof Error ? error.message : String(error); await save(record);
      // Preserve the owned target and staging; retry requires a fresh target.
      // Preserve both paths on failure: registration failure does not authorize deletion.
      throw error;
    }
  }
  const recoveryTokens = new Map<string,string>();
  async function recoverPreview(): Promise<{token:string;targetRoot:string;allowed:boolean;blocked:string[];verifiedFiles:number}> {
    beginStage('preflight','正在验证恢复证据',0,100);
    const record = await readRecord(d.recordPath); if(!record) return {token:randomUUID(),targetRoot:'',allowed:false,blocked:['尚无迁移记录'],verifiedFiles:0};
    const blocked:string[]=[]; let verifiedFiles=0;
    try {
      await assertMigrationOwnership(record);
      if (!validMigrationPlan(record)) throw new Error('恢复日志结构无效');
      if (!record.packageIdentity || !record.journal?.packageReady) throw new Error('旧现场缺少包身份或完整 staging 日志，保留现场');
      if (JSON.stringify(await migrationPackageIdentity(record.packagePath)) !== JSON.stringify(record.packageIdentity)) throw new Error('安装包身份变化');
      for(const top of await fs.readdir(record.targetRoot)) if(![OWNER_FILE,'.comfyup-staging','_comfyup_backups'].includes(top)) throw new Error('目标包含未发布或陌生内容: '+top);
      const staging=path.join(record.targetRoot,'.comfyup-staging');
      const files=await migrationFiles(staging);
      for(const file of files) {
        const evidence=record.journal.files[file]; if(!evidence) throw new Error('存在陌生 staging 文件: '+file);
        emit('preflight',0,'正在核对恢复文件 SHA-256',{detail:file});
        if(await hashMigrationFile(path.join(staging,file))!==evidence.sha256) throw new Error('staging hash 不匹配: '+file);
        if(evidence.source && !contained(record.sourceRoot,evidence.source) && !contained(record.packagePath,evidence.source)) throw new Error('日志源路径超出绑定');
        if(evidence.source && await hashMigrationFile(evidence.source)!==evidence.sha256) throw new Error('已复制源文件变化: '+file);
        verifiedFiles++;
      }
      if(files.length!==Object.keys(record.journal.files).length) throw new Error('日志文件缺失');
      for(const c of record.conflicts ?? []) if(await hashMigrationFile(path.join(record.sourceRoot,c.path))!==c.sourceSha256) throw new Error('源冲突文件变化');
      if(record.stage!=='planned') throw new Error('当前阶段不能续拷');
    } catch(e) { blocked.push(e instanceof Error?e.message:String(e)); }
    const token=randomUUID(); recoveryTokens.set(token,record.token);
    return {token,targetRoot:record.targetRoot,allowed:blocked.length===0,blocked,verifiedFiles};
  }
  async function recoverExecute(token:string,name:string,tag:'stable'|'experimental'):Promise<MigrationRecord> {
    const expected=recoveryTokens.get(token); recoveryTokens.delete(token);
    if(!expected) throw new Error('恢复预览已过期');
    const preview=await recoverPreview(); recoveryTokens.delete(preview.token);
    if(!preview.allowed) throw new Error(preview.blocked.join('; '));
    const record=await requireRecord(); if(record.token!==expected) throw new Error('恢复记录变化');
    if(!await d.confirm('确认按 SHA-256 日志继续迁移',preview)) throw new Error('操作已取消');
    return execute(expected,name,tag,true);
  }
  function copyFilter(isUser: boolean) {
    return (src: string) => {
      const name = path.basename(src);
      if (SKIP_DIR_NAMES.has(name.toLowerCase())) return false;
      if (isUser && isUserNoise(name)) return false;
      return true;
    };
  }
  // Exclusive per-file copy: conflicts fail closed, including equal-size conflicts.
  async function copyTreeProgress(source: string, target: string, onTick: (label: string, bytes: number) => void, filter?: (src: string) => boolean): Promise<void> {
    const copyFx = async (from: string, to: string) => {
      const binding = await requireRecord();
      if (!binding.journal) throw new Error('缺少逐文件日志');
      const relative = path.relative(path.join(binding.targetRoot, '.comfyup-staging'), to);
      const prior = binding.journal.files[relative];
      if (prior && prior.source === from) {
        if (await hashMigrationFile(to) !== prior.sha256 || await hashMigrationFile(from) !== prior.sha256) throw new Error('日志文件或源文件变化');
        return;
      }
      const sourceHash = await hashMigrationFile(from);
      try { await fs.copyFile(from, to, fsConstants.COPYFILE_EXCL); }
      catch (e: any) {
        if (e.code !== 'EEXIST') throw e;
        const conflict = binding.conflicts?.find(c => pathKey(c.path) === pathKey(relative));
        if (!conflict || sourceHash !== conflict.sourceSha256 || await hashMigrationFile(to) !== conflict.packageSha256) throw new Error('未预览或变化的目标冲突: ' + relative);
        if (sourceHash !== conflict.packageSha256) {
          const backup = path.join(binding.targetRoot, '_comfyup_backups', 'package-conflicts', relative);
          await assertMigrationOwnership(binding); await assertMigrationPath(binding.targetRoot, backup);
          await fs.mkdir(path.dirname(backup), {recursive:true});
          await fs.copyFile(to, backup, fsConstants.COPYFILE_EXCL);
          await fs.unlink(to); await fs.copyFile(from, to, fsConstants.COPYFILE_EXCL);
        }
      }
      if (await hashMigrationFile(to) !== sourceHash || await hashMigrationFile(from) !== sourceHash) throw new Error('复制期间文件变化');
      binding.journal.files[relative] = {sha256:sourceHash, source:from};
      await save(binding);
    };
    await safePath(source);
    const binding = await requireRecord();
    await assertMigrationOwnership(binding);
    const stack: { from: string; to: string }[] = [{ from: source, to: target }];
    while (stack.length) {
      const { from, to } = stack.pop()!;
      const base = path.basename(from);
      const skip = filter && !filter(from);
      if (skip) continue;
      await assertMigrationOwnership(binding);
      await assertMigrationPath(binding.targetRoot, to);
      await safePath(from);
      const st = await fs.lstat(from);
      if (st.isDirectory()) {
        await fs.mkdir(to, { recursive: true });
        for (const name of (await fs.readdir(from)).sort()) stack.push({ from: path.join(from, name), to: path.join(to, name) });
      } else if (st.isFile()) {
        // 只对文件目标所在的父目录 mkdir（不能把目标文件路径 mkdir 成目录）
        await fs.mkdir(path.dirname(to), { recursive: true });
        await safePath(path.dirname(to));
        if (st.nlink !== 1) throw new Error('拒绝复制硬链接文件: ' + from);
        // Conflicting package/source code must never be silently combined.
        await assertMigrationOwnership(binding);
        await assertMigrationPath(binding.targetRoot, to);
        await copyFx(from, to);
        onTick(base, st.size);
      } else {
        throw new Error('不支持的特殊文件: ' + from);
      }
    }
  }
  async function nodeDeps(workspaceId: string, options: { pipIndexUrl?: string; installScripts?: string[] }): Promise<NonNullable<MigrationRecord['depsResults']>> {
    const record = await requireRecord(workspaceId);
    if (!['copied', 'deps', 'verified'].includes(record.stage)) throw new Error('迁移尚未完成复制');
    if (!d.executor) throw new Error('迁移执行器适配器不可用');
    const indexUrl = options.pipIndexUrl ? isHttpsUrl(options.pipIndexUrl) : undefined;
    const nodesDir = path.join(record.targetRoot, 'ComfyUI', 'custom_nodes');
    await safePath(nodesDir);
    const requestedScripts = new Set(options.installScripts ?? []);
    // 临时的约束 / extras 清单必须位于 targetRoot 内（执行器含 contained 校验）；装完后清理。
    const workDir = path.join(record.targetRoot, '_comfyup_migrate_tmp');
    const constraintsPath = path.join(workDir, 'constraints.txt');
    await assertMigrationOwnership(record); await assertMigrationPath(record.targetRoot, workDir);
    await fs.mkdir(workDir, { recursive: true });
    await assertMigrationPath(record.targetRoot, constraintsPath);
    await prepareConstraints(record.targetRoot, constraintsPath);
    await fs.mkdir(workDir, { recursive: true });
    const noOrt = await detectSitePackageVersion(record.targetRoot, 'onnxruntime') === null;
    const gitDir = await findGitDir();
    const jobs: { name: string; kind: 'requirements' | 'install.py'; args: string[]; requiresGit?: boolean; extras?: string[] }[] = [];
    for (const name of (await fs.readdir(nodesDir)).sort()) {
      if (!(await fs.lstat(path.join(nodesDir, name)).then(st => st.isDirectory()).catch(() => false))) continue;
      const dir = path.join(nodesDir, name);
      if (await fileExists(path.join(dir, 'requirements.txt'))) {
        const raw = await fs.readFile(path.join(dir, 'requirements.txt'), 'utf8');
        const gitLines = raw.split(/\r?\n/).map(l => l.trim()).filter(l => /^git\+/i.test(l));
        // rembg 只在 [cpu]/[gpu] extra 里才带 onnxruntime；新环境没有 → 自动追加一份独立清单，避免 rembg 能 import 一跑就炸
        let extras: string[] | undefined;
        if (noOrt && /\brembg\b/i.test(raw)) {
          const extraFile = path.join(workDir, `${name}-extras.txt`);
          await assertMigrationOwnership(record); await assertMigrationPath(record.targetRoot, extraFile);
          await fs.writeFile(extraFile, 'onnxruntime\n', { flag: 'wx' });
          extras = [extraFile];
        }
        jobs.push({ name, kind: 'requirements', args: ['install-requirements', path.join(dir, 'requirements.txt')], requiresGit: gitLines.length > 0, extras });
      }
      if (await fileExists(path.join(dir, 'install.py')) && requestedScripts.has(name)) jobs.push({ name, kind: 'install.py', args: ['install-script', path.join(dir, 'install.py')] });
    }
    if (!jobs.length) throw new Error('没有可执行的依赖任务（无 requirements，且未勾选任何 install.py）');
    const note = `pip 安装与受控 install.py 只写入新环境；原环境不受影响。${await detectSitePackageVersion(record.targetRoot, 'torch') ? '将用约束文件锁住 torch/torchvision/numpy，避免节点换掉 cu130 环境。' : ''}`;
    if (!await d.confirm('确认在新环境安装节点依赖', { workspaceId, indexUrl, jobs: jobs.map(j => `${j.name} · ${j.kind}`), note })) throw new Error('操作已取消');
    const executor = d.executor(record.targetRoot, indexUrl);
    if (!executor) throw new Error('迁移执行器适配器不可用');
    const results: NonNullable<MigrationRecord['depsResults']> = [];
    let done = 0;
    const depLabel = (job: typeof jobs[number], suffix = '') => `${job.kind === 'requirements' ? '装' : '跑'} ${job.name}${job.kind === 'requirements' ? ' 依赖' : ' install.py'}${suffix}`;
    beginStage('deps', `准备安装 ${jobs.length} 个节点的依赖`, 0, 100);
    for (const job of jobs) {
      const total = jobs.length;
      if (job.kind === 'requirements' && job.requiresGit && !gitDir) {
        results.push({ name: job.name, kind: 'requirements', ok: false, error: '该节点依赖 git+https:// 但本机未检测到 git（已跳过，避免整节点失败）。安装 git 后重试。' });
        emit('deps', ((++done) / total) * 100, `${job.name}（跳过：需 git）`, { detail: `${done}/${total}` });
        continue;
      }
      emit('deps', (done / total) * 100, depLabel(job, '（可能较久）'), { detail: `${done}/${total}` });
      try {
        await assertMigrationOwnership(record);
        await executor.execute({ tool: 'python', args: job.args, cwd: nodesDir, indexUrl, constraints: job.kind === 'requirements' ? constraintsPath : undefined, extra: job.kind === 'requirements' ? job.extras : undefined });
        results.push({ name: job.name, kind: job.kind, ok: true });
      } catch (e) { results.push({ name: job.name, kind: job.kind, ok: false, error: String(e).slice(-2048) }); }
      emit('deps', ((++done) / total) * 100, depLabel(job, results[results.length - 1].ok ? ' ✓' : ' ✗'), { detail: `${done}/${total}` });
    }
    record.depsResults = results;
    record.stage = 'deps';
    await save(record);
    return results;
  }
  async function verify(workspaceId: string, port: number): Promise<NonNullable<MigrationRecord['verifyReport']>> {
    const record = await requireRecord(workspaceId);
    if (!['copied', 'deps', 'verified'].includes(record.stage)) throw new Error('迁移尚未完成复制');
    if (!d.runtime || !d.fetchJson) throw new Error('验证适配器不可用');
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('端口无效（1024–65535）');
    await d.assertStopped();
    if (!await d.confirm('确认启动验证（新环境独立端口，结束后自动停止）', { target: record.targetRoot, port })) throw new Error('操作已取消');
    const notes: string[] = [];
    const importFailed = new Set<string>();
    await assertMigrationOwnership(record);
    const launch = await d.runtime.launch(record.targetRoot, { name: '迁移验证', mode: 'gpu', port, extraArgs: [] });
    let ready = false, classes: number | null = null;
    const deadline = Date.now() + 90_000;
    try {
      if (!launch.ok) throw new Error('启动失败: ' + (launch.error ?? ''));
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 1000));
        const state = await d.runtime.state(record.targetRoot);
        for (const line of state.logs ?? []) if (/IMPORT FAILED/i.test(line)) for (const m of line.matchAll(/IMPORT FAILED[:：]?\s*(\S+)/gi)) importFailed.add(m[1]);
        if (state.ready) { ready = true; break; }
        if (!state.running) throw new Error('验证进程提前退出: ' + (state.error || state.state));
      }
      if (!ready) throw new Error('就绪超时（90 秒），请查看日志');
      const objectInfo = await d.fetchJson(`http://127.0.0.1:${port}/object_info`);
      classes = objectInfo && typeof objectInfo === 'object' ? Object.keys(objectInfo).length : null;
      notes.push('验证通过后进程已停止；如需直接试用，请切换环境后从启动面板启动。');
    } finally {
      await d.runtime.stop(record.targetRoot).catch(() => {});
    }
    const state = await d.runtime.state(record.targetRoot);
    const logTail = (state.logs ?? []).slice(-40).map(line => redact(line, record.targetRoot).slice(0, 300));
    if (importFailed.size) notes.push('存在导入失败的节点；请在节点页排查依赖或来源。');
    const report = { ready, classes, importFailed: [...importFailed].sort(), notes, logTail };
    record.verifyReport = report;
    record.stage = 'verified';
    await save(record);
    return report;
  }
  async function materialize(workspaceId: string, categories: string[]): Promise<{ copied: string[]; remaining: string[]; yamlRemoved: boolean }> {
    const record = await requireRecord(workspaceId);
    if (!record.yamlFile || !record.referencedCategories.length) throw new Error('该迁移没有模型引用，无需实体化');
    if (!Array.isArray(categories) || !categories.length || categories.some(c => !record.referencedCategories.includes(c))) throw new Error('实体化类别无效');
    if (!await d.confirm('确认实体化模型类别（复制到新环境，完成后从引用 YAML 移除）', { workspaceId, categories })) throw new Error('操作已取消');
    await safePath(record.targetRoot);
    const disk = await fs.statfs(path.dirname(record.targetRoot));
    let needed = 0;
    for (const category of categories) needed += (await measureTree(path.join(record.sourceRoot, 'ComfyUI', 'models', category), 400_000)).bytes;
    if (disk.bavail * disk.bsize < Math.ceil(needed * 1.05) + 64 * 1024 * 1024) throw new Error('磁盘空间不足，未修改任何目录');
    for (const category of categories) {
      if (await fs.lstat(path.join(record.targetRoot, 'ComfyUI', 'models', category)).then(() => true).catch(e => { if (e.code === 'ENOENT') return false; throw e; })) {
        throw new Error(`目标已存在，拒绝合并: ${category}`);
      }
    }
    for (const category of categories) {
      await assertMigrationOwnership(record);
      await copyTreeProgress(path.join(record.sourceRoot, 'ComfyUI', 'models', safeBasename(category)), path.join(record.targetRoot, 'ComfyUI', 'models', category), () => {});
    }
    const remaining = record.referencedCategories.filter(c => !categories.includes(c));
    record.referencedCategories = remaining;
    let yamlRemoved = false;
    if (remaining.length && record.yamlFile) {
      const content = migrationYaml(remaining.map(kind => ({ kind, directory: path.join(record.sourceRoot, 'ComfyUI', 'models', kind) })));
      await assertMigrationOwnership(record);
      if (record.yamlFile !== path.join(record.targetRoot, 'ComfyUI', 'extra_model_paths.yaml')) throw new Error('迁移 YAML 绑定无效');
      await assertMigrationPath(record.targetRoot, record.yamlFile);
      await safePath(record.yamlFile);
      await fs.writeFile(record.yamlFile, content, { flag: 'w' });
    } else if (record.yamlFile) {
      await assertMigrationOwnership(record);
      if (record.yamlFile !== path.join(record.targetRoot, 'ComfyUI', 'extra_model_paths.yaml')) throw new Error('迁移 YAML 绑定无效');
      await assertMigrationPath(record.targetRoot, record.yamlFile);
      await safePath(record.yamlFile);
      await fs.unlink(record.yamlFile);
      record.yamlFile = undefined;
      yamlRemoved = true;
    }
    await save(record);
    return {
    copied: categories, remaining, yamlRemoved };
  }
  return {
    recoverPreview, recoverExecute,
    async state() { return readRecord(d.recordPath); },
    // 仅 planned 阶段可放弃：记录还在磁盘上时删除它（未执行迁移，不产生任何文件）
    async discard() {
      const record = await readRecord(d.recordPath);
      if (record?.ownership) throw new Error('迁移已开始执行或目标已有迁移所有权；请使用清理预览移入回收站，不可仅丢弃记录');
      if (record && record.stage !== 'planned') throw new Error('迁移已开始执行，无法放弃计划；请按后续步骤继续，或自行清理新环境目录');
      // A plan alone does not establish ownership of any filesystem directory.
      // In particular, never delete a pre-existing sibling named .partial.
      await fs.rm(d.recordPath, { force: true });
      return { discarded: true };
    },
    async validatePackage(file: string) {
      const info = await packageInfo(file);
      const smuggledNote = info.smuggledDataDirs?.length ? ` ⚠ 包内自带用户数据目录（${info.smuggledDataDirs.join('、')}），解压时会一并进入新环境。` : '';
      return { ...info, note: (info.kind === 'directory' ? '迁移时会把整个文件夹复制为新环境' : '是合格的官方便携压缩包，迁移时会自动解压为 ② 填的新环境') + smuggledNote };
    },
    async plan(file: string, target: string, options: { models: 'reference' | 'copy' | 'skip'; extraDirs?: string[] }) {
      const preview = await plan(file, target, options);
      if (previews.size >= 10) previews.clear();
      previews.set(preview.token, structuredClone(preview));
      return preview;
    },
    async updatePlan(token: string, options: { models: 'reference' | 'copy' | 'skip'; extraDirs?: string[] }): Promise<MigrationRecord> {
      const old = await requireRecord();
      if (old.token !== token || old.stage !== 'planned' || old.error || old.recoveryPoint || !['planned', 'prepared'].includes(old.phase ?? 'planned') || old.journal?.groups.length || Object.values(old.journal?.files ?? {}).some(f => !!f.source)) throw new Error('迁移已开始或计划不匹配，不能更新范围');
      if (!validMigrationPlan(old) || !['reference', 'copy', 'skip'].includes(options.models) || (options.extraDirs !== undefined && !Array.isArray(options.extraDirs))) throw new Error('迁移范围无效');
      if (pathKey(await safePath(path.resolve(d.root()))) !== pathKey(await safePath(old.sourceRoot))) throw new Error('源环境身份已变化');
      if (old.ownership) await assertMigrationOwnership(old);
      if (old.preparedArchive && (!old.ownership || !old.journal?.packageReady)) throw new Error('归档准备证据不完整');
      await d.authorizePath(old.packagePath);
      if (pathKey(await safePath(old.packagePath)) !== pathKey(path.resolve(old.packagePath))) throw new Error('安装包路径身份变化');
      if (old.packageKind === 'archive') {
        const stat = await fs.lstat(old.packagePath);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== old.packageIdentity?.bytes || stat.mtimeMs !== old.packageIdentity?.mtimeMs) throw new Error('安装包元数据变化，请重新生成计划');
      }
      await d.authorizePath(path.dirname(old.targetRoot));
      if (!old.ownership) {
        try { await fs.lstat(old.targetRoot); throw new Error('目标路径已出现，不能更新计划'); } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
      }
      const record = structuredClone(old);
      const extras = [...new Set(options.extraDirs ?? [])];
      for (const name of extras) if (typeof name !== 'string' || !old.extraCandidates.includes(name) || safeBasename(name) !== name || reservedMigrationTop(name)) throw new Error('额外迁移目录无效');
      record.items = record.items.filter(i => i.kind !== 'extraDir' || extras.includes(i.label));
      for (const name of extras) if (!record.items.some(i => i.kind === 'extraDir' && i.label === name)) {
        const item = await measure(record.sourceRoot, name, 'extraDir'); item.strategy = 'copy'; record.items.push(item);
      }
      const models = record.items.find(i => i.kind === 'models')!;
      if (models.strategy !== options.models) {
        if (options.models === 'copy') Object.assign(models, await measure(record.sourceRoot, 'ComfyUI/models', 'models'));
        models.strategy = options.models;
        record.referencedCategories = options.models === 'reference' ? await boundedModelCategories(models.source) : [];
      }
      record.copiedBytes = record.items.filter(i => i.strategy === 'copy').reduce((n, i) => n + i.bytes, 0);
      const packageBudget = old.preparedArchive ? 0 : Math.max(0, old.requiredBytes - old.copiedBytes * 1.05 - 512 * 1024 * 1024);
      record.requiredBytes = Math.ceil(packageBudget + record.copiedBytes * 1.05 + 512 * 1024 * 1024);
      const parent = path.dirname(record.targetRoot);
      record.freeBytes = d.freeBytes ? await d.freeBytes(parent) : await fs.statfs(parent).then(s => Number(s.bavail) * Number(s.bsize));
      if (!Number.isFinite(record.freeBytes) || record.freeBytes < record.requiredBytes) throw new Error('磁盘空间不足，原计划未修改');
      delete record.conflicts;
      record.conflictsStatus = 'pending';
      await save(record);
      return record;
    },
    commitPlan,
    execute,
    nodeDeps,
    verify,
    materialize,
    // 就地只升级 CUDA/torch（第二条低风险路线）：针对当前已登记环境，不动 ComfyUI 版本与节点代码。
    async torchUpgradePreview(targetRoot: string, packagePath: string, kind: 'archive' | 'directory') {
      const current = await detectSitePackageVersion(targetRoot, 'torch');
      const target = await readPackageTorch(packagePath, kind, d.sevenZip);
      const currentFull = current ?? '?';
      return {
        current: currentFull,
        currentCuda: targetRoot ? await readTorchCuda(targetRoot).catch(() => null) : null,
        targetTorch: target?.torch ?? '?',
        targetVision: target?.torchvision ?? '?',
        indexUrl: 'https://download.pytorch.org/whl/cu130',
        // 若目标与当前 torch 相同，则不需要动
        unchanged: !!target?.torch && currentFull === target.torch,
      };
    },
    async torchUpgrade(targetRoot: string, pins: string[], indexUrl: string) {
      const executor = d.executor?.(targetRoot, indexUrl);
      if (!executor) throw new Error('迁移执行器适配器不可用');
      await executor.execute({ tool: 'python', args: ['install-pinned', ...pins], cwd: targetRoot, indexUrl });
      return { torch: await detectSitePackageVersion(targetRoot, 'torch') };
    },
  };
}
// 读目标包（7z/目录）里的 torch 与 torchvision 版本；返回 null 表示读取失败。
async function readPackageTorch(packagePath: string, kind: 'archive' | 'directory', sevenZip?: string): Promise<{ torch: string; torchvision: string | null } | null> {
  const tvRe = /__version__\s*=\s*['"]([^'"]+)['"]/;
  if (kind === 'directory') {
    const torch = await readFileSafe(path.join(packagePath, 'python_embeded', 'Lib', 'site-packages', 'torch', 'version.py'));
    const tv = await readFileSafe(path.join(packagePath, 'python_embeded', 'Lib', 'site-packages', 'torchvision', 'version.py'));
    return { torch: torch?.match(tvRe)?.[1] ?? '?', torchvision: tv?.match(tvRe)?.[1] ?? null };
  }
  if (sevenZip) {
    const torch = await sevenZipCommand(sevenZip, ['e', packagePath, '-so', 'ComfyUI_windows_portable/python_embeded/Lib/site-packages/torch/version.py'], 60_000).catch(() => '');
    const tv = await sevenZipCommand(sevenZip, ['e', packagePath, '-so', 'ComfyUI_windows_portable/python_embeded/Lib/site-packages/torchvision/version.py'], 60_000).catch(() => '');
    return { torch: torch.match(tvRe)?.[1] ?? '?', torchvision: tv.match(tvRe)?.[1] ?? null };
  }
  return null;
}
async function readFileSafe(file: string): Promise<string | null> {
  try { return await fs.readFile(file, 'utf8'); } catch { return null; }
}
async function readTorchCuda(root: string): Promise<string | null> {
  try {
    const execFileSync = (await import('node:child_process')).execFileSync;
    return String(execFileSync(path.join(root, 'python_embeded', 'python.exe'), ['-B', '-s', '-c', 'import torch;print(torch.version.cuda)'], { windowsHide: true, timeout: 20000 }).toString()).trim();
  } catch { return null; }
}
export type MigrationService = ReturnType<typeof createMigrationService>;
