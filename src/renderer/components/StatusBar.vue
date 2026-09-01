<script setup lang="ts">
import { store } from "../store";
import { Play, ArrowUpRight, Square } from "lucide-vue-next";
import { invoke } from "../composables/useApi";

async function launchGPU() {
  const r = await invoke("launch", "gpu") as any;
  if (r?.ok) store.comfyRunning = true;
}
async function stopComfyUI() {
  const r = await invoke("stopComfyUI") as any;
  if (r?.ok) store.comfyRunning = false;
}
</script>

<template>
  <div class="px-4 sm:px-6 pt-3">
    <div
      class="max-w-6xl mx-auto flex items-center gap-4 text-[12px] overflow-x-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <div class="flex items-center gap-2 shrink-0">
        <span class="text-paper-faint">当前版本</span>
        <span
          class="tag-pill font-medium px-2.5 py-0.5 rounded-full border backdrop-blur-sm font-mono text-[11px] sb-data"
          :class="{ 'is-ready': store.statusReady }"
          :title="store.status?.currentCommit ? `commit ${store.status.currentCommit.slice(0, 12)}` : ''"
        >
          <template v-if="store.status?.currentTag">
            {{ store.status.currentTag }}
          </template>
          <template v-else-if="store.status?.currentCommit">
            {{ store.status.currentCommit.slice(0, 7) }}
          </template>
          <template v-else>
            <span class="sb-detecting">检测中<span class="sb-dots"><i>.</i><i>.</i><i>.</i></span></span>
          </template>
        </span>
      </div>

      <span class="hidden sm:block w-px h-4 bg-black/10 dark:bg-white/10"></span>

      <div class="flex items-center gap-2 shrink-0 sb-data" :class="{ 'is-ready': store.statusReady }">
        <span class="text-paper-faint">torch</span>
        <span class="text-paper-dim font-mono">
          <template v-if="store.status?.torchVersion">
            {{ store.status.torchVersion }}
          </template>
          <template v-else>
            <span class="sb-detecting">检测中<span class="sb-dots"><i>.</i><i>.</i><i>.</i></span></span>
          </template>
        </span>
      </div>

      <span class="hidden sm:block w-px h-4 bg-black/10 dark:bg-white/10"></span>


      <div class="flex items-center gap-2 shrink-0 min-w-0">
        <span class="text-paper-faint shrink-0">目录</span>
        <span class="text-paper-dim font-mono truncate max-w-[200px]">{{ store.settings.rootDir }}</span>
      </div>

      <button
        v-reveal="{ variant: 'slide-left' }"
        @click="store.comfyRunning ? stopComfyUI() : launchGPU()"
        :class="store.comfyRunning ? 'btn-xform-slide btn-ghost !text-bad border-bad/40 group' : 'btn-xform-slide btn-solid group'"
        class="ml-auto shrink-0 h-9 px-5 text-[12px] mr-4"
      >
        <Square v-if="store.comfyRunning" :stroke-width="1.75" class="w-3.5 h-3.5" />
        <Play v-else :stroke-width="1.75" class="w-3.5 h-3.5" />
        {{ store.comfyRunning ? "停止 ComfyUI" : "启动 ComfyUI" }}
        <ArrowUpRight v-if="!store.comfyRunning" :stroke-width="2" class="w-3 h-3 transition-transform duration-300 ease-spring group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
      </button>
    </div>
  </div>
</template>

<style scoped>
/* 占位（检测中）时元素完全不可见 — 避免「半透明文字」造成的闪烁抖动观感。
   就绪后由 .is-ready 触发的关键帧动画做一次真正的从 0→1 淡入（更自然）。 */
.sb-data {
  opacity: 0;
  animation: none;
}
.sb-data.is-ready {
  opacity: 1;
  animation: sbFadeIn 1s cubic-bezier(0.16, 1, 0.3, 1) both;
}
@keyframes sbFadeIn {
  0% { opacity: 0; transform: translateY(2px); }
  100% { opacity: 1; transform: translateY(0); }
}
.sb-detecting {
  font-family: "JetBrains Mono", monospace;
  color: rgb(var(--c-paper) / 0.55);
}
/* 占位点的呼吸改成非常温和的 0.2→0.5 区间，且错开 200ms 起步，避免三个点同步跳 */
.sb-dots i {
  display: inline-block;
  opacity: 0.2;
  animation: sbDotPulse 3s infinite ease-in-out;
}
.sb-dots i:nth-child(2) { animation-delay: 1s; }
.sb-dots i:nth-child(3) { animation-delay: 2s; }
@keyframes sbDotPulse {
  0%, 100% { opacity: 0.2; }
  50% { opacity: 0.55; }
}
</style>
