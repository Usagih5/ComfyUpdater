<script setup lang="ts">
import { ref, watch, nextTick, computed } from "vue";
import { store } from "../store";
import { Trash2, Terminal } from "lucide-vue-next";

const scroller = ref<HTMLElement | null>(null);
const bodyRef = ref<HTMLElement | null>(null);
const cornerSize = computed(() => {
  const h = bodyRef.value?.clientHeight ?? 0;
  // 切角占容器高度的 10.5%，与原 polygon "10,99.5 0.5,89.5" 比例一致；
  // 同时钳制在 24~42px，避免过高/过矮容器下切角失调。
  return Math.max(24, Math.min(42, Math.round(h * 0.105)));
});

watch(
  () => store.logs.length,
  async () => {
    await nextTick();
    if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight;
  }
);

function color(level: string): string {
  if (level === "error") return "text-bad";
  if (level === "warn") return "text-warn";
  return "text-paper-dim";
}
</script>

<template>
  <div class="lumen-log h-full w-full anim-fade-in">
    <div class="lumen-log-frame relative h-full w-full">
      <!-- 外部标签（参考 lumen 卡片左上角 badge），骑在边框上方 -->
      <div class="lumen-log-eyebrow">
        <Terminal :stroke-width="1.5" class="w-3 h-3" />
        <span>OPERATION_LOG</span>
      </div>

      <div ref="bodyRef" class="lumen-log-body relative h-full w-full">
        <!-- lumen 多边形描边边框：上边完整，下边左下角切角 -->
        <svg
          class="pointer-events-none absolute inset-0 h-full w-full"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <polygon
            points="0.5,0.5 99.5,0.5 99.5,99.5 10,99.5 0.5,89.5"
            fill="none"
            stroke="rgba(175,221,255,0.7)"
            stroke-width="1.5"
            vector-effect="non-scaling-stroke"
          />
        </svg>

        <!-- 切角区域半透明填充，避免左下角空洞，同时作为内容视觉边界 -->
        <svg
          class="lumen-log-corner pointer-events-none absolute bottom-0 left-0"
          :style="{ width: cornerSize + 'px', height: cornerSize + 'px' }"
          viewBox="0 0 10 10"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <polygon
            points="0,10 10,10 0,0"
            fill="rgba(175,221,255,0.04)"
          />
        </svg>

        <!-- 头部：标题与清空按钮两端对齐 -->
        <div class="lumen-log-header">
          <span class="lumen-log-title">运行日志</span>
          <button
            @click="store.clearLogs()"
            class="lumen-log-clear"
            title="清空日志"
          >
            <Trash2 :stroke-width="1.5" class="w-3.5 h-3.5" />
            <span>清空</span>
          </button>
        </div>

        <!-- 操作进度条（备份 / 还原 / 升级）：仅在有进行中的任务时显示 -->
        <Transition name="op-progress">
          <div v-if="store.progress.active" class="op-progress">
            <div class="op-progress-meta">
              <span class="op-progress-label">{{ store.progress.label || "处理中" }}</span>
              <span class="op-progress-pct">{{ Math.round(store.progress.percent) }}%</span>
            </div>
            <div class="op-progress-track">
              <div
                class="op-progress-fill"
                :style="{ width: store.progress.percent + '%' }"
              ></div>
            </div>
          </div>
        </Transition>

        <!-- 日志内容：底部预留切角高度，避免文字叠到切角区域 -->
        <div ref="scroller" class="lumen-log-scroll">
          <p v-if="store.logs.length === 0" class="text-paper-faint/50 italic">
            等待操作...
          </p>
          <div
            v-for="(l, i) in store.logs"
            :key="i"
            class="lumen-log-row animate-fade-in"
          >
            <span class="lumen-log-time">{{ l.time }}</span>
            <span :class="[color(l.level), 'lumen-log-text']">{{ l.text }}</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.lumen-log {
  display: flex;
  flex-direction: column;
  min-height: 180px;
}

/* 外层边框容器：标签骑在顶部边框上，不再推高整个面板 */
.lumen-log-frame {
  display: flex;
  flex-direction: column;
  padding-top: 12px;
}

/* 外部标签 */
.lumen-log-eyebrow {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  background: rgb(175 221 255);
  color: #000;
  padding: 4px 8px;
  margin-bottom: -1px;
  margin-left: 8px;
  position: relative;
  z-index: 3;
  font-family: "Manrope", Arial, sans-serif;
  font-size: 10px;
  line-height: 1;
  letter-spacing: 0.08em;
  font-weight: 700;
}
/* 浅色主题：标签蓝底固定，文字保持黑以保证可读 */
:root.light .lumen-log-eyebrow {
  background: rgb(175 221 255);
  color: #000;
}

/* 主容器：仅围绕日志卡片，不铺满全屏 */
.lumen-log-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: rgba(0, 0, 0, 0.45);
  overflow: hidden;
  padding: 18px 18px 18px 18px;
}
.lumen-log-body > svg {
  position: absolute;
  inset: 0;
  z-index: 0;
}

/* 左下角切角装饰填充 */
.lumen-log-corner {
  z-index: 0;
  pointer-events: none;
}
/* 浅色主题：背景改为浅色半透明，文字与边框适配，蓝框保留 lumen 蓝 */
:root.light .lumen-log-body {
  background: rgba(0, 0, 0, 0.035);
}
:root.light .lumen-log-body > svg polygon {
  stroke: rgba(6, 95, 70, 0.55);
}

/* 头部 */
.lumen-log-header {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}
.lumen-log-title {
  margin-left: 2px;
  font-family: "Manrope", Arial, sans-serif;
  font-size: 11px;
  line-height: 1;
  letter-spacing: 0.12em;
  color: rgba(255, 255, 255, 0.45);
  text-transform: uppercase;
}
:root.light .lumen-log-title {
  color: rgba(28, 25, 23, 0.5);
}

/* 清空按钮 */
.lumen-log-clear {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: 9999px;
  font-family: "Manrope", Arial, sans-serif;
  font-size: 11px;
  line-height: 1;
  color: rgba(255, 255, 255, 0.55);
  background: rgba(255, 255, 255, 0.04);
  transition: color 0.3s cubic-bezier(0.16, 1, 0.3, 1),
    background-color 0.3s cubic-bezier(0.16, 1, 0.3, 1);
}
.lumen-log-clear:hover {
  color: #ff6b6b;
  background: rgba(255, 107, 107, 0.08);
}
:root.light .lumen-log-clear {
  color: rgba(28, 25, 23, 0.55);
  background: rgba(0, 0, 0, 0.05);
}

/* 操作进度条：位于标题栏与日志区之间 */
.op-progress {
  position: relative;
  z-index: 2;
  margin-bottom: 10px;
}
.op-progress-meta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 6px;
  font-family: "Manrope", Arial, sans-serif;
}
.op-progress-label {
  font-size: 11px;
  line-height: 1;
  letter-spacing: 0.06em;
  color: rgba(175, 221, 255, 0.85);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.op-progress-pct {
  flex-shrink: 0;
  font-family: "JetBrains Mono", ui-monospace, monospace;
  font-size: 12px;
  line-height: 1;
  color: rgba(175, 221, 255, 0.95);
  /* 等宽 + 右对齐，避免百分比位数变化时文字左右抖动 */
  min-width: 38px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.op-progress-track {
  height: 3px;
  border-radius: 999px;
  background: rgba(175, 221, 255, 0.12);
  overflow: hidden;
}
.op-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: rgb(175 221 255);
  box-shadow: 0 0 8px rgba(175, 221, 255, 0.55);
  /* 百分比变化时平滑推进（阶段切换导致的跳变也会被柔化） */
  transition: width 0.35s cubic-bezier(0.16, 1, 0.3, 1);
}
/* 浅色主题：改用墨绿强调色，与 lumen 蓝标识区分 */
::root.light .op-progress-label,
::root.light .op-progress-pct {
  color: rgba(6, 95, 70, 0.9);
}
::root.light .op-progress-track {
  background: rgba(6, 95, 70, 0.14);
}
::root.light .op-progress-fill {
  background: rgb(6 95 70);
  box-shadow: none;
}
/* 进出场：淡入 + 轻微下滑，避免进度条突然出现打断阅读 */
.op-progress-enter-active {
  transition: opacity 0.3s ease, transform 0.3s cubic-bezier(0.16, 1, 0.3, 1);
}
.op-progress-leave-active {
  transition: opacity 0.4s ease, transform 0.4s cubic-bezier(0.16, 1, 0.3, 1);
}
.op-progress-enter-from,
.op-progress-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

/* 日志滚动区：底部留出切角高度，避免文字叠到切角区域 */
.lumen-log-scroll {
  position: relative;
  z-index: 1;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-bottom: 24px;
  font-family: "JetBrains Mono", ui-monospace, monospace;
  font-size: 12px;
  line-height: 1.65;
}
.lumen-log-scroll::-webkit-scrollbar {
  width: 3px;
}
.lumen-log-scroll::-webkit-scrollbar-track {
  background: transparent;
}
.lumen-log-scroll::-webkit-scrollbar-thumb {
  background: rgba(175, 221, 255, 0.2);
  border-radius: 3px;
}
:root.light .lumen-log-scroll::-webkit-scrollbar-thumb {
  background: rgba(6, 95, 70, 0.25);
}

.lumen-log-row {
  display: grid;
  grid-template-columns: 70px 1fr;
  gap: 10px;
  padding: 1px 0;
}
.lumen-log-time {
  color: rgba(255, 255, 255, 0.35);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lumen-log-text {
  color: rgba(255, 255, 255, 0.7);
  word-break: break-word;
  overflow-wrap: anywhere;
}
:root.light .lumen-log-time {
  color: rgba(28, 25, 23, 0.4);
}
:root.light .lumen-log-text {
  color: rgba(28, 25, 23, 0.72);
}
</style>
