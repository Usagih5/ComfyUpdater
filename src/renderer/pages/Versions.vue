<script setup lang="ts">
import { ref, onMounted, computed, onUnmounted, nextTick, watch } from "vue";
import { store } from "../store";
import type { VersionInfo } from "../../shared/types";
import LogPanel from "../components/LogPanel.vue";
import ProgressBar from "../components/ProgressBar.vue";
import { invoke, subscribeLogs, subscribeProgress, onVersionSize } from "../composables/useApi";
import { Search, GitCommit, Star, Check, ArrowUpRight, RefreshCw, AlertTriangle, GitBranch, ChevronDown } from "lucide-vue-next";

const props = defineProps<{ refresh: () => void }>();
const search = ref("");
const selected = ref<string>("");
const withDeps = ref(true);
const fullBackup = ref(true);
const steps = ["整目录备份", "依赖快照", "切换版本", "更新依赖"];
const currentStep = ref(-1);
const unsub = ref<() => void>();
const unsubProgress = ref<() => void>();
const versionDropdownOpen = ref(false);
const versionDropdownRef = ref<HTMLElement | null>(null);
const versionListRef = ref<HTMLElement | null>(null);
const versionItemRefs = ref<Record<string, HTMLElement | null>>({});
const dropdownListRef = ref<HTMLElement | null>(null);
const dropdownItemRefs = ref<Record<string, HTMLElement | null>>({});
const highlightY = ref(0);
const highlightH = ref(0);
const highlightReady = ref(false);

const hasGitRepo = computed(() => !!store.detect?.hasGitRepo);
const selectedVersionLabel = computed(() => {
  const v = store.versions.find((x) => x.tag === selected.value);
  if (!v) return selected.value || "选择目标版本";
  return `${v.tag}${v.isCurrent ? " (当前)" : ""}${v.isStable ? " · 稳定" : ""}`;
});

function setItemRef(tag: string, el: any) {
  if (el) versionItemRefs.value[tag] = el as HTMLElement;
  else delete versionItemRefs.value[tag];
}
function setDropdownItemRef(tag: string, el: any) {
  if (el) dropdownItemRefs.value[tag] = el as HTMLElement;
  else delete dropdownItemRefs.value[tag];
}
function scrollDropdownToSelected() {
  const el = selected.value ? dropdownItemRefs.value[selected.value] : null;
  const container = dropdownListRef.value;
  if (!el || !container) return;
  const cRect = container.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  const offset = elRect.top - cRect.top;
  // 如果已在可视区内（无需滚动），直接返回；否则居中显示
  if (offset >= 0 && offset + elRect.height <= container.clientHeight) {
    container.scrollTop = container.scrollTop;
    return;
  }
  const target = container.scrollTop + offset - (container.clientHeight - elRect.height) / 2;
  // 使用 instant 滚动，确保打开弹窗时立刻到位，不被后续动画干扰
  container.scrollTo({ top: Math.max(0, target), behavior: "auto" });
}
function updateHighlight() {
  const el = selected.value ? versionItemRefs.value[selected.value] : null;
  const container = versionListRef.value;
  if (!el || !container) {
    highlightReady.value = false;
    return;
  }
  const elRect = el.getBoundingClientRect();
  const cRect = container.getBoundingClientRect();
  highlightY.value = elRect.top - cRect.top + container.scrollTop;
  highlightH.value = elRect.height;
  highlightReady.value = true;
}
function scrollSelectedIntoView() {
  const el = selected.value ? versionItemRefs.value[selected.value] : null;
  const container = versionListRef.value;
  if (!el || !container) return;
  // 计算目标 scrollTop，让选中项居于容器可视区中央
  const cRect = container.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  const target = container.scrollTop + (elRect.top - cRect.top) - (container.clientHeight - elRect.height) / 2;
  container.scrollTo({
    top: Math.max(0, target),
    behavior: "smooth"
  });
}

function toggleVersionDropdown() {
  versionDropdownOpen.value = !versionDropdownOpen.value;
  // 打开时滚动到当前选中版本，等 Transition enter 完成
  if (versionDropdownOpen.value) {
    nextTick(() => nextTick(() => scrollDropdownToSelected()));
  }
}
function selectVersion(tag: string) {
  selected.value = tag;
  versionDropdownOpen.value = false;
}
function onClickOutside(e: MouseEvent) {
  if (versionDropdownRef.value && !versionDropdownRef.value.contains(e.target as Node)) {
    versionDropdownOpen.value = false;
  }
}
onMounted(() => {
  document.addEventListener("click", onClickOutside);
  sizeUnsub = onVersionSize((tag, bytes) => {
    const v = store.versions.find((x) => x.tag === tag);
    if (v && !v.sizeBytes) v.sizeBytes = bytes;
  });
});
onUnmounted(() => {
  document.removeEventListener("click", onClickOutside);
  sizeUnsub?.();
  unsubProgress.value?.();
  store.resetProgress();
});

watch(
  () => selected.value,
  () => {
    // 使用 flush: 'post' + 双重 nextTick 确保 TransitionGroup 的 ref 绑定 + class 更新都已完成
    nextTick(() => {
      nextTick(() => {
        updateHighlight();
        scrollSelectedIntoView();
        // 兜底：若 scrollIntoView 在动画过程中被抵消，最后再补一次
        setTimeout(() => {
          updateHighlight();
          scrollSelectedIntoView();
        }, 350);
      });
    });
  },
  { flush: "post" }
);

function fmtDate(iso?: string): string {
  if (!iso) return "";
  try { return iso.slice(0, 10); } catch { return iso; }
}
function fmtSize(b?: number): string {
  if (!b) return "-";
  if (b > 1e9) return (b / 1e9).toFixed(1) + "GB";
  if (b > 1e6) return (b / 1e6).toFixed(1) + "MB";
  if (b > 1e3) return (b / 1e3).toFixed(1) + "KB";
  return b + "B";
}
function versionMeta(v: VersionInfo): string {
  return `${fmtDate(v.publishedAt)} [${fmtSize(v.sizeBytes)}-${v.commit || "xxxxxxx"}]`;
}

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  return store.versions.filter((v) => !q || v.tag.toLowerCase().includes(q));
});

watch(
  () => filtered.value.length,
  () => {
    nextTick(updateHighlight);
  }
);
watch(
  () => store.busy,
  () => {
    nextTick(updateHighlight);
  }
);

let sizeUnsub: (() => void) | null = null;

async function loadVersions(doFetch: boolean) {
  store.busy = true;
  currentStep.value = -1;
  unsub.value?.();
  unsubProgress.value?.();
  unsubProgress.value = subscribeProgress("update", (percent, label) => {
    store.setProgress(percent, label);
  });
  unsub.value = subscribeLogs("update", (level, raw) => {
    try {
      const entry = JSON.parse(raw);
      store.pushLog({ time: entry.time, level: entry.level, text: entry.text });
    } catch {
      /* ignore */
    }
  });
  try {
    store.versions = await invoke("getVersions", doFetch);
    if (!selected.value && store.versions.length) {
      const stable = store.versions.find((v) => v.isStable && !v.isCurrent);
      selected.value = stable?.tag || store.versions[0]?.tag || "";
    }
  } catch (e: any) {
    store.pushLog({ time: "", level: "error", text: `版本列表失败: ${e?.message || e}` });
  } finally {
    store.busy = false;
  }
}

async function initRepo() {
  if (store.busy) return;
  store.busy = true;
  store.pushLog({ time: "", level: "info", text: ">>> 初始化本地 git 仓库..." });
  const unsub = subscribeLogs("init-git", (_, raw) => {
    try {
      const e = JSON.parse(raw);
      store.pushLog({ time: e.time, level: e.level, text: e.text });
    } catch {}
  });
  try {
    const res = await invoke("initGitRepo");
    store.pushLog({
      time: "",
      level: res.success ? "info" : "error",
      text: res.success ? "初始化完成，正在刷新版本列表..." : `初始化失败: ${res.message}`,
    });
    if (res.success) {
      await props.refresh();
      await loadVersions(true);
    }
  } catch (e: any) {
    store.pushLog({ time: "", level: "error", text: `异常: ${e?.message || e}` });
  } finally {
    unsub();
    store.busy = false;
  }
}

async function doUpdate() {
  if (!selected.value || store.busy) return;
  store.busy = true;
  currentStep.value = 0;
  store.resetProgress();
  store.pushLog({
    time: "",
    level: "info",
    text: `>>> 升级到 ${selected.value} (依赖:${withDeps.value ? "是" : "否"} 备份:${fullBackup.value ? "是" : "否"})`,
  });
  try {
    const res = await invoke("update", {
      target: selected.value,
      withDeps: withDeps.value,
      fullBackup: fullBackup.value,
    });
    currentStep.value = steps.length;
    store.pushLog({
      time: "",
      level: res.success ? "info" : "error",
      text: res.success ? "操作成功" : `操作失败: ${res.message}`,
    });
    await props.refresh();
  } catch (e: any) {
    store.pushLog({ time: "", level: "error", text: `异常: ${e?.message || e}` });
  } finally {
    store.finishProgress();
    store.busy = false;
  }
}

onMounted(async () => {
  await loadVersions(true);
  // 等所有入场动画（含 12*24ms 的 transitionDelay）结束后再放置高亮条
  // +0ms、288ms 之后动画本身 0.3s ≈ 600ms 内完成
  setTimeout(() => {
    updateHighlight();
    scrollSelectedIntoView();
  }, 700);
  window.addEventListener("resize", updateHighlight);
});
onUnmounted(() => {
  window.removeEventListener("resize", updateHighlight);
});
</script>

<template>
  <div class="py-6 space-y-5 w-full max-w-6xl mx-auto page-self-fade">
  <div class="flex items-center justify-between gap-4 flex-wrap">
    <div v-reveal="{ y: 16 }" class="flex items-end gap-4 flex-wrap">
      <div>
        <h1 class="text-[26px] font-bold text-paper tracking-tight">
          版本<span class="display">升级</span>
        </h1>
        <p class="text-paper-dim text-[13px] mt-1">选择目标版本，升级前自动备份</p>
      </div>
      <!-- 当前所在版本（floria 徽章原版样式） -->
      <div
        class="eyebrow !text-[11px] gap-2 mb-0.5"
        :title="store.status?.currentCommit ? `commit ${store.status.currentCommit.slice(0, 12)}` : ''"
      >
        <GitCommit :stroke-width="1.5" class="w-3.5 h-3.5 opacity-70 shrink-0" />
        <span class="opacity-60 shrink-0">当前所在</span>
        <span class="font-mono normal-case tracking-normal">
          {{ store.status?.currentTag || (store.status?.currentCommit ? store.status.currentCommit.slice(0, 7) : "—") }}
        </span>
      </div>
    </div>
      <button
        @click="loadVersions(true)"
        :disabled="store.busy || !hasGitRepo"
        class="btn-xform-slide btn-ghost pill h-11 px-6 flex items-center gap-2 text-[13px]"
      >
        <RefreshCw :stroke-width="1.5" class="w-4 h-4" :class="store.busy && 'animate-spin'" />
        刷新版本列表
      </button>
    </div>

    <!-- 无 git 仓库提示 -->
    <div v-if="!hasGitRepo" class="bezel-shell border-warn/30 bg-warn/5" v-reveal="{ y: 16 }">
      <div class="bezel-core p-5 flex items-start justify-between gap-4 flex-wrap">
        <div class="flex items-start gap-3 min-w-0">
          <AlertTriangle :stroke-width="1.5" class="w-5 h-5 text-warn shrink-0 mt-0.5" />
          <div>
            <div class="text-paper font-medium text-[14px]">当前不是 git 仓库安装，版本切换不可用</div>
            <p class="text-paper-dim text-[12.5px] mt-1 leading-relaxed">
              官方 zip 便携版默认不含 .git 目录。点击下方按钮即可原地初始化 git 仓库并拉取官方 tag，之后即可自由切换版本、自动备份还原。
            </p>
            <p class="text-paper-faint text-[11.5px] mt-2 font-mono break-all">
              根目录: {{ store.settings.rootDir }}<br />
              探测 .git: {{ store.settings.rootDir }}/ComfyUI/.git
            </p>
          </div>
        </div>
        <button
          @click="initRepo"
          :disabled="store.busy"
          class="btn-xform-slide btn-solid h-10 px-4 text-[12.5px] flex items-center gap-2 shrink-0"
        >
          <GitBranch :stroke-width="2" class="w-4 h-4" />
          {{ store.busy ? "初始化中" : "初始化 Git 仓库" }}
        </button>
      </div>
    </div>

    <!-- 诊断信息（git 路径 / origin 仓库） -->
    <div v-if="store.detect?.issues?.length" class="bezel-shell" v-reveal="{ y: 16 }">
      <div class="bezel-core p-4">
        <div class="text-[11px] uppercase tracking-[0.18em] text-paper-faint mb-2">诊断信息</div>
        <ul class="space-y-1">
          <li
            v-for="(iss, i) in store.detect.issues"
            :key="i"
            class="text-[12px] font-mono text-paper-dim break-all"
          >{{ iss }}</li>
        </ul>
      </div>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-5 gap-4">
      <!-- 配置卡（宽 2） -->
      <div class="bezel-shell lg:col-span-2" v-reveal="{ y: 24 }">
        <div class="bezel-core p-6 space-y-5">
          <div>
            <div class="text-[11px] uppercase tracking-[0.18em] text-paper-faint mb-2">目标版本</div>
            <div ref="versionDropdownRef" class="relative">
              <button
                @click.stop="toggleVersionDropdown"
                :disabled="!hasGitRepo"
                class="version-select-trigger w-full"
                :class="{ 'version-select-open': versionDropdownOpen }"
              >
                <span class="truncate">{{ selectedVersionLabel }}</span>
                <ChevronDown
                  :stroke-width="1.5"
                  class="w-4 h-4 text-paper-dim shrink-0 transition-transform duration-300"
                  :class="versionDropdownOpen ? 'rotate-180' : ''"
                />
              </button>
              <Transition name="dropdown">
                <div v-if="versionDropdownOpen" class="version-select-dropdown">
                  <div ref="dropdownListRef" class="max-h-[240px] overflow-y-auto py-1 no-scrollbar min-w-0">
                    <button
                      v-for="v in filtered"
                      :key="v.tag"
                      :ref="(el) => setDropdownItemRef(v.tag, el)"
                      @click.stop="selectVersion(v.tag)"
                      class="version-select-option w-full"
                      :class="selected === v.tag ? 'version-select-active' : 'version-select-idle'"
                    >
                      <div class="flex flex-col items-start min-w-0 w-full overflow-hidden">
                        <div class="flex items-center gap-2 w-full min-w-0">
                          <GitCommit :stroke-width="1.5" class="w-3.5 h-3.5 text-paper shrink-0" />
                          <span class="font-mono text-[13px] truncate min-w-0">{{ v.tag }}</span>
                          <span v-if="v.isStable" class="text-[10px] uppercase tracking-widest text-ok font-semibold shrink-0">稳定</span>
                          <span v-if="v.tag === 'master'" class="text-[10px] uppercase tracking-widest text-warn font-semibold shrink-0">开发</span>
                        </div>
                        <div class="text-[10px] text-paper-faint/60 font-mono mt-0.5 truncate w-full min-w-0 text-left">{{ versionMeta(v) }}</div>
                      </div>
                      <Check v-if="selected === v.tag" class="icon-emph w-3.5 h-3.5 text-ok shrink-0 self-center" />
                    </button>
                    <p v-if="filtered.length === 0" class="text-paper-faint text-center py-4 text-[12px]">
                      无匹配版本
                    </p>
                  </div>
                </div>
              </Transition>
            </div>
          </div>

          <div class="space-y-3">
            <label class="flex items-center gap-3 text-[13px] text-paper-dim cursor-pointer group">
              <span
                class="w-5 h-5 rounded-full flex items-center justify-center border transition-all duration-300"
                :class="withDeps ? 'bg-paper border-transparent' : 'check-idle'"
              >
                <Check v-if="withDeps" class="icon-emph w-3 h-3 text-void" />
              </span>
              <input type="checkbox" v-model="withDeps" class="hidden" />
              同时更新 Python 依赖
            </label>
            <label class="flex items-center gap-3 text-[13px] text-paper-dim cursor-pointer group">
              <span
                class="w-5 h-5 rounded-full flex items-center justify-center border transition-all duration-300"
                :class="fullBackup ? 'bg-paper border-transparent' : 'check-idle'"
              >
                <Check v-if="fullBackup" class="icon-emph w-3 h-3 text-void" />
              </span>
              <input type="checkbox" v-model="fullBackup" class="hidden" />
              升级前整目录备份（推荐）
            </label>
          </div>

          <div class="pt-1">
            <ProgressBar :steps="steps" :current="currentStep" />
          </div>

          <button
            @click="doUpdate"
            :disabled="store.busy || !selected || !hasGitRepo"
            class="btn-xform-slide btn-solid w-full h-12 text-[14px]"
          >
            <Check class="icon-emph w-4 h-4" />
            {{ store.busy ? "执行中" : "开始升级" }}
          </button>
        </div>
      </div>

      <!-- 版本列表卡（宽 3） -->
      <div class="bezel-shell lg:col-span-3" v-reveal="{ y: 24, delay: 100 }">
        <div class="bezel-core p-6">
          <div class="relative w-full mb-4">
            <Search
              :stroke-width="1.5"
              class="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-paper"
            />
            <input
              v-model="search"
              placeholder="搜索版本号"
              class="input-floria w-full !pl-10 !py-2.5"
            />
          </div>

          <div
            ref="versionListRef"
            class="relative max-h-[340px] overflow-y-auto pr-1 no-scrollbar"
          >
            <!-- 浮动选中指示器（高亮条平移到当前选中项） -->
            <div
              class="version-highlight"
              :class="{ 'is-ready': highlightReady }"
              :style="{
                transform: `translate3d(0, ${highlightY}px, 0)`,
                height: highlightH + 'px'
              }"
              aria-hidden="true"
            ></div>
            <TransitionGroup
              tag="div"
              name="version-list"
              class="space-y-2 relative"
            >
              <button
                v-for="(v, i) in filtered"
                :key="v.tag"
                :ref="(el) => setItemRef(v.tag, el)"
                :style="{ transitionDelay: store.busy ? `${Math.min(i, 12) * 24}ms` : '0ms' }"
                @click="selected = v.tag"
                class="w-full flex items-center justify-between gap-3 px-4 py-3 rounded-2xl text-left transition-colors duration-200 cursor-pointer border version-item"
                :class="selected === v.tag ? 'version-selected' : 'version-idle'"
              >
                <div class="flex items-center gap-3 min-w-0">
                  <GitCommit :stroke-width="1.5" class="w-4 h-4 text-paper shrink-0" />
                  <span class="text-[14px] text-paper font-medium font-mono truncate">{{ v.tag }}</span>
                  <span v-if="v.isStable" class="text-[10px] uppercase tracking-widest text-ok font-semibold shrink-0">稳定</span>
                  <span v-if="v.tag === 'master'" class="text-[10px] uppercase tracking-widest text-warn font-semibold shrink-0">开发</span>
                </div>
                <div class="flex items-center gap-3 shrink-0">
                  <span class="text-[11px] text-paper-faint/70 font-mono whitespace-nowrap">{{ versionMeta(v) }}</span>
                  <span v-if="v.isCurrent" class="text-[11px] text-ok flex items-center gap-1 shrink-0">
                    <Star class="icon-emph w-3 h-3" /> 当前
                  </span>
                </div>
              </button>
            <p
              v-if="filtered.length === 0"
              key="empty"
              class="text-paper-faint text-center py-6 text-[13px]"
            >
              无匹配版本
            </p>
          </TransitionGroup>
          </div>
        </div>
      </div>
    </div>

    <div class="h-[240px] dash-stagger" style="animation-delay: 250ms">
      <LogPanel />
    </div>
  </div>
</template>

<style scoped>
/* 隐藏滚动条 */
.no-scrollbar::-webkit-scrollbar {
  display: none;
}
.no-scrollbar {
  -ms-overflow-style: none;
  scrollbar-width: none;
}

/* 自定义版本选择下拉（毛玻璃 + 右边版本列表同款） */
.version-select-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  width: 100%;
  height: 2.75rem;
  padding: 0 1rem;
  border-radius: 9999px;
  font-size: 13px;
  color: rgb(var(--c-paper) / 0.85);
  background: rgb(var(--c-void) / 0.25);
  border: 1px solid rgb(var(--c-paper) / 0.18);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  transition: border-color 0.3s cubic-bezier(0.16, 1, 0.3, 1),
    background-color 0.3s cubic-bezier(0.16, 1, 0.3, 1);
}
.version-select-trigger:hover:not(:disabled) {
  background: rgb(var(--c-paper) / 0.04);
  border-color: rgb(var(--c-paper) / 0.3);
}
.version-select-trigger:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.version-select-open {
  border-color: rgb(var(--accent) / 0.5);
  background: rgb(var(--c-void) / 0.4);
}

.version-select-dropdown {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  right: 0;
  width: 100%;
  z-index: 50;
  border-radius: 16px;
  background: rgb(var(--c-void) / 0.85);
  border: 1px solid rgb(var(--c-paper) / 0.12);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  box-shadow: 0 24px 50px -16px rgba(0, 0, 0, 0.6);
  overflow: hidden;
  padding: 4px 6px;
}

.version-select-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  min-width: 0;
  padding: 11px 16px;
  margin: 2px 0;
  border-radius: 14px;
  text-align: left;
  color: rgb(var(--c-paper) / 0.75);
  transition: background-color 0.2s ease, color 0.2s ease;
}
.version-select-option:hover {
  background: rgb(var(--c-paper) / 0.06);
  color: rgb(var(--c-paper) / 0.95);
}
.version-select-active {
  background: rgb(var(--c-paper) / 0.12);
  color: rgb(var(--c-paper) / 0.95);
  border: 1px solid rgb(var(--c-paper) / 0.2);
}
.version-select-idle {
  border: 1px solid transparent;
}

/* 浅色主题下版本选择下拉增强可读性 */
:root.light .version-select-trigger {
  background: rgba(0, 0, 0, 0.06);
  border-color: rgba(0, 0, 0, 0.2);
  color: rgb(var(--c-paper));
}
:root.light .version-select-trigger:hover:not(:disabled) {
  background: rgba(0, 0, 0, 0.09);
  border-color: rgba(0, 0, 0, 0.3);
}
:root.light .version-select-open {
  background: rgba(0, 0, 0, 0.09);
  border-color: rgb(var(--c-paper) / 0.35);
}
:root.light .version-select-dropdown {
  background: rgb(var(--c-ink-900));
  border-color: rgba(0, 0, 0, 0.12);
  box-shadow: 0 24px 50px -16px rgba(0, 0, 0, 0.2);
}
:root.light .version-select-option {
  color: rgb(var(--c-paper) / 0.75);
}
:root.light .version-select-option:hover {
  background: rgba(0, 0, 0, 0.05);
  color: rgb(var(--c-paper));
}
:root.light .version-select-active {
  background: rgba(0, 0, 0, 0.1);
  border-color: rgba(0, 0, 0, 0.22);
  color: rgb(var(--c-paper));
}

.dropdown-enter-active,
.dropdown-leave-active {
  transition: opacity 0.2s ease, transform 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}
.dropdown-enter-from,
.dropdown-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}

/* 版本列表项进入动画（首页 v-reveal 同款缓动，错峰淡入避免闪烁） */
.version-item {
  opacity: 0;
  animation: reveal-slide-left 0.5s cubic-bezier(0.34, 1.56, 0.5, 1) both;
}
/* 列表项从上到下依次铺开：每项延迟 50ms，按 nth-child 顺序 */
.version-item:nth-child(1)  { animation-delay: 0.04s; }
.version-item:nth-child(2)  { animation-delay: 0.09s; }
.version-item:nth-child(3)  { animation-delay: 0.14s; }
.version-item:nth-child(4)  { animation-delay: 0.19s; }
.version-item:nth-child(5)  { animation-delay: 0.24s; }
.version-item:nth-child(6)  { animation-delay: 0.29s; }
.version-item:nth-child(7)  { animation-delay: 0.34s; }
.version-item:nth-child(8)  { animation-delay: 0.39s; }
.version-item:nth-child(9)  { animation-delay: 0.44s; }
.version-item:nth-child(10) { animation-delay: 0.49s; }
.version-list-enter-active,
.version-list-leave-active {
  transition: opacity 0.3s ease, transform 0.3s cubic-bezier(0.16, 1, 0.3, 1);
}
.version-list-enter-from,
.version-list-leave-to {
  opacity: 0;
  transform: translateY(10px);
}
.version-list-leave-active {
  position: absolute;
  width: calc(100% - 0.25rem);
}
</style>
