<script setup lang="ts">
import ManagementSelect from '../components/ManagementSelect.vue';
import { validMigrationPlan, MIGRATION_REGENERATE } from '../../shared/migrationValidation';
import ManagementCheckbox from '../components/ManagementCheckbox.vue';
import { statusLabel } from '../managementPresentation';
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { Loader2, Search, Trash2, Check, Plus, ArrowLeftRight, CheckCircle2, AlertTriangle, ShieldAlert } from 'lucide-vue-next';
import { store } from '../store';
import type { WorkspaceService, WorkspaceState } from '../../main/core/workspaces';
import type { MigrationRecord, MigrationPlanPreview, MigrationProgress } from '../../main/core/environmentMigrate';
import type { RepairPreview, RepairState, RepairOptions } from '../../main/core/migrationRepair';
import type { CleanupProgress, CleanupPreview, CleanupResult } from '../../shared/cleanup';
interface MigrationBridge {
  previewCleanup(operationId?: string): Promise<CleanupPreview>;
  cleanupState(): Promise<CleanupProgress | null>;
  executeCleanup(token: string, operationId?: string): Promise<CleanupResult>;
  recoverPreview(): Promise<{ token: string; targetRoot: string; allowed: boolean; blocked: string[]; verifiedFiles: number }>;
  recoverExecute(token: string, name: string, tag: 'stable' | 'experimental'): Promise<MigrationRecord>;
  repairPreview(workspaceId: string): Promise<RepairPreview>;
  repairExecute(token: string, options: RepairOptions): Promise<RepairState>;
  repairState(): Promise<RepairState | null> | RepairState | null;
  repairCancel(id: string): Promise<RepairState> | RepairState;
  state(): Promise<MigrationRecord | null>;
  validatePackage(file: string): Promise<{ kind: 'archive' | 'directory'; path: string; entries?: number; smuggledDataDirs?: string[]; note: string }>;
  plan(file: string, target: string, options: { models: 'reference' | 'copy' | 'skip'; extraDirs?: string[] }): Promise<MigrationPlanPreview>;
  updatePlan(token: string, options: { models: 'reference' | 'copy' | 'skip'; extraDirs?: string[] }): Promise<MigrationRecord>;
  execute(token: string, name: string, tag: 'stable' | 'experimental'): Promise<MigrationRecord>;
  discard(): Promise<{ discarded: boolean }>;
  nodeDeps(workspaceId: string, options: { pipIndexUrl?: string; installScripts?: string[] }): Promise<{ name: string; kind: string; ok: boolean; error?: string }[]>;
  verify(workspaceId: string, port: number): Promise<{ ready: boolean; classes: number | null; importFailed: string[]; notes: string[]; logTail: string[] }>;
  materialize(workspaceId: string, categories: string[]): Promise<{ copied: string[]; remaining: string[]; yamlRemoved: boolean }>;
  torchUpgradePreview(targetRoot: string, packagePath: string, kind: 'archive' | 'directory'): Promise<{ current: string; currentCuda: string | null; targetTorch: string; targetVision: string; indexUrl: string; unchanged: boolean }>;
  torchUpgrade(targetRoot: string, pins: string[], indexUrl: string): Promise<{ torch: string | null }>;
}
const props = defineProps<{ api?: WorkspaceService; migrate?: MigrationBridge }>();
const state = ref<WorkspaceState>({ version: 1, activeId: null, workspaces: [], transactions: [] });
const root = ref(''), name = ref(''), target = ref(''), sourceId = ref(''), error = ref(''), busy = ref(false);
const switchPreview = ref<Awaited<ReturnType<WorkspaceService['previewSwitch']>> | null>(null);
const clonePreview = ref<Awaited<ReturnType<WorkspaceService['previewClone']>> | null>(null);
async function run(fn: (api: WorkspaceService) => Promise<unknown>) { if (!props.api || busy.value || mBusy.value || repairBusy.value || tgyBusy.value) return; busy.value = true; error.value = ''; try { await fn(props.api); state.value = await props.api.list(); } catch (e) { error.value = String(e); } finally { busy.value = false; } }

// ---- 迁移向导（原环境全程只读） ----
const mPackage = ref(''), mTarget = ref(''), mError = ref(''), mBusy = ref(false);
const mModels = ref<'reference' | 'copy' | 'skip'>('reference');
const mPkg = ref<Awaited<ReturnType<MigrationBridge['validatePackage']>> | null>(null);
const mPlan = ref<MigrationPlanPreview | null>(null);
const mRecord = ref<MigrationRecord | null>(null);
const mExtra = ref<string[]>([]);
// 迁移进度（主进程推送）：生成计划（scan/archive/preflight）与执行（extract/copy/deps）共用一条进度条
const mProg = ref<MigrationProgress | null>(null);
const mProgUnsub = ref<(() => void) | null>(null);
const STAGE_TEXT: Record<MigrationProgress['stage'], string> = { scan: '扫描源环境', archive: '校验安装包', preflight: '迁移前预检', extract: '解压便携包', copy: '复制用户数据', deps: '安装节点依赖' };
function mProgLabel(p: NonNullable<typeof mProg.value>) {
  const parts = [p.label];
  if (p.stage === 'copy' && p.totalBytes > 0) parts.push(`${bytes(p.copiedBytes)} / ${bytes(p.totalBytes)}`);
  if (p.detail) parts.push(p.detail);
  return parts.join(' · ');
}
// 估算剩余时间：只在「有明显推进速度」的阶段给出，避免早期抖动出荒谬数字。
const mProgHistory = ref<{ at: number; percent: number }[]>([]);
// 计算 ETA 需要「现在」。computed 只有在响应式依赖变化时才重算，单靠 Date.now()
// 会让 ETA 冻在上一次进度事件的时刻（既不刷新也不会变旧），因此用一个秒表 ref 驱动。
const mNow = ref(Date.now());
let mClock: ReturnType<typeof setInterval> | null = null;
watch(mProg, p => {
  if (p && !mClock) mClock = setInterval(() => { mNow.value = Date.now(); }, 1000);
  if (!p && mClock) { clearInterval(mClock); mClock = null; }
});
onUnmounted(() => { if (mClock) clearInterval(mClock); });
const mProgEta = computed(() => {
  const p = mProg.value;
  const now = mNow.value;
  if (!p || p.percent <= 1 || p.percent >= 100) return '';
  const history = mProgHistory.value;
  if (history.length < 2) return '';
  const first = history[0], last = history[history.length - 1];
  // 样本太旧就别报 ETA：7z 的百分比是分块到达的，中间可能几十秒没有新样本，
  // 继续按旧速度外推会给出「约剩 2 分钟」然后一直不动。
  if (now - last.at > 15_000) return '';
  const elapsed = (last.at - first.at) / 1000;
  const advanced = last.percent - first.percent;
  if (elapsed < 3 || advanced <= 0) return '';
  const remaining = ((100 - p.percent) / advanced) * elapsed;
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 3 * 3600) return '';
  const minutes = Math.round(remaining / 60);
  return minutes >= 1 ? `约剩 ${minutes} 分钟` : `约剩 ${Math.max(1, Math.round(remaining))} 秒`;
});
const mProgTitle = computed(() => {
  const p = mProg.value;
  if (!p) return '';
  return `${mPlanning.value ? '校验安装包并生成计划' : '执行迁移操作'} · ${STAGE_TEXT[p.stage]}`;
});
// 计划阶段的进度显示在卡片 01（此时还没有预览面板）；执行阶段显示在预览面板里。
const isPlanStage = (stage: MigrationProgress['stage']) => stage === 'scan' || stage === 'archive' || stage === 'preflight';
// 计划基线：记录生成计划时的输入。输入改动后只标记「需重新生成」，不再把预览整块清掉——
// 否则页面会瞬间塌回初始态、滚动位置也跟着跳走，看起来像是"重置了"。
const mPlanning = ref(false), mPlanFailed = ref(false);
const mOverall = computed(() => {
  const p = mProg.value; if (!p) return 0;
  const stages = mPlanning.value ? ['archive', 'scan', 'preflight'] : p.stage === 'deps' ? ['deps'] : ['extract', 'copy'];
  return Math.round((Math.max(0, stages.indexOf(p.stage)) + Math.min(100, Math.max(0, p.percent)) / 100) / stages.length * 100);
});
const sourceIdentity = computed(() => `${store.settings?.rootDir ?? ''}|${state.value.activeId ?? ''}`);
const mPlanBasis = ref<{ pkg: string; target: string; models: string; extra: string[]; source: string } | null>(null);
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(v => b.includes(v));
const mPlanDirty = computed(() => {
  const b = mPlanBasis.value;
  return !!mPlan.value && (mPlanning.value || mPlanFailed.value || !b || b.source !== sourceIdentity.value || b.pkg !== mPackage.value || b.target !== mTarget.value || b.models !== mModels.value || !sameSet(b.extra, mExtra.value));
});
const mPipIndex = ref(''), mScripts = ref<string[]>([]), mDeps = ref<Awaited<ReturnType<MigrationBridge['nodeDeps']>> | null>(null);
const mPort = ref(8299);
const repairPreview = ref<RepairPreview | null>(null), repairState = ref<RepairState | null>(null);
const repairBusy = ref(false), repairError = ref(''), repairInstall = ref(true), repairVerify = ref(true), repairConfirmed = ref(false);
let repairPoll: ReturnType<typeof setInterval> | null = null;
async function previewRepair() {
  if (!props.migrate || !mRecord.value?.workspaceId || conflictBusy.value) return;
  repairError.value = ''; repairPreview.value = null; repairConfirmed.value = false;
  repairBusy.value = true;
  try { repairPreview.value = await props.migrate.repairPreview(mRecord.value.workspaceId); }
  catch (e) { repairError.value = String(e); }
  finally { repairBusy.value = false; }
}
async function executeRepair() {
  const a = props.migrate, p = repairPreview.value;
  if (!a || !p || !repairConfirmed.value || conflictBusy.value || (!repairInstall.value && !repairVerify.value)) return;
  repairBusy.value = true; repairError.value = ''; repairState.value = null;
  repairPoll = setInterval(() => { void Promise.resolve(a.repairState()).then(s => { repairState.value = s; }).catch(e => { repairError.value = `读取修复状态失败：${String(e)}`; }); }, 500);
  try { repairState.value = await a.repairExecute(p.token, { install: repairInstall.value, verify: repairVerify.value, port: mPort.value }); }
  catch (e) { repairError.value = String(e); }
  finally { if (repairPoll) clearInterval(repairPoll); repairPoll = null; repairBusy.value = false; repairConfirmed.value = false; repairPreview.value = null; }
}
async function cancelRepair() {
  if (!props.migrate || !repairState.value) return;
  try { repairState.value = await props.migrate.repairCancel(repairState.value.id); }
  catch (e) { repairError.value = `取消请求失败：${String(e)}`; }
}
onUnmounted(() => { if (repairPoll) clearInterval(repairPoll); });
// 预检风险汇总：破坏性 DB 迁移 / 依赖冲突 / 缺 git，都算「需留意」。
const pfRiskCount = computed(() => {
  const pf = mPlan.value?.preflight;
  if (!pf) return 0;
  let count = 0;
  if (pf.dbMigrations.unknownRisk || pf.dbMigrations.steps.length) count += 1;
  count += pf.nodes.filter(n => n.pinConflicts.length > 0).length;
  if (!pf.gitAvailable && pf.nodes.some(n => n.gitDeps.length > 0)) count += 1;
  return count;
});
// 用户手动展开/折叠的意图：null = 跟随默认（有风险就展开）。
// 不能用「@toggle 里置位一个 touched 布尔」那种写法——程序化设置 open 属性同样会触发 toggle，
// 结果是面板刚自动展开就被自己的 toggle 关掉（开→关闪烁）。
const pfUser = ref<boolean | null>(null);
const pfDefaultOpen = computed(() => pfRiskCount.value > 0);
const pfOpen = computed(() => pfUser.value ?? pfDefaultOpen.value);
function onPfToggle(event: Event) {
  const el = event.target as HTMLDetailsElement;
  // 与当前期望值一致 → 是 Vue 同步属性触发的 toggle，不算用户意图
  if (el.open === pfOpen.value) return;
  pfUser.value = el.open;
}
// 包内自带用户数据目录 → warn 级提示（仍可用，但会一并进入新环境）
const mPkgWarn = computed(() => (mPkg.value?.smuggledDataDirs?.length ?? 0) > 0);
// 生成 / 重新生成计划：成功后更新基线，预览面板原地刷新，不卸载。
async function generatePlan() {
  if (mBusy.value || mNeedsRecovery.value) return;
  const snapshot = { pkg: mPackage.value, target: mTarget.value, models: mModels.value, extra: [...mExtra.value], source: sourceIdentity.value };
  if (repairBusy.value) return;
  mPlanning.value = true; mPlanFailed.value = true;
  try {
    await mrun(async a => {
      pfUser.value = null;
      const basis = mPlanBasis.value;
      const scopeOnly = mPlan.value && basis && basis.pkg === snapshot.pkg && basis.target === snapshot.target && basis.source === snapshot.source;
      const plan = scopeOnly
        ? await a.updatePlan(mPlan.value!.token, { models: snapshot.models, extraDirs: snapshot.extra })
        : await a.plan(snapshot.pkg, snapshot.target, { models: snapshot.models, extraDirs: snapshot.extra });
      if (!validMigrationPlan(plan)) throw new Error(MIGRATION_REGENERATE);
      mPlan.value = plan;
      mPkg.value = { kind: plan.packageKind, path: plan.packagePath, note: '已完成计划所需的结构检查；不认证官方来源。安装包默认数据目录可能为空，也可能包含已有数据，请核对预览。' };
      mPlanBasis.value = snapshot;
      mPlanFailed.value = false;
    });
  } finally { mPlanning.value = false; }
}
const mExecuting = ref(false), mExecutionFailed = ref(false);
const mNeedsRecovery = computed(() => {
  if (mExecutionFailed.value) return true;
  const r = mRecord.value;
  if (!r || r.stage !== 'planned') return false;
  // Archive preflight owns prepared staging already; package-only journal entries
  // have no source. Any execution phase or copied-source evidence requires recovery.
  if (r.error || (r.phase && r.phase !== 'planned' && r.phase !== 'preflight' && r.phase !== 'prepared') || r.journal?.groups.length || Object.values(r.journal?.files ?? {}).some(f => !!f.source)) return true;
  return !!r.ownership && !(r.preparedArchive === true && r.journal?.packageReady === true);
});
const mRecovery = ref<Awaited<ReturnType<MigrationBridge['recoverPreview']>> | null>(null);
const mCleanup = ref<Awaited<ReturnType<MigrationBridge['previewCleanup']>> | null>(null);
const mCleanupResult = ref<Awaited<ReturnType<MigrationBridge['executeCleanup']>> | null>(null);
const cleanupActivity = ref<'preview' | 'execute' | null>(null);
const cleanupNotice = ref('');
const cleanupStarted = ref(0), cleanupElapsed = ref(0);
let cleanupClock: ReturnType<typeof setInterval> | null = null;
const cleanupProgress = ref<CleanupProgress | null>(null);
let cleanupOperationId = '', cleanupPolling = false;
let cleanupUnsubscribe: (() => void) | undefined;
const CLEANUP_PHASE: Record<CleanupProgress['phase'], string> = { guards: '核对清理权限', scan: '统计文件与目录', confirm: '等待原生确认', revalidate: '重新核对目标', trash: '系统正在移入回收站', record: '清除迁移记录', done: '处理完成' };
function acceptCleanupProgress(p: CleanupProgress | null) {
  if (!cleanupActivity.value || !p || p.operationId !== cleanupOperationId || p.kind !== cleanupActivity.value) return;
  if (cleanupProgress.value && p.elapsedMs < cleanupProgress.value.elapsedMs) return;
  cleanupProgress.value = p;
}
onMounted(() => {
  const source = (window as any).api;
  if (typeof source?.onCleanupProgress === 'function') cleanupUnsubscribe = source.onCleanupProgress(acceptCleanupProgress);
});
function startCleanupActivity(kind: 'preview' | 'execute') {
  cleanupOperationId = crypto.randomUUID(); cleanupProgress.value = null;
  cleanupActivity.value = kind; cleanupNotice.value = ''; cleanupStarted.value = Date.now(); cleanupElapsed.value = 0;
  if (cleanupClock) clearInterval(cleanupClock);
  cleanupClock = setInterval(() => {
    cleanupElapsed.value = Date.now() - cleanupStarted.value;
    if (!cleanupPolling && props.migrate?.cleanupState) {
      cleanupPolling = true;
      void props.migrate.cleanupState().then(acceptCleanupProgress).catch(() => {}).finally(() => { cleanupPolling = false; });
    }
  }, 250);
}
function stopCleanupActivity() {
  cleanupElapsed.value = Date.now() - cleanupStarted.value; cleanupActivity.value = null;
  if (cleanupClock) clearInterval(cleanupClock); cleanupClock = null;
}
onUnmounted(() => { cleanupUnsubscribe?.(); cleanupOperationId = ''; if (cleanupClock) clearInterval(cleanupClock); });
const conflictBusy = computed(() => busy.value || mBusy.value || repairBusy.value || tgyBusy.value);
async function previewRecovery() {
  if (conflictBusy.value) return;
  mCleanup.value = null; mCleanupResult.value = null;
  await mrun(async a => { mRecovery.value = null; mRecovery.value = await a.recoverPreview(); });
}
async function previewCleanup() {
  if (conflictBusy.value || !mNeedsRecovery.value) return;
  mRecovery.value = null; mCleanup.value = null; mCleanupResult.value = null;
  startCleanupActivity('preview');
  try {
    await mrun(async a => {
      mCleanup.value = await a.previewCleanup(cleanupOperationId);
      cleanupNotice.value = mCleanup.value.allowed ? '清理预览已完成，请核对范围后确认。' : '清理受阻：' + mCleanup.value.blocked.join('；');
    });
    if (mError.value) cleanupNotice.value = '清理预览失败：' + mError.value;
  } finally { stopCleanupActivity(); }
}
async function executeCleanup() {
  const a = props.migrate, p = mCleanup.value;
  if (!a || !p?.allowed || p.blocked.length || conflictBusy.value) return;
  mBusy.value = true; mError.value = ''; mCleanupResult.value = null;
  startCleanupActivity('execute');
  try {
    // The main process owns the native confirmation and trash operation.
    const result = await a.executeCleanup(p.token, cleanupOperationId);
    mCleanupResult.value = result;
    cleanupNotice.value = result.status === 'cancel' ? '已取消清理，目标与迁移记录未清理。' : result.cleaned && result.recordCleared ? '清理成功：目标已移入回收站，迁移记录已清除。' : result.cleaned ? '清理部分完成：目标已移入回收站，但迁移记录未清除，请核对记录；请勿再次清理目标。' : '清理受阻或失败：' + (result.detail || '请核对结果。');
    if (result.detail) cleanupNotice.value += ' · ' + result.detail;
    if (result.cleaned && result.recordCleared) {
      mRecord.value = null; mExecutionFailed.value = false; mRecovery.value = null; mCleanup.value = null;
      closePlan(); mPkg.value = null; mProg.value = null; mProgHistory.value = [];
      mVerify.value = null; mDeps.value = null; mMatResult.value = null; repairPreview.value = null; repairState.value = null;
      if (props.api) state.value = await props.api.list();
    } else {
      if (!result.cleaned && result.status !== 'cancel') mError.value = result.detail || '清理未完成，请核对结果。';
    }
  } catch (e) { mError.value = String(e); cleanupNotice.value = '清理失败：' + String(e); }
  finally { mBusy.value = false; stopCleanupActivity(); }
}
async function executeRecovery() {
  const p = mRecovery.value;
  if (!p?.allowed || p.blocked.length || conflictBusy.value) return;
  await mrun(async a => {
    mProg.value = { stage: 'copy', percent: 0, label: '正在恢复未完成迁移', copiedBytes: 0, totalBytes: 0 };
    await a.recoverExecute(p.token, baseOf(p.targetRoot) || '恢复的新环境', 'experimental');
    mExecutionFailed.value = false; mRecovery.value = null; closePlan();
  });
}
async function executePlan() {
  if (!mPlan.value || mPlanDirty.value || mNeedsRecovery.value || mBusy.value || repairBusy.value) return;
  mExecuting.value = true;
  try {
    await mrun(async a => {
      mProg.value = { stage: 'extract', percent: 0, label: '正在准备迁移', copiedBytes: 0, totalBytes: 0, detail: '正在核对计划与目标所有权，请勿关闭窗口' };
      try { if (mPlan.value) await a.execute(mPlan.value.token, baseOf(mPlan.value.targetRoot) || 'cu130-新环境', 'experimental'); closePlan(); }
      catch (e) { mExecutionFailed.value = true; throw e; }
    });
  } finally { mExecuting.value = false; }
}
// 持久化迁移记录的核对 / 放弃：记录本身携带完整计划数据，可直接重建预览供重新核对
function reviewRecord() {
  const r = mRecord.value; if (!r || r.stage !== 'planned' || mNeedsRecovery.value) return;
  closePlan();
  mPackage.value = r.packagePath;
  mTarget.value = r.targetRoot;
  const extras = r.items.filter(i => i.kind === 'extraDir').map(i => i.label);
  mExtra.value = extras;
  mModels.value = (r.items.find(i => i.kind === 'models')?.strategy ?? 'reference') as 'reference' | 'copy' | 'skip';
  if (!validMigrationPlan(r)) { mError.value = MIGRATION_REGENERATE; return; }
  mError.value = '';
  mPlan.value = r;
  mPlanFailed.value = false;
  mPlanBasis.value = { pkg: r.packagePath, target: r.targetRoot, models: mModels.value, extra: [...extras], source: sourceIdentity.value };
}
function closePlan() { mPlan.value = null; mPlanBasis.value = null; }
function discardRecord() { if (mNeedsRecovery.value) return; void mrun(async a => { await a.discard(); closePlan(); }); }
// 第二条路线：仅升级当前环境的 CUDA/torch（不动 ComfyUI 版本与节点代码）
const curRoot = computed(() => (store.settings?.rootDir as string) || '');
const tgy = ref<Awaited<ReturnType<MigrationBridge['torchUpgradePreview']>> | null>(null);
const tgyPkg = ref(''), tgyBusy = ref(false), tgyError = ref('');
async function torchPreview() {
  if (busy.value || mBusy.value || repairBusy.value || tgyBusy.value) return;
  tgyBusy.value = true; tgyError.value = ''; tgy.value = null;
  try {
    if (!curRoot.value) throw new Error('尚未切换到一个已登记环境，无法原地升级');
    // packagePath 可省略：仅查询当前环境 torch + 包 torch 版本对照；传 { } 则包信息为空按目录处理
    tgy.value = await (await (props.migrate as any).torchUpgradePreview?.(curRoot.value, tgyPkg.value || curRoot.value, 'directory')) ?? null;
    if (!tgy.value) throw new Error('仅升级 CUDA/torch 预览不可用');
  } catch (e) { tgyError.value = String(e); }
  finally { tgyBusy.value = false; }
}
async function torchGo() {
  if (!props.migrate || !tgy.value || tgy.value.unchanged || conflictBusy.value) return;
  tgyBusy.value = true; tgyError.value = '';
  try {
    const pins = [`torch==${tgy.value.targetTorch}`, `torchvision==${tgy.value.targetVision}`];
    await (props.migrate as any).torchUpgrade(curRoot.value, pins, tgy.value.indexUrl);
    tgy.value = await (await (props.migrate as any).torchUpgradePreview?.(curRoot.value, tgyPkg.value || curRoot.value, 'directory')) ?? null;
  } catch (e) { tgyError.value = String(e); }
  finally { tgyBusy.value = false; }
}
const mVerify = ref<Awaited<ReturnType<MigrationBridge['verify']>> | null>(null);
const mMat = ref<string[]>([]), mMatResult = ref<Awaited<ReturnType<MigrationBridge['materialize']>> | null>(null);
function bytes(value: number) { return value >= 1024 ** 3 ? (value / 1024 ** 3).toFixed(1) + ' GB' : value >= 1024 ** 2 ? (value / 1024 ** 2).toFixed(1) + ' MB' : value >= 1024 ? (value / 1024).toFixed(1) + ' KB' : value + ' B'; }
function toggleIn(list: string[], value: string, on: boolean) { const index = list.indexOf(value); if (on && index < 0) list.push(value); if (!on && index >= 0) list.splice(index, 1); }
async function mrun(fn: (api: MigrationBridge) => Promise<void>) {
  if (!props.migrate || mBusy.value || busy.value || repairBusy.value || tgyBusy.value) return;
  if (mClearTimer) { clearTimeout(mClearTimer); mClearTimer = null; }
  mBusy.value = true; mError.value = ''; mProg.value = null; mProgHistory.value = [];
  try { await fn(props.migrate); mRecord.value = await props.migrate.state(); }
  catch (e) {
    // 失败时把「中断在哪一阶段/百分比」并进错误信息，然后清掉进度条——
    // 否则进度条会停在中途的百分比上，看起来像是还在跑。
    const p = mProg.value as MigrationProgress | null;
    mError.value = p ? `${String(e)}（中断于：${STAGE_TEXT[p.stage]} ${p.percent}%）` : String(e);
    mProg.value = null; mProgHistory.value = [];
    // 执行失败仍须同步持久化现场；状态读取失败时保留本地失败锁，不允许重试。
    try { mRecord.value = await props.migrate.state(); } catch { /* retain failure lock */ }
  }
  finally { mBusy.value = false; mProg.value = null; mProgHistory.value = []; }
}
// 原生文件/目录选择器（主进程对话框只返回所选路径，不做读写）
const bridgeApi = (window as any).api;
async function browse(mode: 'file' | 'directory', apply: (picked: string) => void, title: string, opts?: { defaultPath?: string; filters?: { name: string; extensions: string[] }[] }) {
  const picked = await bridgeApi?.pickPath?.(mode, { title, defaultPath: opts?.defaultPath, filters: opts?.filters });
  if (typeof picked === 'string' && picked) apply(picked);
}
const pathParts = (value: string) => value.split(/[\\/]+/).filter(Boolean);
function baseOf(value: string): string { return pathParts(value).pop() ?? ''; }
function parentOf(value: string): string | undefined { const parts = pathParts(value); return parts.length >= 2 ? parts.slice(0, -1).join('\\') : undefined; }
function pickPackage(p: string) { mPackage.value = p; if (!mTarget.value.trim()) { const parent = parentOf(p); if (parent) mTarget.value = parent + '\\ComfyUI_cu130'; } }
// 自动检测本机便携目录
const detected = ref<string[]>([]), detectedLoaded = ref(false), detecting = ref(false);
async function detectEnvs() {
  if (detecting.value) return; detecting.value = true;
  try { detected.value = (await bridgeApi?.searchComfyUIPaths?.()) ?? []; detectedLoaded.value = true; }
  catch { detected.value = []; detectedLoaded.value = true; }
  finally { detecting.value = false; }
}
// 检测胶囊点击登记；已登记的目录再点只提示，不重复登记
function registerChip(p: string) {
  if (state.value.workspaces.some(w => w.rootDir.toLowerCase() === p.toLowerCase())) { error.value = '该目录已登记，无需重复登记。'; return; }
  void run(a => a.register({ rootDir: p, name: baseOf(p) || p, tag: 'experimental' }));
}
// 胶囊列表 = 检测目录 ∪ 已登记根目录（手动登记且未被检测到的也要能切换 / 取消登记）
type Chip = { path: string; ws: WorkspaceState['workspaces'][number] | null };
const chips = computed<Chip[]>(() => {
  const seen = new Set<string>(), merged: Chip[] = [];
  for (const p of [...detected.value, ...state.value.workspaces.map(w => w.rootDir)]) {
    const key = p.toLowerCase(); if (!key || seen.has(key)) continue;
    seen.add(key); merged.push({ path: p, ws: state.value.workspaces.find(w => w.rootDir.toLowerCase() === key) ?? null });
  }
  return merged;
});
function switchChip(c: Chip) { const w = c.ws; if (!w) return; void run(async a => { switchPreview.value = await a.previewSwitch(w.id); }); }
function removeChip(c: Chip) { const w = c.ws; if (!w) return; void run(a => a.unregister(w.id, state.value.activeId)); }
// 收尾清空定时器要跟踪：上一步的 100% 会在 900ms 后清空进度，若期间下一步已开始推新进度，
// 这个旧定时器会把新进度条一起擦掉。
let mClearTimer: ReturnType<typeof setTimeout> | null = null;
onMounted(() => {
  props.migrate?.state().then(r => { mRecord.value = r; }).catch(e => { mError.value = `读取迁移记录失败：${String(e)}`; });
  if (props.api) run(async a => { state.value = await a.list(); });
  void detectEnvs();
  // 订阅迁移进度：生成计划（scan/archive/preflight）与执行（extract/copy/deps）共用一条进度条
  const bridge = (window as any).api;
  if (typeof bridge?.onMigrateProgress === 'function') {
    mProgUnsub.value = bridge.onMigrateProgress((p: MigrationProgress) => {
      if (!mBusy.value) return;
      if (mClearTimer) { clearTimeout(mClearTimer); mClearTimer = null; }
      // 换阶段要把采样历史清空：阶段切换后百分比会从高位跳回低位（如 extract 100% → copy 0%），
      // 不清就会用跨阶段的旧样本算出"倒退"的 ETA。
      if (mProg.value?.stage !== p.stage) mProgHistory.value = [];
      mProg.value = p;
      const history = mProgHistory.value;
      history.push({ at: Date.now(), percent: p.percent });
      if (history.length > 24) history.shift();
      if (p.percent >= 100) mClearTimer = setTimeout(() => { mProg.value = null; mProgHistory.value = []; mClearTimer = null; }, 900);
    });
  }
});
onUnmounted(() => {
  mProgUnsub.value?.();
  if (mClearTimer) { clearTimeout(mClearTimer); mClearTimer = null; }
});
</script>
<template>
  <section class="manage-page"><header class="manage-heading">
    <h1 class="text-2xl font-semibold">多环境管理</h1>
    <p>升级 ComfyUI CUDA 版本用卡片 01（迁移向导）：选下载好的便携包 → 自动迁移用户数据 → 验证 → 切换。当前环境全程只读，随时可切回。不会自动安装 ComfyUI，也不联网下载安装包。克隆 / 重定位属于高级功能，默认折叠。</p><details><summary>术语与使用提示</summary><p>登记是记录已有环境位置；克隆是按排除规则复制实验副本，不是完整备份；重新定位仅用于环境已被手动移动后的路径登记。迁移向导基于你手动下载的便携包创建新环境：原环境全程只读。</p></details></header>
    <p v-if="!api" role="status">环境服务尚未接入；没有扫描或写入本地配置。</p>
    <p v-if="error" role="alert" class="text-red-500">{{ error }}</p>
    <fieldset :disabled="busy" class="manage-stack">
    <div class="manage-card"><div class="section-heading"><span class="section-number">01</span><h2>迁移到新版便携环境（升级 CUDA 版本）</h2></div>
      <p>把当前环境的用户数据安全迁移到你手动下载的便携包（如 cu126 → cu130）：模型默认<b>引用</b>原环境（零复制零链接），节点与 input/output/user 整体复制，Python 依赖在新环境重装。<b>原环境全程只读</b>；预检后一次确认；失败保留现场，请核对后恢复。目录结构检查不代表官方来源认证。</p>
      <p v-if="mError" role="alert" class="text-red-500">{{ mError }}</p>
      <details class="manage-note plan-preflight">
        <summary><b>第二条路线：仅升级当前环境的 CUDA/torch（原地）</b> — 不动 ComfyUI 版本与节点代码，风险小一个数量级</summary>
        <div class="plan-tg-fields">
          <label>已登记环境目录<p class="plan-route">{{ curRoot || '（尚未切换环境）' }}</p></label>
          <label>对照包（可选，读它的 torch 版本；留空则用当前环境自身）
            <div class="flex gap-2"><input v-model="tgyPkg" placeholder="cu130 包路径" class="border rounded p-2 bg-transparent min-w-0 flex-1" /><button type="button" class="shrink-0" @click="browse('file', p => { tgyPkg = p; torchPreview(); }, '对照包（.7z）', { filters: [{ name: '7z 压缩包', extensions: ['7z'] }] })">选包</button></div>
          </label>
        </div>
        <div class="manage-actions">
          <button :disabled="conflictBusy || !curRoot" @click="torchPreview">预检当前 torch</button>
          <button class="manage-danger" :disabled="conflictBusy || !tgy || tgy.unchanged" @click="torchGo">升级到 {{ tgy?.targetTorch }}（cu130）</button>
        </div>
        <p v-if="tgyError" role="alert" class="text-red-500">{{ tgyError }}</p>
        <p v-if="tgy && tgy.unchanged" role="status">当前已是 {{ tgy.targetTorch }}，无需升级。</p>
        <div v-else-if="tgy" role="alert" class="plan-preflight-warn">
          <p>将执行：<code class="font-mono">pip install torch=={{ tgy.targetTorch }} torchvision=={{ tgy.targetVision }} --index-url {{ tgy.indexUrl }}</code></p>
          <p>当前：torch {{ tgy.current }}<span v-if="tgy.currentCuda">（CUDA {{ tgy.currentCuda }}）</span>。⚠ 这会<b>改写当前环境的 site-packages</b>，ComfyUI 版本不变；失败可能留下部分改动，建议先做一次环境快照 / 备份。</p>
        </div>
      </details>
      <div class="manage-fields">
        <label>① 便携包：你下载的 cu130 便携安装包（.7z 或已解压目录）
          <div class="flex gap-2"><input v-model="mPackage" aria-label="迁移安装包路径" placeholder="X:\下载\ComfyUI_windows_portable_nvidia.7z" class="border rounded p-2 bg-transparent min-w-0 flex-1" /><button type="button" class="shrink-0" @click="browse('file', p => pickPackage(p), '选择便携包（.7z）', { filters: [{ name: '7z 压缩包', extensions: ['7z'] }] })">选文件</button><button type="button" class="shrink-0" @click="browse('directory', p => pickPackage(p), '选择已解压的便携包目录')">选目录</button></div>
        </label>
        <label>② 新环境装到哪（预检可能保存受管检查文件，请勿手动修改）
          <div class="flex gap-2"><input v-model="mTarget" aria-label="迁移目标路径" placeholder="选完①后自动填充，可修改" class="border rounded p-2 bg-transparent min-w-0 flex-1" /><button type="button" class="shrink-0" @click="browse('directory', p => mTarget = p.replace(/[\\/]+$/, '') + '\\' + (baseOf(mTarget) || 'ComfyUI_cu130'), '选择新环境的父目录', { defaultPath: parentOf(mTarget) })">浏览</button></div>
        </label>
        <div class="manage-wide space-y-2">
          <div class="flex items-center justify-between gap-2">
            <label>③ 模型策略</label>
            <div class="flex gap-2">
              <button class="manage-primary" :disabled="conflictBusy || mNeedsRecovery || !mPackage || !mTarget" @click="generatePlan">{{ mPlanning ? '校验安装包并生成计划中…' : '校验安装包并生成计划' }}</button>
            </div>
          </div>
          <ManagementSelect v-model="mModels" :disabled="conflictBusy || !migrate" :options="[{value:'reference',label:'引用原环境（推荐，零复制）'},{value:'copy',label:'完整复制'},{value:'skip',label:'暂不迁移'}]" />
          <!-- 生成计划 / 校验安装包进行中的实时进度：扫描 137 GB 要几分钟，没进度条用户会以为卡死 -->
          <div v-if="mProg && isPlanStage(mProg.stage)" class="migrate-progress migrate-progress-live" role="progressbar" :aria-valuenow="mProg.percent" aria-valuemin="0" aria-valuemax="100" :aria-label="'迁移进度：' + mProgTitle + ' ' + mProg.percent + '%'">
            <div class="migrate-progress-head"><span class="migrate-progress-stage">{{ mProgTitle }}</span><span class="migrate-progress-pct">总进度（阶段估算）{{ mOverall }}% · 子阶段 {{ mProg.percent }}%</span></div>
            <div class="migrate-progress-track"><div class="migrate-progress-fill" :style="{ width: Math.min(100, mProg.percent) + '%' }"></div></div>
            <p class="migrate-progress-label">{{ mProgLabel(mProg) }}<span v-if="mProgEta" class="migrate-progress-eta"> · {{ mProgEta }}</span></p>
          </div>
          <p v-if="mPkg && !mPlan" class="text-[11px] text-paper-faint">安装包校验通过后，点右上角「生成迁移计划」核对预览（复制量 / 磁盘空间）；预览无误点面板里的「一键迁移到新环境」即自动开始迁移（解压 → 复制 → 登记新环境）。</p>
        </div>
      </div>
      <aside v-if="mPkg" class="manage-note">
        <component :is="mPkgWarn ? AlertTriangle : CheckCircle2" :stroke-width="2" class="w-4 h-4 shrink-0 self-center" :class="mPkgWarn ? 'text-warn' : 'text-ok'" />
        <span class="text-[12px] font-semibold shrink-0" :class="mPkgWarn ? 'text-warn' : 'text-ok'">{{ mPkgWarn ? '安装包可用，请留意' : '安装包检查通过' }}</span>
        <span class="shrink-0 text-[11px] text-paper-dim">·</span>
        <span class="text-[11px] leading-relaxed break-all" :class="mPkgWarn ? 'text-warn' : 'text-paper-faint'">{{ mPkg.note }} · <span class="font-mono">{{ mPkg.path }}</span></span>
      </aside>
      <p v-if="cleanupNotice" role="status" aria-live="polite" aria-label="失败目标清理结果" class="manage-note">{{ cleanupNotice }} · 耗时 {{ (cleanupElapsed / 1000).toFixed(1) }} 秒</p>
      <aside v-if="mNeedsRecovery" role="alert" class="manage-note" aria-label="未完成迁移现场" style="display: grid; min-width: 0">
        <div class="flex items-center gap-2 text-bad">
          <ShieldAlert aria-hidden="true" :stroke-width="2" class="w-5 h-5 shrink-0" />
          <span class="text-[14px] font-semibold">迁移未完成，现场已保留</span>
        </div>
        <p>禁止直接重试、删除计划或手动混合文件；请先核对目标所有权与恢复点，再恢复，或使用受保护清理放弃失败目标。</p>
        <p v-if="mRecord?.phase || mRecord?.error">阶段：{{ mRecord.phase || '未知' }} · {{ mRecord.error || '请核对受管现场' }}</p>
        <p>目标：<span class="font-mono break-all">{{ mRecord?.targetRoot || mPlan?.targetRoot }}</span></p>
        <p>恢复点：<span class="font-mono break-all">{{ mRecord?.recoveryPoint?.directory || '尚未确认，请保留现场' }}</span></p>
        <div class="manage-actions migration-scene-actions" aria-label="未完成迁移操作">
          <button :disabled="conflictBusy" @click="previewRecovery">核对并恢复未完成迁移</button>
          <button class="manage-danger migration-cleanup-button" :disabled="conflictBusy" @click="previewCleanup"><Trash2 aria-hidden="true" class="w-4 h-4 shrink-0" /><span>放弃并清理失败目标</span></button>
        </div>
        <section v-if="mRecovery" class="migration-result-box" aria-label="恢复核对结果">
          <p>核对目标：{{ mRecovery.targetRoot }} · 已验证 {{ mRecovery.verifiedFiles }} 个文件</p>
          <p v-for="reason in mRecovery.blocked" :key="reason">恢复 blocked：{{ reason }}</p>
          <p v-if="!mRecovery.allowed && !mRecovery.blocked.length">恢复 blocked：后端未授权恢复，请保留现场。</p>
          <footer class="migration-action-footer"><button :disabled="conflictBusy || !mRecovery.allowed || !!mRecovery.blocked.length" @click="executeRecovery">确认恢复未完成迁移</button></footer>
        </section>
          <div v-if="cleanupActivity" role="status" aria-live="polite" aria-label="失败目标清理活动" class="migration-result-box">
            <p class="flex items-center gap-2"><Loader2 class="w-4 h-4 animate-spin" aria-hidden="true" />{{ cleanupProgress ? CLEANUP_PHASE[cleanupProgress.phase] : cleanupActivity === 'preview' ? '正在核对清理权限并统计目录' : '正在请求系统确认或执行清理' }} · 耗时 {{ (cleanupElapsed / 1000).toFixed(1) }} 秒</p>
            <p v-if="cleanupProgress">已统计 {{ cleanupProgress.filesScanned }} 个文件 · {{ cleanupProgress.directoriesScanned }} 个目录 · {{ bytes(cleanupProgress.bytesObserved) }}</p>
            <progress aria-label="清理处理中（总进度未知）" style="width: 100%" />
            <p>{{ cleanupProgress?.phase === 'trash' ? '系统正在将目标移入回收站，请等待系统返回；此阶段无法承诺取消或回滚。' : cleanupProgress?.phase === 'confirm' ? '请在原生确认窗口选择继续或取消；尚未开始移入回收站。' : cleanupActivity === 'preview' ? '正在统计文件、目录和大小；总量尚未知，请稍候。' : '正在核对并处理清理请求，请稍候；不提供虚假百分比或取消回滚。' }}</p>
          </div>
          <section v-if="mCleanup" class="migration-result-box" aria-label="失败目标清理预览">
            <p class="break-all">清理目标：{{ mCleanup.targetRoot }}</p>
            <p>全目录：{{ mCleanup.files }} 个文件 · {{ bytes(mCleanup.bytes) }}</p>
            <p>将清理整个目标目录，包含恢复点和手动加入的内容；默认移入回收站，不影响源环境。请先独立保存需要保留的内容。</p>
            <p v-for="warning in mCleanup.warnings" :key="warning">注意：{{ warning }}</p>
            <p v-for="reason in mCleanup.blocked" :key="reason">清理 blocked：{{ reason }}</p>
            <p v-if="!mCleanup.allowed && !mCleanup.blocked.length">清理 blocked：后端未授权，请保留现场。</p>
            <footer class="migration-action-footer"><button class="manage-danger" :disabled="conflictBusy || !mCleanup.allowed || !!mCleanup.blocked.length" @click="executeCleanup">确认清理失败目标</button></footer>
          </section>
      </aside>
      <section v-if="mPlan" class="plan-panel">
        <header class="plan-head">
          <div class="plan-title"><h2>迁移计划预览</h2><span class="plan-badge" :class="mPlanDirty || mNeedsRecovery || mExecuting ? 'is-dirty' : 'is-ok'"><component :is="mPlanDirty || mNeedsRecovery || mExecuting ? AlertTriangle : CheckCircle2" :stroke-width="2" class="w-3 h-3 shrink-0" />{{ mNeedsRecovery ? '迁移未完成 · 禁止重试，请核对恢复' : mExecuting ? '正在准备或执行迁移' : mPlanning ? '旧预览 · 正在重新生成，不可执行' : mPlanFailed ? '旧预览 · 生成失败，不可执行' : mPlanDirty ? '输入或源身份已改动 · 需重新生成' : '可以执行迁移' }}</span></div>
          <p class="plan-route">{{ mPlan.sourceRoot }} → {{ mPlan.targetRoot }}</p>
        </header>
        <!-- 预检卡：默认折叠，但一旦检出风险（破坏性迁移 / 依赖冲突 / 缺 git）自动展开，
             并把标题从「兼容性预检」变成带数量的警示行，避免用户漏看。 -->
        <details v-if="mPlan.preflight" class="plan-preflight" :open="pfOpen" @toggle="onPfToggle">
          <summary class="plan-preflight-summary" :class="pfRiskCount ? 'is-warn' : 'is-ok'">
            <component :is="pfRiskCount ? AlertTriangle : CheckCircle2" :stroke-width="2" class="w-3.5 h-3.5 shrink-0" />
            <span>迁移前兼容性预检</span>
            <span v-if="pfRiskCount" class="plan-preflight-count">{{ pfRiskCount }} 项需留意</span>
            <span v-else class="plan-preflight-count is-ok">未发现冲突</span>
          </summary>
          <div v-if="mPlan.preflight.versionSpan.length" class="plan-preflight-table">
            <table class="plan-table">
              <thead><tr><th>组件</th><th>当前环境</th><th>目标包</th></tr></thead>
              <tbody>
                <tr v-for="cell in mPlan.preflight.versionSpan" :key="cell.name">
                  <td>{{ cell.name }}<span v-if="cell.note" class="plan-cell-note">{{ cell.note }}</span></td>
                  <td class="font-mono">{{ cell.from }}</td>
                  <td class="font-mono" :class="cell.to === '—' ? 'text-paper-faint' : ''">{{ cell.to }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <!-- 这是「警告」不是「错误」：不要用 role="alert"（会抢占播报且被全局 alert 样式刷成红色） -->
          <p v-if="mPlan.preflight.dbMigrations.unknownRisk" role="alert" class="plan-preflight-warn">数据库风险未知：WAL、版本或行数无法完整确认，不代表无损。风险只作用于新环境副本；请先独立保存原数据库及其 WAL/SHM 文件。</p>
          <div v-if="mPlan.preflight.dbMigrations.steps.length" role="note" class="plan-preflight-warn">
            <p>新环境副本首次启动可能升级内置数据库（{{ mPlan.preflight.dbMigrations.current ?? '无库' }} → {{ mPlan.preflight.dbMigrations.target ?? '?' }}），其中 <b>{{ mPlan.preflight.dbMigrations.steps.length }}</b> 步会丢弃数据：将清空 <b>{{ mPlan.preflight.dbMigrations.willDropTags }}</b> 个标签、<b>{{ mPlan.preflight.dbMigrations.willDropAssets }}</b> 条资产记录。</p>
            <ul v-if="mPlan.preflight.dbMigrations.losses.length" class="plan-loss-list">
              <li v-for="loss in mPlan.preflight.dbMigrations.losses" :key="loss.revision + loss.table">
                <span class="font-mono">{{ loss.revision }}</span>
                <span>{{ loss.kind === 'drop-table' ? '删除表' : '清空表' }} <b>{{ loss.table }}</b></span>
                <span class="plan-tag">{{ loss.rows === null ? '行数未知' : loss.rows + ' 行' }}</span>
              </li>
            </ul>
            <p class="plan-hint">以上风险只针对新环境中的数据库副本，原环境数据库只读。自动备份未经保证，请自行保存独立备份。</p>
          </div>
          <div v-if="mPlan.preflight.nodes.length" class="plan-preflight-nodes">
            <p class="plan-hint">检测到 {{ mPlan.preflight.nodes.length }} 个待复制节点{{ mPlan.preflight.gitAvailable ? '' : '（本机未检测到 git，含 git+ 依赖的节点会跳过）' }}：</p>
            <ul>
              <li v-for="n in mPlan.preflight.nodes" :key="n.name">
                <span class="font-mono">{{ n.name }}</span>
                <span v-if="n.hasRequirements" class="plan-tag">有依赖{{ n.usesRembg ? ' · rembg' : '' }}</span>
                <span v-if="n.hasInstallScript" class="plan-tag">含 install.py（受控修复禁止执行）</span>
                <span v-if="n.gitDeps.length" class="plan-tag plan-tag-git">依赖 git（{{ n.gitDeps.length }}）</span>
                <span v-if="n.pinConflicts.length" class="plan-tag plan-tag-bad" :title="n.pinConflicts.join(' / ')">版本冲突 {{ n.pinConflicts.length }}</span>
              </li>
            </ul>
          </div>
          <p v-if="mPlan.preflight.notes.length" class="plan-hint">{{ mPlan.preflight.notes.join(' ') }}</p>
        </details>
        <section class="manage-note" aria-label="同名文件默认自动处理摘要">
          <p>默认自动处理：同名同 hash 跳过；新包基座不覆盖；用户数据不同则源优先并保留包副本；同名节点整体替换并保留包节点，避免混合。</p>
          <p v-if="mPlan.conflictsStatus === 'pending'">范围已更新；同名冲突待执行前刷新并一次确认，当前不是“无冲突”。</p>
          <p v-else-if="mPlan.conflicts">同名文件 {{ mPlan.conflicts.length }} 项：相同自动跳过 {{ mPlan.conflicts.filter(c => c.action === 'skip-identical').length }} 项；源优先并保留包副本 {{ mPlan.conflicts.filter(c => c.action === 'source-preserve-package').length }} 项。</p>
          <details v-if="mPlan.conflicts?.length"><summary>核对同名文件清单</summary><p v-for="c in mPlan.conflicts" :key="c.path">{{ c.path }} · {{ c.action === 'skip-identical' ? '相同，自动跳过' : '源优先，保留包副本' }}</p></details>
        </section>
        <dl class="plan-facts">
          <div><dt>复制量</dt><dd>{{ bytes(mPlan.copiedBytes) }}</dd></div>
          <div><dt>需要约</dt><dd>{{ bytes(mPlan.requiredBytes) }}</dd></div>
          <div><dt>可用空间</dt><dd>{{ bytes(mPlan.freeBytes) }}</dd></div>
          <div><dt>登记名称</dt><dd class="plan-ellipsis">{{ baseOf(mPlan.targetRoot) }}（实验）</dd></div>
        </dl>
        <div class="plan-block">
          <table class="plan-table"><thead><tr><th>内容</th><th>策略</th><th>大小</th></tr></thead><tbody>
            <tr v-for="item in mPlan.items" :key="item.kind"><td>{{ item.label }}</td><td>{{ item.strategy === 'reference' ? '引用原环境' : item.strategy === 'copy' ? '复制' : '跳过' }}</td><td>{{ item.strategy === 'reference' ? '0（引用）' : bytes(item.bytes) }}</td></tr>
          </tbody></table>
        </div>
        <details v-if="mPlan.extraCandidates.length" class="plan-details" open>
          <summary>检测到 {{ mPlan.extraCandidates.length }} 个非上游目录（勾选后点「更新迁移范围」生效；同源、同包、同目标不重新校验包）</summary>
          <div class="plan-extra-grid"><ManagementCheckbox v-for="c in mPlan.extraCandidates" :key="c" :model-value="mExtra.includes(c)" @update:model-value="(v: boolean) => toggleIn(mExtra, c, v)" :aria-label="'迁移目录 ' + c">{{ c }}</ManagementCheckbox></div>
          <p class="plan-hint">原环境根目录下不属于便携上游布局的目录；按需勾选迁移。</p>
        </details>
        <footer class="plan-actions">
          <button class="manage-primary" :disabled="conflictBusy || mPlanDirty || mNeedsRecovery" @click="executePlan">一键迁移到新环境</button>
          <button v-if="mPlanDirty && !mNeedsRecovery" :disabled="conflictBusy" @click="generatePlan">更新迁移范围</button>
          <button v-else :disabled="conflictBusy" @click="closePlan">收起预览</button>
          <button v-if="mRecord?.stage === 'planned' && !mNeedsRecovery" class="plan-delete" :disabled="conflictBusy" title="删除这条计划记录，不产生任何文件" @click="discardRecord"><Trash2 :stroke-width="1.5" class="w-3.5 h-3.5" /> 删除计划</button>
        </footer>
        <div v-if="mProg && !isPlanStage(mProg.stage)" class="migrate-progress" role="progressbar" :aria-valuenow="mProg.percent" aria-valuemin="0" aria-valuemax="100" :aria-label="'迁移进度：' + mProgTitle + ' ' + mProg.percent + '%'">
          <div class="migrate-progress-head"><span class="migrate-progress-stage">{{ mProgTitle }}</span><span class="migrate-progress-pct">总进度（阶段估算）{{ mOverall }}% · 子阶段 {{ mProg.percent }}%</span></div>
          <div class="migrate-progress-track"><div class="migrate-progress-fill" :style="{ width: Math.min(100, mProg.percent) + '%' }"></div></div>
          <p class="migrate-progress-label">{{ mProgLabel(mProg) }}<span v-if="mProgEta" class="migrate-progress-eta"> · {{ mProgEta }}</span></p>
        </div>
      </section>
      <article v-if="mRecord && !mPlan" class="border rounded p-3 space-y-2">
        <h2>{{ mNeedsRecovery ? '迁移未完成·待核对恢复' : '迁移记录 · ' + statusLabel(mRecord.stage) }}</h2>
        <p class="break-all">{{ mRecord.sourceRoot }} → {{ mRecord.targetRoot }}</p>
        <template v-if="mRecord.stage === 'planned' && !mNeedsRecovery">
          <p v-if="!validMigrationPlan(mRecord)" role="alert">{{ MIGRATION_REGENERATE }}</p>
          <p>计划已提交、尚未执行；页面内的预览刷新后会丢失，但计划本体保存在这条记录里。点「重新核对计划」查看完整明细，确认无误后再执行；不需要的话可直接删除（只清除记录，不产生任何文件）。</p>
          <div class="manage-actions">
            <button :disabled="conflictBusy" @click="reviewRecord">重新核对计划</button>
            <button v-if="!validMigrationPlan(mRecord)" :disabled="conflictBusy" @click="reviewRecord(); generatePlan()">重新生成迁移计划</button>
            <button :disabled="conflictBusy" @click="discardRecord">删除此计划</button>
          </div>
        </template>
        <p v-if="mRecord.workspaceId">已登记环境 ID：<small class="manage-truncate" :title="mRecord.workspaceId">{{ mRecord.workspaceId }}</small>（可在 02 卡片悬停胶囊切换 / 取消登记）</p>
        <p v-if="mRecord.yamlFile">模型引用：<small class="break-all">{{ mRecord.yamlFile }} · 引用 {{ mRecord.referencedCategories.length }} 类（{{ mRecord.referencedCategories.join('、') }}）</small></p>
        <p v-if="mRecord.depsResults?.length">节点依赖：{{ mRecord.depsResults.filter(r => r.ok).length }}/{{ mRecord.depsResults.length }} 成功<span v-for="r in mRecord.depsResults.filter(x => !x.ok)" :key="r.name"> · {{ r.name }}（{{ r.kind }}）失败</span></p>
        <p v-if="mRecord.verifyReport">验证：{{ mRecord.verifyReport.ready ? `✅ 已就绪；节点类 ${mRecord.verifyReport.classes ?? '未知'} 个` : '❌ 未就绪' }}<span v-if="mRecord.verifyReport.importFailed.length"> · 导入失败：{{ mRecord.verifyReport.importFailed.join('、') }}</span></p>
      </article>
      <div v-if="mRecord?.workspaceId" class="manage-stack">
        <section class="border rounded p-3 space-y-2" aria-label="在新环境中修复并验证">
          <h2>在新环境中修复并验证</h2>
          <p>目标内受控执行，不是 OS 沙箱。禁止 install.py、源码构建和全局安装；验证会启动目标并导入第三方代码，不保证全部修好，不自动切换环境。</p>
          <button :disabled="conflictBusy" @click="previewRepair">预览修复与验证</button>
          <div v-if="repairPreview" class="space-y-2">
            <p>目标：{{ repairPreview.targetRoot }}</p><p>{{ repairPreview.notice }}</p>
            <p v-for="r in repairPreview.requirements" :key="r.node">{{ r.node }}<pre>{{ r.text }}</pre></p>
            <p v-for="b in repairPreview.blocked" :key="b" role="alert">blocked：{{ b }}</p>
            <ManagementCheckbox v-model="repairInstall" :disabled="repairBusy">安装允许的索引 wheel 依赖</ManagementCheckbox>
            <ManagementCheckbox v-model="repairVerify" :disabled="repairBusy">启动新环境并验证导入</ManagementCheckbox>
            <label>验证端口<input v-model.number="mPort" aria-label="修复验证端口" type="number" min="1024" max="65535" /></label>
            <ManagementCheckbox v-model="repairConfirmed" :disabled="repairBusy">我已核对目标与执行边界，授权第三方代码执行</ManagementCheckbox>
            <button :disabled="conflictBusy || !repairConfirmed || (!repairInstall && !repairVerify) || (repairInstall && !!repairPreview.blocked.length)" @click="executeRepair">确认在新环境中修复并验证</button>
          </div>
          <p v-if="repairBusy" role="status">修复任务进行中 · {{ repairState?.phase || '等待授权 / 初始化' }}</p>
          <button v-if="repairBusy" :disabled="!repairState || repairState.status !== 'running'" @click="cancelRepair">请求取消修复</button>
          <div v-if="repairState" role="status"><p>{{ repairState.status }} · {{ repairState.phase }} · {{ repairState.targetRoot }}</p>
            <p v-for="(r, i) in repairState.results" :key="i">{{ r.step }} · {{ r.status }} · {{ r.detail }}</p>
            <p v-if="repairState.recoveryPath">目标恢复点：{{ repairState.recoveryPath }}</p>
            <p v-if="repairState.reportPath">报告 / 临时文件位置：{{ repairState.reportPath }}</p>
            <p v-if="repairState.cleanup">清理：{{ repairState.cleanup.ok ? '完成' : '失败，请人工核对' }} · {{ repairState.cleanup.detail }}</p>
            <p>请核对 partial / importfail / stopfail / cleanup 明细；完成不代表全部节点已修复。</p>
          </div>
          <p v-if="repairError" role="alert">{{ repairError }}</p>
        </section>
        <div class="border rounded p-3 space-y-2"><h2>高级节点依赖重建（非沙箱）</h2>
          <p>高级操作可执行第三方代码、联网并访问目标外的文件，不是 OS 沙箱；不保证全部修好。请优先使用受控修复预览。</p>
          <label>pip 镜像（可选 HTTPS）<input v-model="mPipIndex" aria-label="迁移 pip 镜像" placeholder="https://pypi.tuna.tsinghua.edu.cn/simple" class="border rounded p-2 bg-transparent" /></label>
          <div class="space-y-1.5"><ManagementCheckbox v-for="s in mRecord.installScripts" :key="s" :model-value="mScripts.includes(s)" @update:model-value="(v: boolean) => toggleIn(mScripts, s, v)" :aria-label="'允许执行 ' + s">允许执行 {{ s }}/install.py</ManagementCheckbox></div>
          <button class="manage-primary" :disabled="conflictBusy" @click="mrun(async a => { if (mRecord?.workspaceId) mDeps = await a.nodeDeps(mRecord.workspaceId, { pipIndexUrl: mPipIndex || undefined, installScripts: mScripts }) })">确认安装节点依赖</button>
          <!-- 装依赖可能十几分钟（每个节点一次 pip）：这里也要进度条，否则只有按钮变灰 -->
          <div v-if="mProg && mProg.stage === 'deps'" class="migrate-progress migrate-progress-live" role="progressbar" :aria-valuenow="mProg.percent" aria-valuemin="0" aria-valuemax="100" :aria-label="'迁移进度：' + mProgTitle + ' ' + mProg.percent + '%'">
            <div class="migrate-progress-head"><span class="migrate-progress-stage">{{ mProgTitle }}</span><span class="migrate-progress-pct">总进度（阶段估算）{{ mOverall }}% · 子阶段 {{ mProg.percent }}%</span></div>
            <div class="migrate-progress-track"><div class="migrate-progress-fill" :style="{ width: Math.min(100, mProg.percent) + '%' }"></div></div>
            <p class="migrate-progress-label">{{ mProgLabel(mProg) }}<span v-if="mProgEta" class="migrate-progress-eta"> · {{ mProgEta }}</span></p>
          </div>
          <ul v-if="mDeps"><li v-for="r in mDeps" :key="r.name + r.kind">{{ r.name }} · {{ r.kind }} · {{ r.ok ? '成功' : '失败 ' + (r.error ?? '') }}</li></ul>
        </div>
        <div class="border rounded p-3 space-y-2"><h2>启动验证（独立端口，结束自动停止）</h2>
          <label>验证端口<input v-model.number="mPort" aria-label="迁移验证端口" type="number" min="1024" max="65535" class="border rounded p-2 bg-transparent" /></label>
          <button :disabled="conflictBusy" @click="mrun(async a => { if (mRecord?.workspaceId) mVerify = await a.verify(mRecord.workspaceId, mPort) })">启动验证并出报告</button>
          <aside v-if="mVerify" class="border rounded p-3 space-y-2">
            <p>{{ mVerify.ready ? `✅ 已就绪；节点类 ${mVerify.classes ?? '未知'} 个` : '❌ 未就绪' }}</p>
            <p v-if="mVerify.importFailed.length">导入失败节点：{{ mVerify.importFailed.join('、') }}</p>
            <p v-for="note in mVerify.notes" :key="note">{{ note }}</p>
            <details><summary>日志尾部（已脱敏）</summary><pre>{{ mVerify.logTail.join('\n') }}</pre></details>
          </aside>
        </div>
        <div v-if="mRecord.referencedCategories.length" class="border rounded p-3 space-y-2"><h2>模型实体化（复制到新环境后自动移除引用）</h2>
          <div class="space-y-1.5"><ManagementCheckbox v-for="c in mRecord.referencedCategories" :key="c" :model-value="mMat.includes(c)" @update:model-value="(v: boolean) => toggleIn(mMat, c, v)" :aria-label="'实体化 ' + c">{{ c }}</ManagementCheckbox></div>
          <button :disabled="conflictBusy || !mMat.length" @click="mrun(async a => { if (mRecord?.workspaceId) mMatResult = await a.materialize(mRecord.workspaceId, mMat) })">复制所选类别到新环境</button>
          <p v-if="mMatResult">已复制：{{ mMatResult.copied.join('、') }}<span v-if="mMatResult.yamlRemoved"> · 引用 YAML 已移除</span><span v-else-if="mMatResult.remaining.length"> · 剩余引用：{{ mMatResult.remaining.join('、') }}</span></p>
        </div>
      </div>
    </div>
    <div class="manage-card"><div class="section-heading"><span class="section-number">02</span><h2>环境列表（登记 / 切换）</h2><button class="ml-auto flex items-center gap-1.5" @click="detectEnvs"><Search :stroke-width="1.5" class="w-3.5 h-3.5" :class="detecting && 'animate-spin'" /> {{ detecting ? '检测中…' : '自动检测' }}</button></div>
      <p>带 ✓ 的为已登记环境，带 + 的未登记（点击即登记）；悬停已登记胶囊，路径后方浮现切换 / 删除图标（只移除记录，不删除任何文件）。</p>
      <p>当前：<span class="font-mono">{{ store.settings?.rootDir || '未知' }}</span></p>
      <div v-if="chips.length" class="space-y-2 pt-1">
        <p class="text-[11px] text-paper-dim">检测到以下便携目录，点击即登记：</p>
        <div class="flex flex-wrap gap-2">
          <div v-for="c in chips" :key="c.path" class="chip-pill" :title="c.path" @click="registerChip(c.path)">
            <Check v-if="c.ws" class="icon-emph w-3 h-3 text-ok shrink-0" /><Plus v-else class="w-3 h-3 text-paper-faint shrink-0" />
            <span class="truncate max-w-[280px] font-mono">{{ c.path }}</span>
            <span v-if="c.ws?.id === state.activeId" class="text-[10px] text-paper-faint shrink-0">当前</span>
            <span v-if="c.ws" class="chip-actions">
              <button class="chip-icon" :disabled="c.ws.id === state.activeId" :title="'切换到 ' + c.ws.name" :aria-label="'切换到 ' + c.ws.name" @click.stop="switchChip(c)"><ArrowLeftRight :stroke-width="1.5" class="w-3.5 h-3.5" /></button>
              <button class="chip-icon manage-danger" :disabled="c.ws.id === state.activeId" title="取消登记（只移除记录，不删除文件）" :aria-label="'取消登记 ' + c.ws.name" @click.stop="removeChip(c)"><Trash2 :stroke-width="1.5" class="w-3.5 h-3.5" /></button>
            </span>
          </div>
        </div>
      </div>
      <p v-else-if="detectedLoaded" role="status">未检测到其他便携目录；也可以在下方手动登记。</p>
      <aside v-if="switchPreview" class="border rounded p-3"><h2>确认切换到 {{ switchPreview.to.name }}</h2><p v-for="effect in switchPreview.effects" :key="effect">{{ effect }}</p><button class="manage-primary" @click="run(async a => { if (switchPreview) await a.switchTo(switchPreview.to.id, switchPreview.fromId); switchPreview = null })">确认切换</button><button @click="switchPreview = null">取消</button></aside>
      <details><summary>手动登记（检测不到时用）</summary>
        <form class="flex flex-wrap gap-2 items-center" @submit.prevent="run(a => a.register({ rootDir: root, name: name.trim() || baseOf(root) || '未命名环境', tag: 'experimental' }))">
          <input v-model="root" aria-label="便携环境绝对路径" placeholder="粘贴环境根目录，或点右侧浏览" class="border rounded p-2 bg-transparent min-w-0 flex-1" />
          <button type="button" class="shrink-0" @click="browse('directory', p => root = p, '选择便携环境根目录')">浏览</button>
          <input v-model="name" aria-label="环境名称" placeholder="名称（默认取目录名）" class="border rounded p-2 bg-transparent w-56 shrink-0" />
          <button class="manage-primary shrink-0" type="submit">登记</button>
        </form>
      </details>
    </div>
    <details class="manage-card"><summary class="section-heading"><span class="section-number">03</span><h2>高级：克隆 / 重新定位 / 事务记录</h2></summary>
      <div class="manage-fields">
        <ManagementSelect label="来源环境" v-model="sourceId" :disabled="busy || !api || !state.workspaces.length" :options="state.workspaces.map(w => ({ value: w.id, label: w.name }))" />
        <label>目标绝对路径（目录自动新建，不能已存在）
          <div class="flex gap-2"><input v-model="target" class="border rounded p-2 bg-transparent min-w-0 flex-1" @input="clonePreview = null" /><button type="button" class="shrink-0" @click="browse('directory', p => target = p.replace(/[\\/]+$/, '') + (baseOf(target) ? '\\' + baseOf(target) : '\\'), '选择克隆/重定位的父目录')">浏览</button></div>
        </label>
      </div>
      <p>克隆 = 按排除规则复制一个实验副本（不含模型、用户数据、节点），不是完整备份；重新定位 = 环境被手动移动后更新登记路径。</p>
      <div class="manage-actions"><button :disabled="!sourceId || !target" @click="run(async a => { clonePreview = await a.previewClone(sourceId, target) })">计算克隆范围与空间</button><button :disabled="!sourceId || !target" @click="run(a => a.relocate(sourceId, state.workspaces.find(w => w.id === sourceId)?.rootDir ?? '', target))">重新定位该环境到此路径</button></div>
      <aside v-if="clonePreview" class="border rounded p-3 space-y-2">
        <p>{{ clonePreview.source.name }} → {{ clonePreview.target }}</p><p>复制 {{ clonePreview.files.length }} 文件 / {{ bytes(clonePreview.bytes) }}；所需 {{ bytes(clonePreview.requiredBytes) }} / 可用 {{ bytes(clonePreview.freeBytes) }}</p>
        <p>默认排除策略：{{ clonePreview.policy.join(', ') }}；另排除模型扩展名和 Python 外超过 256 MiB 的文件。</p>
        <details><summary>实际排除清单（{{ clonePreview.excluded.length }}）</summary><pre>{{ clonePreview.excluded.join('\n') }}</pre></details>
        <button class="manage-primary" @click="run(async a => { if (clonePreview) await a.clone(clonePreview.source.id, clonePreview.target, clonePreview.token, clonePreview.source.name + ' 副本'); clonePreview = null })">确认创建实验副本</button>
      </aside>
      <p v-for="t in state.transactions" :key="t.id" class="break-all">{{ t.target }} · {{ statusLabel(t.status) }} {{ t.error }}<span v-if="t.status !== 'complete'"> — 不视为有效环境；残留目录不会自动删除。</span></p>
    </details>
    </fieldset>
  </section>
</template>

<style scoped>
.migration-result-box { min-width: 0; padding: 16px; border: 1px solid #8884; border-radius: 10px; display: grid; gap: 10px; overflow-wrap: anywhere; }
.migration-action-footer { margin-top: 16px; padding-top: 16px; border-top: 1px solid #8884; display: flex; flex-wrap: wrap; gap: 12px; }
.migration-scene-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.migration-scene-actions .migration-cleanup-button { display: inline-flex; align-items: center; justify-content: center; gap: 8px; white-space: nowrap; }
.migration-cleanup-button svg { display: block; flex: none; }
</style>
