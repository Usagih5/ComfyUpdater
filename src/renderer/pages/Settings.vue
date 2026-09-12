<script setup lang="ts">
import { ref, onMounted } from "vue";
import { store } from "../store";
import { invoke } from "../composables/useApi";
import { FolderOpen, Save, CheckCircle2, AlertTriangle, Cpu, Search, Monitor, Check } from "lucide-vue-next";

const props = defineProps<{ refresh: () => void }>();
const rootDir = ref(store.settings.rootDir);
const proxyHost = ref(store.settings.proxyHost);
const proxyPort = ref(store.settings.proxyPort);
const windowWidth = ref(store.settings.windowWidth);
const windowHeight = ref(store.settings.windowHeight);
const saved = ref(false);
const searching = ref(false);
const searchResults = ref<string[]>([]);

async function save() {
  saved.value = false;
  try {
    await invoke("setSettings", {
      ...store.settings,
      rootDir: rootDir.value.trim(),
      proxyHost: proxyHost.value.trim(),
      proxyPort: proxyPort.value.trim(),
      windowWidth: Number(windowWidth.value),
      windowHeight: Number(windowHeight.value),
    });
    store.settings = await invoke("getSettings");
    await invoke("applyWindowSize", store.settings.windowWidth, store.settings.windowHeight);
    saved.value = true;
    setTimeout(() => (saved.value = false), 2000);
    await props.refresh();
  } catch (e: any) {
    store.pushLog({ time: "", level: "error", text: `保存设置失败: ${e?.message || e}` });
    alert(`保存设置失败: ${e?.message || e}`);
  }
}

async function autoSearch() {
  searching.value = true;
  searchResults.value = [];
  try {
    const paths = (await invoke("searchComfyUIPaths")) as string[];
    searchResults.value = paths;
    if (paths.length === 1) {
      rootDir.value = paths[0];
    }
  } catch (e: any) {
    store.pushLog({ time: "", level: "error", text: `自动搜寻失败: ${e?.message || e}` });
  } finally {
    searching.value = false;
  }
}

function selectPath(p: string) {
  rootDir.value = p;
  searchResults.value = [];
}

onMounted(() => {
  rootDir.value = store.settings.rootDir;
  proxyHost.value = store.settings.proxyHost;
  proxyPort.value = store.settings.proxyPort;
  windowWidth.value = store.settings.windowWidth;
  windowHeight.value = store.settings.windowHeight;
});
</script>

<template>
  <div class="py-6 space-y-5 w-full max-w-6xl mx-auto">
    <div class="dash-stagger" style="animation-delay: 0ms">
      <h1 class="text-[26px] font-bold text-paper tracking-tight">
        设<span class="display">置</span>
      </h1>
      <p class="text-paper-dim text-[13px] mt-1">配置 ComfyUI 目录与代理，下方显示环境自检结果</p>
    </div>

    <!-- 目录 -->
    <div class="bezel-shell dash-stagger" style="animation-delay: 50ms">
      <div class="bezel-core p-6 space-y-3">
        <div class="flex items-center justify-between">
          <label class="text-[11px] uppercase tracking-[0.18em] text-paper-faint">ComfyUI 根目录</label>
          <button
            v-reveal="{ variant: 'slide-left' }"
            @click="autoSearch"
            :disabled="searching"
            class="btn-ghost h-7 px-3 text-[11px] flex items-center gap-1.5"
          >
            <Search :stroke-width="1.5" class="w-3.5 h-3.5" :class="searching && 'animate-spin'" />
            {{ searching ? "搜寻中" : "自动搜寻" }}
          </button>
        </div>
        <div class="relative">
          <FolderOpen
            :stroke-width="1.5"
            class="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-paper"
          />
          <input
            v-model="rootDir"
            class="input-floria !pl-10 font-mono"
          />
        </div>
        <p class="text-[11px] text-paper-faint">应包含 python_embeded、ComfyUI、update 子目录</p>

        <!-- 搜索结果 -->
        <div v-if="searchResults.length" class="space-y-2 pt-1">
          <p class="text-[11px] text-paper-dim">检测到以下 ComfyUI 目录，点击即可填入：</p>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="p in searchResults"
              :key="p"
              @click="selectPath(p)"
              class="btn-ghost h-8 px-3 text-[11px] flex items-center gap-1.5 max-w-full"
              :title="p"
            >
              <Check class="icon-emph w-3 h-3 text-ok" />
              <span class="truncate max-w-[280px] font-mono">{{ p }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- 代理 -->
    <div class="bezel-shell dash-stagger" style="animation-delay: 100ms">
      <div class="bezel-core p-6 space-y-4">
        <label class="text-[11px] uppercase tracking-[0.18em] text-paper-faint"
          >代理（用于访问 GitHub）</label
        >
        <div class="flex gap-3">
          <input
            v-model="proxyHost"
            placeholder="127.0.0.1"
            class="flex-1 input-floria font-mono"
          />
          <span class="flex items-center text-paper-faint">:</span>
          <input
            v-model="proxyPort"
            placeholder="7897"
            class="w-28 input-floria font-mono"
          />
        </div>
        <p class="text-[11px] text-paper-faint">Clash 或同类工具本地端口，更新前需保持运行</p>
      </div>
    </div>

    <!-- 窗口尺寸 -->
    <div class="bezel-shell dash-stagger" style="animation-delay: 150ms">
      <div class="bezel-core p-6 space-y-4">
        <div class="flex items-center gap-2 text-paper-faint">
          <Monitor :stroke-width="1.5" class="w-4 h-4 text-paper" />
          <label class="text-[11px] uppercase tracking-[0.18em]">窗口尺寸</label>
        </div>
        <div class="flex items-center gap-3">
          <div class="flex-1">
            <label class="text-[10px] uppercase tracking-widest text-paper-faint block mb-1.5">宽</label>
            <input
              v-model.number="windowWidth"
              type="number"
              min="960"
              class="input-floria font-mono"
            />
          </div>
          <span class="text-paper-faint pt-5">×</span>
          <div class="flex-1">
            <label class="text-[10px] uppercase tracking-widest text-paper-faint block mb-1.5">高</label>
            <input
              v-model.number="windowHeight"
              type="number"
              min="640"
              class="input-floria font-mono"
            />
          </div>
        </div>
        <p class="text-[11px] text-paper-faint">保存后立即生效，最小 960×640</p>
      </div>
    </div>

    <!-- 环境自检 -->
    <div class="bezel-shell dash-stagger" style="animation-delay: 200ms">
      <div class="bezel-core p-6 space-y-3">
        <label class="text-[11px] uppercase tracking-[0.18em] text-paper-faint">环境自检</label>
        <div v-if="store.detect" class="space-y-2.5 text-[13px]">
          <div class="flex items-center gap-2.5" :class="store.detect.hasPython ? 'text-ok' : 'text-bad'">
            <component
              :is="store.detect.hasPython ? CheckCircle2 : AlertTriangle"
              :stroke-width="1.75"
              class="w-4 h-4"
            />
            python_embeded：{{ store.detect.hasPython ? store.detect.pythonVersion : "缺失" }}
          </div>
          <div
            class="flex items-center gap-2.5"
            :class="store.detect.hasGitRepo ? 'text-ok' : 'text-bad'"
          >
            <component
              :is="store.detect.hasGitRepo ? CheckCircle2 : AlertTriangle"
              :stroke-width="1.75"
              class="w-4 h-4"
            />
            ComfyUI git 仓库：{{ store.detect.hasGitRepo ? "正常" : "缺失" }}
          </div>
          <div
            class="flex items-center gap-2.5"
            :class="store.detect.hasUpdateScripts ? 'text-ok' : 'text-bad'"
          >
            <component
              :is="store.detect.hasUpdateScripts ? CheckCircle2 : AlertTriangle"
              :stroke-width="1.75"
              class="w-4 h-4"
            />
            update 脚本：{{ store.detect.hasUpdateScripts ? "存在" : "缺失" }}
          </div>
          <div class="flex items-center gap-2.5 text-paper-dim">
            <Cpu :stroke-width="1.75" class="w-4 h-4 text-paper-dim" />
            torch：{{ store.detect.torchVersion || "未知" }}
          </div>
        </div>
        <p v-else class="text-paper-faint text-[13px]">尚未检测</p>
      </div>
    </div>

    <div class="flex justify-center">
      <button
        @click="save"
        class="btn-solid h-12 px-8 text-[14px] btn-xform-slide"
      >
        <Save :stroke-width="2" class="w-4 h-4" />
        {{ saved ? "已保存" : "保存设置" }}
      </button>
    </div>
  </div>
</template>
