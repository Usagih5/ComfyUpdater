<script setup lang="ts">
import { store } from "../store";
import { Play, ArrowUpRight } from "lucide-vue-next";
import { invoke } from "../composables/useApi";

function launchGPU() {
  invoke("launch", "gpu");
}
</script>

<template>
  <div class="px-4 sm:px-6 pt-3">
    <div
      class="max-w-6xl mx-auto flex items-center gap-4 text-[12px] overflow-x-auto"
    >
      <div class="flex items-center gap-2 shrink-0">
        <span class="text-paper-faint">当前版本</span>
        <span
          class="tag-pill font-medium px-2.5 py-0.5 rounded-full border backdrop-blur-sm font-mono text-[11px]"
          :title="store.status?.currentCommit ? `commit ${store.status.currentCommit.slice(0, 12)}` : ''"
        >
          {{ store.status?.currentTag || (store.status?.currentCommit ? store.status.currentCommit.slice(0, 7) : "未检测") }}
        </span>
      </div>

      <span class="hidden sm:block w-px h-4 bg-black/10 dark:bg-white/10"></span>

      <div class="flex items-center gap-2 shrink-0">
        <span class="text-paper-faint">torch</span>
        <span class="text-paper-dim font-mono">{{ store.status?.torchVersion || "—" }}</span>
      </div>

      <span class="hidden sm:block w-px h-4 bg-black/10 dark:bg-white/10"></span>


      <div class="flex items-center gap-2 shrink-0 min-w-0">
        <span class="text-paper-faint shrink-0">目录</span>
        <span class="text-paper-dim font-mono truncate max-w-[200px]">{{ store.settings.rootDir }}</span>
      </div>

      <button
        @click="launchGPU"
        class="btn-solid group ml-auto shrink-0 h-9 px-5 text-[12px]"
      >
        <Play :stroke-width="1.75" class="w-3.5 h-3.5" />
        启动 ComfyUI
        <ArrowUpRight :stroke-width="2" class="w-3 h-3 transition-transform duration-300 ease-spring group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
      </button>
    </div>
  </div>
</template>
