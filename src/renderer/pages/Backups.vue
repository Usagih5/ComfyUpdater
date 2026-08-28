<script setup lang="ts">
import { ref, onMounted } from "vue";
import { store } from "../store";
import LogPanel from "../components/LogPanel.vue";
import { invoke, subscribeLogs, subscribeProgress } from "../composables/useApi";
import { Archive, RotateCcw, Trash2, Clock, ArrowUpRight, Plus, XCircle } from "lucide-vue-next";

const props = defineProps<{ refresh: () => void }>();
const busyId = ref<string>("");
const creating = ref(false);
const cancelling = ref(false);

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
  } finally {
    store.finishProgress();
    unsub();
    unsubProgress();
    creating.value = false;
  }
}

async function cancelBackup() {
  if (!creating.value || cancelling.value) return;
  cancelling.value = true;
  store.pushLog({ time: "", level: "warn", text: ">>> 请求中止备份..." });
  try {
    await invoke("cancelBackup");
    store.pushLog({ time: "", level: "info", text: "已中止，未完成的备份片段已删除" });
    // 中止后刷新列表，确认半成品已被清理
    store.backups = await invoke("listBackups");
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
      <button
        v-if="!creating"
        v-reveal="{ variant: 'slide-left' }"
        @click="createBackup"
        class="btn-solid h-11 px-5 text-[13px] flex items-center gap-2"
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
              class="btn-solid flex-1 h-11 text-[13px]"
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

    <div class="h-[220px] dash-stagger" style="animation-delay: 100ms">
      <LogPanel />
    </div>
  </div>
</template>
