<script setup lang="ts">
import { ref, onMounted } from "vue";
import { store } from "../store";
import LogPanel from "../components/LogPanel.vue";
import { invoke, subscribeLogs, subscribeProgress } from "../composables/useApi";
import { Archive, RotateCcw, Trash2, Clock, ArrowUpRight, Plus, XCircle, Eraser } from "lucide-vue-next";

const props = defineProps<{ refresh: () => void }>();
const busyId = ref<string>("");
const creating = ref(false);
const cancelling = ref(false);

// 孤儿备份：备份中断留下、manifest 中无登记的半成品目录
const orphans = ref<{ id: string; sizeBytes: number }[]>([]);
const scanning = ref(false);
const cleaning = ref(false);

function fmtBytes(n: number): string {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), u.length - 1);
  return `${(n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

const orphansTotal = () => orphans.value.reduce((s, o) => s + o.sizeBytes, 0);

async function scanOrphans() {
  try {
    orphans.value = await invoke("listOrphanBackups");
  } catch {
    orphans.value = [];
  }
}

async function cleanOrphans() {
  if (cleaning.value || !orphans.value.length) return;
  const n = orphans.value.length;
  const size = fmtBytes(orphansTotal());
  if (!confirm(`将删除 ${n} 个残留备份目录（共 ${size}）。\n\n这些是备份中断留下的半成品，清单中无记录，删除后无法恢复。\n\n确定继续吗？`)) {
    return;
  }
  cleaning.value = true;
  store.pushLog({ time: "", level: "info", text: `>>> 清理残留备份（${n} 个）` });
  try {
    const res = await invoke("cleanOrphanBackups");
    store.pushLog({
      time: "",
      level: "info",
      text: `清理完成：删除 ${res.cleaned} 个，释放 ${fmtBytes(res.freedBytes)}`,
    });
    if (res.cleaned < n) {
      store.pushLog({
        time: "",
        level: "warn",
        text: `${n - res.cleaned} 个目录删除失败（可能正被占用），请稍后重试`,
      });
    }
  } catch (e: any) {
    store.pushLog({ time: "", level: "error", text: `清理失败: ${e?.message || e}` });
  } finally {
    cleaning.value = false;
    await scanOrphans();
  }
}

onMounted(() => {
  scanOrphans();
});

async function createBackup() {
  if (creating.value || busyId.value) return;
  creating.value = true;
  store.pushLog({ time: "", level: "info", text: ">>> 手动创建整目录备份" });
  store.resetProgress();
  const unsub = subscribeLogs("manual-backup", (_, raw) => {
    try {
      const e = JSON.parse(raw);
      store.pushLog({ time: e.time, level: e.level, text: e.text });
    } catch {}
  });
  const unsubProgress = subscribeProgress("manual-backup", (percent, label) => {
    store.setProgress(percent, label);
  });
  try {
    const manifest = await invoke("createManualBackup");
    store.pushLog({ time: "", level: "info", text: `备份完成: ${manifest.id}` });
    store.backups = await invoke("listBackups");
  } catch (e: any) {
    store.pushLog({ time: "", level: "error", text: `手动备份失败: ${e?.message || e}` });
    // 备份失败很可能留下半成品目录，立即重扫让"清理残留"按钮出现
    await scanOrphans();
  } finally {
    store.finishProgress();
    unsub();
    unsubProgress();
    creating.value = false;
  }
}

async function cancelBackup() {
  // 不再要求 creating=true：HMR 后组件状态会重置，但 store.progress.active
  // 仍反映主进程真实状态，必须允许从「看似 idle」的中断中恢复中止。
  if (cancelling.value) return;
  cancelling.value = true;
  store.pushLog({ time: "", level: "warn", text: ">>> 请求中止备份..." });
  try {
    await invoke("cancelBackup");
    store.pushLog({ time: "", level: "info", text: "已中止，未完成的备份片段已删除" });
    // 中止后刷新列表，确认半成品已被清理
    store.backups = await invoke("listBackups");
    // 被 kill 的 7z 可能来不及清理目录，重扫以便出现"清理残留"
    await scanOrphans();
  } catch (e: any) {
    store.pushLog({ time: "", level: "error", text: `中止异常: ${e?.message || e}` });
  } finally {
    store.resetProgress();
    cancelling.value = false;
    creating.value = false;
  }
}

function fmtSize(b: number): string {
  if (b > 1e9) return (b / 1e9).toFixed(2) + " GB";
  if (b > 1e6) return (b / 1e6).toFixed(1) + " MB";
  if (b > 1e3) return (b / 1e3).toFixed(1) + " KB";
  return b + " B";
}
function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}

async function restore(id: string) {
  if (busyId.value) return;
  const selected = store.backups.find(b => b.id === id);
  if (!confirm(selected?.type === "git-only" ? "此备份仅为代码回退点，不含 Python 依赖、插件或用户数据。确认还原代码？" : "还原代码与 Python 备份范围；插件、模型、输入输出和用户数据不在恢复保证内。确认继续？")) return;
  busyId.value = id;
  store.pushLog({ time: "", level: "info", text: `>>> 还原备份 ${id}` });
  store.resetProgress();
  const unsub = subscribeLogs("restore", (_, raw) => {
    try {
      const e = JSON.parse(raw);
      store.pushLog({ time: e.time, level: e.level, text: e.text });
    } catch {}
  });
  const unsubProgress = subscribeProgress("restore", (percent, label) => {
    store.setProgress(percent, label);
  });
  try {
    const res = await invoke("restoreBackup", id);
    store.showRecovery(res);
    store.pushLog({ time: "", level: res.success ? "info" : "error", text: res.message });
    await props.refresh();
  } catch (e: any) {
    store.pushLog({ time: "", level: "error", text: `异常: ${e?.message || e}` });
  } finally {
    store.finishProgress();
    unsub();
    unsubProgress();
    busyId.value = "";
  }
}

async function del(id: string) {
  await invoke("deleteBackup", id);
  // 只刷新备份清单，不触发全量探测（避免切页卡顿）
  store.backups = await invoke("listBackups");
}

// 进入页面只刷新备份清单（轻量），不触发全量 refresh
onMounted(async () => {
  try {
    store.backups = await invoke("listBackups");
  } catch {
    /* 忽略 */
  }
});
</script>

<template>
  <div class="py-6 space-y-5 w-full max-w-6xl mx-auto">
    <div class="flex items-start justify-between gap-4 flex-wrap dash-stagger" style="animation-delay: 0ms">
      <div>
        <h1 class="text-[26px] font-bold text-paper tracking-tight">
          备份与<span class="display">还原</span>
        </h1>
        <p class="text-paper-dim text-[13px] mt-1">整目录备份（含 python 依赖环境），一键回滚到任意时间点</p>
      </div>
      <div class="flex items-center gap-3 shrink-0">
        <!-- 清理残留：仅在扫描到孤儿备份时出现，放在新增备份左边 -->
        <button
          v-if="orphans.length > 0 && !store.progress.active"
          v-reveal="{ variant: 'slide-left' }"
          @click="cleanOrphans"
          :disabled="cleaning"
          class="btn-ghost h-11 px-5 text-[13px] flex items-center gap-2 !text-warn border-warn/40"
          :title="`备份中断残留的半成品目录，共 ${fmtBytes(orphansTotal())}`"
        >
          <Eraser :stroke-width="2" class="w-4 h-4" />
          {{ cleaning ? "清理中" : `清理残留 (${orphans.length})` }}
        </button>
        <button
          v-if="!store.progress.active"
          v-reveal="{ variant: 'slide-left' }"
          @click="createBackup"
          :disabled="!!busyId"
          class="btn-xform-slide btn-solid h-11 px-5 text-[13px] flex items-center gap-2"
        >
          <Plus :stroke-width="2" class="w-4 h-4" />
          手动新增备份
        </button>
        <button
          v-else
          v-reveal="{ variant: 'slide-left' }"
          @click="cancelBackup"
          :disabled="cancelling"
          class="btn-ghost h-11 px-5 text-[13px] flex items-center gap-2 !text-bad border-bad/40"
        >
          <XCircle :stroke-width="2" class="w-4 h-4" />
          {{ cancelling ? "中止中" : "中止备份" }}
        </button>
      </div>
    </div>

    <div v-if="store.backups.length === 0" class="bezel-shell dash-stagger" style="animation-delay: 50ms">
      <div class="bezel-core p-12 text-center">
        <div
          class="w-14 h-14 rounded-full bg-ok/10 border border-ok/30 flex items-center justify-center mx-auto mb-4"
        >
          <Archive :stroke-width="1.25" class="w-6 h-6 text-ok" />
        </div>
        <p class="text-paper font-medium text-[15px]">暂无备份</p>
        <p class="text-paper-faint text-[12px] mt-1.5">点击右上角「手动新增备份」即可立即创建</p>
      </div>
    </div>

    <div v-else class="grid grid-cols-1 md:grid-cols-2 gap-4">
      <div v-for="(b, i) in store.backups" :key="b.id" class="bezel-shell dash-stagger" :style="{ animationDelay: (50 + i * 50) + 'ms' }">
        <div class="bezel-core p-6 space-y-4">
          <div class="flex items-center justify-between">
            <span class="text-paper font-mono text-[15px] font-semibold">{{ b.comfyuiTag }}</span>
            <span class="eyebrow">
              {{ b.type === "full" ? "整目录" : "轻量" }}
            </span>
          </div>
          <div class="text-[12px] text-paper-dim flex items-center gap-2">
            <Clock :stroke-width="1.5" class="w-3.5 h-3.5 text-paper-faint" />
            {{ fmtTime(b.createdAt) }}
          </div>
          <div class="text-[12px] text-paper-faint font-mono">
            torch {{ b.torchVersion }} · {{ fmtSize(b.sizeBytes) }}
          </div>
          <div class="flex items-center gap-2 pt-1">
            <button
              v-reveal="{ variant: 'slide-left' }"
              @click="restore(b.id)"
              :disabled="!!busyId"
              class="btn-xform-slide btn-solid flex-1 h-11 text-[13px]"
            >
              <RotateCcw :stroke-width="2" class="w-3.5 h-3.5" />
              {{ busyId === b.id ? "还原中" : "还原" }}
            </button>
            <button
              v-reveal="{ variant: 'slide-left' }"
              @click="del(b.id)"
              :disabled="!!busyId"
              class="btn-ghost !text-bad w-11 h-11 px-0 flex items-center justify-center"
            >
              <Trash2 :stroke-width="1.5" class="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
    </div>

    <div class="h-[300px] dash-stagger" style="animation-delay: 100ms">
      <LogPanel />
    </div>
  </div>
</template>
