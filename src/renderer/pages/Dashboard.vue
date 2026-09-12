<script setup lang="ts">
import { onMounted, onUnmounted, onUpdated, onActivated, computed, ref, nextTick } from "vue";
import { store } from "../store";
import LogPanel from "../components/LogPanel.vue";
import { invoke } from "../composables/useApi";
import { Play, Square, Cpu, ArrowUpRight, ShieldCheck, GitCommit, Boxes, Layers, Thermometer, MemoryStick, MonitorSmartphone } from "lucide-vue-next";

const nowTime = ref("—");
let systemTimer: ReturnType<typeof setInterval> | null = null;
let timeTimer: ReturnType<typeof setInterval> | null = null;
function updateTime() {
  nowTime.value = new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

defineProps<{ refresh: () => void }>();

const launching = ref(false);
const launchMessage = ref("尚未验证服务就绪");
async function launchMode(mode: "gpu" | "cpu") {
  if (launching.value) return;
  launching.value = true;
  try {
    const r = await invoke("launch", mode);
    if (!r?.ok) throw new Error(r?.error || "启动失败");
    launchMessage.value = "命令已发送，等待默认端口 8188 服务就绪（最多 60 秒）";
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const state = await invoke("getLaunchState");
      if (state.ready) { store.comfyRunning = true; launchMessage.value = "服务已就绪（受管子进程与 HTTP 已验证）"; return; }
      if (state.running === false) throw new Error(state.error || `受管进程已退出（${state.exitCode ?? '未知退出码'}），请查看启动面板日志`);
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    throw new Error("就绪验证超时；请查看启动面板的受管进程日志。未自动终止进程。");
  } catch (e: any) {
    store.comfyRunning = false;
    launchMessage.value = e.message || String(e);
    store.pushLog({ time: "", level: "error", text: launchMessage.value });
  } finally { launching.value = false; }
}
async function launchGPU() { await launchMode("gpu"); }
async function launchCPU() { await launchMode("cpu"); }
async function stopComfyUI() {
  if (!confirm("终止本应用持有的 ComfyUI 子进程；不会枚举或终止其他 Python。未保存任务可能丢失。确认继续？")) return;
  const r = await invoke("stopComfyUI") as any;
  if (r?.ok) store.comfyRunning = false;
}
function goVersions() {
  store.currentPage = "versions";
}

async function loadSystemInfo() {
  isDim.value = true;
  try {
    store.systemInfo = await invoke("getSystemInfo");
    if (!launching.value) {
      try {
        const state = await invoke("getLaunchState");
        store.comfyRunning = state.ready;
        launchMessage.value = state.ready ? "服务已就绪（进程归属与 HTTP 已验证）" : state.running ? "Python 进程存在，服务尚未确认就绪；请查看控制台" : "服务未就绪 / 已退出";
      } catch { store.comfyRunning = false; launchMessage.value = "服务状态未知，无法验证进程或端口归属"; }
    }
  } catch {
    // 出错时若已有旧数据则保留展示，否则仍显示检测中
  } finally {
    // 短暂保持变暗（180ms）让眼睛感知到"刷新了"，再恢复
    setTimeout(() => { isDim.value = false; }, 180);
  }
}

function fmtTemp(c: number | null | undefined): string {
  if (c === null || c === undefined) return "—";
  return `${Math.round(c)}°C`;
}
function fmtMem(used: number, total: number): string {
  return `${used.toFixed(1)} / ${total.toFixed(1)} GB`;
}
function compactGpuName(name: string): string {
  if (!name) return "Unknown GPU";
  let n = name.trim();
  // 去掉商标符号和多余空格
  n = n.replace(/[®™]|\(TM\)|\(R\)/gi, "").replace(/\s+/g, " ").trim();
  // 常见虚拟/无关注删去
  if (/virtual adapter|gameviewer|microsoft basic|remote display/i.test(n)) return "—";
  // 提取厂商 + 核心词（保留 SUPER / Ti 等后缀）
  const nvidia = n.match(/NVIDIA\s+(?:GeForce\s+)?(RTX|GTX)\s*(\d{3,4})\s*(SUPER|Ti|TI|Max-Q|MAX-Q)?/i);
  if (nvidia) {
    const suffix = nvidia[3] ? ` ${nvidia[3]}` : "";
    return `NVIDIA ${nvidia[1]} ${nvidia[2]}${suffix}`;
  }
  const amd = n.match(/AMD\s+Radeon\s*(\w+)/i);
  if (amd) return `AMD Radeon ${amd[1]}`;
  const intel = n.match(/Intel\s*(\w*)\s*Graphics/i);
  if (intel) return `Intel ${intel[1] ? intel[1] + " " : ""}Graphics`.trim();
  // 兜底：取前两个词
  const parts = n.split(/\s+/);
  return parts.slice(0, 2).join(" ");
}
function compactCpuName(name: string): string {
  if (!name) return "—";
  let n = name.trim().replace(/[®™]|\(TM\)|\(R\)/gi, "").replace(/\s+/g, " ").trim();
  // 提取核心型号
  const amd = n.match(/Ryzen\s+\d+\s+[0-9A-Za-z]+/i);
  if (amd) return amd[0];
  const intel = n.match(/Core\s+i\d+-?\d+[A-Za-z]*/i);
  if (intel) return intel[0];
  // 兜底：取前 5 个词
  const parts = n.split(/\s+/);
  return parts.slice(0, 5).join(" ");
}

const visibleGpus = computed(() => {
  if (!store.systemInfo) return [];
  return store.systemInfo.gpus.filter((g) => compactGpuName(g.model) !== "—");
});

// 检测状态：控制"检测中"占位与数据淡入。
// `store.systemInfoReady` 由 App.vue 统一管理（最低 500ms 占位时长），
// 这里只负责反映到 UI：未就绪时显示"检测中"，轮询时短暂变暗提示刷新中。
const isDim = ref(false); // 轮询触发时变暗的瞬时标志

const terminalWrap = ref<HTMLElement | null>(null);
const terminalHead = ref<HTMLElement | null>(null);
const terminalNode = ref<HTMLElement | null>(null);

function syncTerminalHead() {
  nextTick(() => {
    if (!terminalWrap.value || !terminalHead.value || !terminalNode.value) return;
    const wrapH = terminalWrap.value.clientHeight;
    const nodeH = terminalNode.value.clientHeight;
    // head 底部对齐 node 顶部，保持固定间距
    terminalHead.value.style.bottom = `${wrapH - (wrapH - nodeH)}px`;
  });
}

onMounted(() => {
  loadSystemInfo();
  // 系统硬件信息轮询：5s 一次既保证温度/内存实时，又降低探测负担
  systemTimer = setInterval(loadSystemInfo, 5000);
  // 首屏首次若还未拿到，1.5s 后兜底再请求一次（避免单次失败后长时间空白）
  setTimeout(() => {
    if (!store.systemInfo) loadSystemInfo();
  }, 1500);
  updateTime();
  timeTimer = setInterval(updateTime, 1000);
  window.addEventListener("resize", syncTerminalHead);
  syncTerminalHead();
});
onUpdated(() => {
  syncTerminalHead();
});
onUnmounted(() => {
  if (systemTimer) clearInterval(systemTimer);
  if (timeTimer) clearInterval(timeTimer);
  window.removeEventListener("resize", syncTerminalHead);
});

// 切回本页时重放卡片 / 按钮入场（dash-stagger & btn-xform-slide 由 App.vue 全局统一处理，
// 这里兜底确保本页激活时也能重新铺开）。
function replayDashStagger() {
  nextTick(() => {
    const els = document.querySelectorAll(".dash-stagger, .btn-xform-slide");
    els.forEach((el) => {
      const cls = ["dash-stagger", "btn-xform-slide"].filter((c) => el.classList.contains(c));
      if (!cls.length) return;
      cls.forEach((c) => el.classList.remove(c));
      void (el as HTMLElement).offsetWidth;
      cls.forEach((c) => el.classList.add(c));
    });
  });
}
onActivated(replayDashStagger);
</script>

<template>
  <p class="text-sm text-paper-dim px-4" role="status">{{ launchMessage }}</p>
  <div class="py-6 h-full w-full max-w-6xl mx-auto flex flex-col gap-5">
    <!-- Hero 大卡（floria 原版 H1 模式：tracking-tighter leading-[0.9] + white/70 italic 点缀
         + accent/5 blur-[120px] 背景光晕 + 按钮三变体） -->
    <div class="bezel-shell relative shrink-0 dash-stagger" style="animation-delay: 0ms">
      <div class="bezel-core p-6 sm:p-7 relative overflow-hidden">
        <div class="lumen-tag lumen-tag-hero">
          <div class="lumen-tag-row"><span class="lumen-tag-line" /><span class="lumen-tag-text">[ OVERVIEW ]</span></div>
          <span class="lumen-time">SYSTEM / {{ nowTime }}</span>
        </div>
        <div class="bg-glow -right-24 -top-24 w-96 h-96"></div>
        <div class="relative flex flex-col lg:flex-row gap-6 lg:gap-10 items-start lg:items-center">
          <!-- 左侧：标题与操作 -->
          <div class="lg:w-7/12 flex flex-col justify-center">
            <span class="eyebrow w-fit" v-reveal="{ variant: 'fade', delay: 40 }">ComfyUI 安全更新中枢</span>
            <h1
              class="text-[30px] sm:text-[42px] font-bold text-paper mt-4 mb-5 tracking-tighter leading-[0.92] text-balance"
              v-reveal="{ y: 30, delay: 110 }"
            >
              升级前自动备份<br />
              <span class="display">失败自动回滚.</span>
            </h1>
            <p
              class="text-paper-dim text-[13px] mt-4 max-w-[60ch]"
              v-reveal="{ y: 22, delay: 200 }"
            >
              针对官方便携版 ComfyUI 的图形化管理器：探测环境、切换版本、整目录备份与一键还原。
            </p>

            <div class="flex flex-wrap items-center gap-3 mt-5">
              <button
                v-if="!store.comfyRunning"
                @click="launchGPU"
                class="btn-xform-slide group btn-solid h-12 px-7 text-[14px]"
                style="animation-delay: 40ms"
              >
                <Play :stroke-width="2" class="w-4 h-4" />
                启动 (GPU)
                <ArrowUpRight
                  :stroke-width="2"
                  class="w-3.5 h-3.5 transition-transform duration-300 ease-spring group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                />
              </button>
              <button v-else @click="stopComfyUI" class="btn-xform-slide btn-ghost h-12 px-7 text-[14px] flex items-center gap-2 !text-bad border-bad/40 cursor-pointer" style="animation-delay: 40ms">
                <Square :stroke-width="2" class="w-4 h-4" />
                停止 ComfyUI
              </button>
              <button v-if="!store.comfyRunning" @click="launchCPU" class="btn-xform-slide btn-ghost pill h-12 px-7 text-[14px] flex items-center gap-2 cursor-pointer" style="animation-delay: 100ms">
                <Cpu :stroke-width="1.5" class="w-4 h-4" />
                启动 (CPU)
              </button>
              <button @click="goVersions" class="btn-xform-slide btn-ghost pill h-12 px-7 text-[14px] flex items-center gap-2 cursor-pointer" style="animation-delay: 160ms">
                <ArrowUpRight :stroke-width="1.5" class="w-4 h-4" />
                前往版本升级
              </button>
            </div>
          </div>

          <!-- 右侧：LUMEN 风格 TERMINAL_DEVICE -->
          <div class="lg:w-5/12 self-stretch">
            <div ref="terminalWrap" class="terminal-wrap terminal-animate relative h-full min-h-[140px]">
              <div ref="terminalHead" class="terminal-head">
                <!-- 标题标签（折线拐角处） -->
                <div class="terminal-label">
                  <div class="terminal-tag">[ TERMINAL_DEVICE ]</div>
                  <p class="terminal-desc">终端设备枢纽</p>
                </div>

                <!-- 折线连接器 -->
                <svg class="terminal-wire" viewBox="0 0 100 110" preserveAspectRatio="none">
                  <polyline
                    points="-20,18 8,18 25,110"
                    fill="none"
                    stroke-width="1"
                    vector-effect="non-scaling-stroke"
                  />
                </svg>
              </div>

              <!-- 右下方数据节点 -->
              <div ref="terminalNode" class="terminal-node" :class="{ 'is-dim': isDim }">
                <div v-if="!store.systemInfoReady" class="terminal-detecting">
                  <span class="detecting-text">检测中<span class="dots"><i>.</i><i>.</i><i>.</i></span></span>
                </div>
                <div v-else class="terminal-metrics" :class="{ 'fade-in': store.systemInfoReady }">
                  <div class="metric-row">
                    <span class="metric-label flex items-center gap-1">
                      <Cpu :stroke-width="1.5" class="w-3 h-3" />
                      CPU
                    </span>
                    <span class="metric-value truncate">{{ compactCpuName(store.systemInfo!.cpuModel) }}</span>
                  </div>
                  <div class="metric-row">
                    <span class="metric-label flex items-center gap-1">
                      <MonitorSmartphone :stroke-width="1.5" class="w-3 h-3" />
                      GPU
                    </span>
                    <span class="metric-value gpu-values">
                      <template v-if="visibleGpus.length">
                        <span v-for="(g, i) in visibleGpus" :key="i" class="gpu-name">
                          {{ compactGpuName(g.model) }}<span v-if="g.vramMB" class="opacity-50"> ({{ Math.round(g.vramMB / 1024) }}GB)</span>
                        </span>
                      </template>
                      <span v-else>—</span>
                    </span>
                  </div>
                  <div class="metric-row">
                    <span class="metric-label flex items-center gap-1">
                      <MemoryStick :stroke-width="1.5" class="w-3 h-3" />
                      MEM
                    </span>
                    <span class="metric-value">
                      {{ fmtMem(store.systemInfo!.memoryUsedGB, store.systemInfo!.memoryTotalGB) }}
                    </span>
                  </div>
                  <div class="metric-row">
                    <span class="metric-label flex items-center gap-1">
                      <Thermometer :stroke-width="1.5" class="w-3 h-3" />
                      TEMP
                    </span>
                    <span class="metric-value">
                      <span
                        :title="store.systemInfo?.cpuTempC == null ? '未获取到 CPU 温度：多数主板不向普通权限暴露 ACPI 接口；安装并运行 LibreHardwareMonitor 后可显示真实温度' : 'CPU 温度'"
                      >CPU {{ fmtTemp(store.systemInfo?.cpuTempC) }}</span>
                      <template v-if="visibleGpus.length">
                        <span
                          v-for="(g, i) in visibleGpus"
                          :key="i"
                          class="inline-flex items-center gap-1"
                          :title="g.tempC == null ? '该显卡未提供标准温度接口；安装并运行 LibreHardwareMonitor 后可显示' : '显卡温度'"
                        >
                          <span class="mx-1">·</span>
                          <span>GPU{{ visibleGpus.length > 1 ? i + 1 : '' }}</span>
                          <span>{{ fmtTemp(g.tempC) }}</span>
                        </span>
                      </template>
                      <span v-else> · GPU —</span>
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 状态 Bento（floria 式错落：md 下第二张下移，滚动滑入） -->
    <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
      <div class="bezel-shell sm:col-span-1 relative dash-stagger" style="animation-delay: 90ms">
        <div class="bezel-core p-5">
          <div class="lumen-tag"><span class="lumen-tag-line" /><span class="lumen-tag-text">[ VERSION_NODE ]</span></div>
          <div class="flex items-center gap-2 text-paper-faint mb-3">
            <GitCommit :stroke-width="1.5" class="w-4 h-4" />
            <span class="text-[11px] uppercase tracking-[0.18em]">当前版本</span>
          </div>
          <div class="text-paper font-bold text-[26px] tracking-tighter leading-none mt-1 bento-value" :class="{ 'is-ready': store.statusReady }">
            <template v-if="store.status?.currentTag">{{ store.status.currentTag }}</template>
            <span v-else class="bento-placeholder">检测中<span class="sb-dots"><i>.</i><i>.</i><i>.</i></span></span>
          </div>
          <div class="text-paper-faint font-mono text-[11px] mt-1 truncate">
            {{ store.status?.currentCommit?.slice(0, 12) || "" }}
          </div>
        </div>
      </div>

      <div class="bezel-shell sm:col-span-1 sm:mt-6 relative dash-stagger" style="animation-delay: 180ms">
        <div class="bezel-core p-5">
          <div class="lumen-tag"><span class="lumen-tag-line" /><span class="lumen-tag-text">[ RUNTIME_NODE ]</span></div>
          <div class="flex items-center gap-2 text-paper-faint mb-3">
            <Layers :stroke-width="1.5" class="w-4 h-4" />
            <span class="text-[11px] uppercase tracking-[0.18em]">Python / torch</span>
          </div>
          <div class="text-paper font-bold text-[22px] tracking-tighter leading-none mt-1 bento-value" :class="{ 'is-ready': store.statusReady }">
            <template v-if="store.status?.pythonVersion">{{ store.status.pythonVersion.replace("Python ", "") }}</template>
            <span v-else class="bento-placeholder">检测中<span class="sb-dots"><i>.</i><i>.</i><i>.</i></span></span>
          </div>
          <div class="text-paper-dim font-mono text-[12px] mt-1">
            {{ store.status?.torchVersion || "" }}
          </div>
        </div>
      </div>

      <div class="bezel-shell sm:col-span-1 sm:mt-12 relative dash-stagger" style="animation-delay: 270ms">
        <div class="bezel-core p-5">
          <div class="lumen-tag"><span class="lumen-tag-line" /><span class="lumen-tag-text">[ BACKUP_VAULT ]</span></div>
          <div class="flex items-center gap-2 text-paper-faint mb-3">
            <Boxes :stroke-width="1.5" class="w-4 h-4" />
            <span class="text-[11px] uppercase tracking-[0.18em]">备份数量</span>
          </div>
          <div class="text-paper font-bold text-[26px] tracking-tighter leading-none mt-1 bento-value" :class="{ 'is-ready': store.backupsReady }">
            <template v-if="store.backupsReady">{{ store.status?.backupCount ?? 0 }}</template>
            <span v-else class="bento-placeholder">检测中<span class="sb-dots"><i>.</i><i>.</i><i>.</i></span></span>
          </div>
          <div class="text-paper-faint text-[11px] mt-1 flex items-center gap-1.5">
            <ShieldCheck :stroke-width="1.5" class="w-3 h-3 text-ok" />
            可一键回滚
          </div>
        </div>
      </div>
    </div>

    <!-- 日志预览：沾满剩余高度 -->
    <div class="flex-1 min-h-0 dash-stagger" style="animation-delay: 360ms">
      <LogPanel />
    </div>
  </div>
</template>

<style scoped>
/* lumen 风格内容角标：淡蓝细线 + 大写标签 */
.lumen-tag {
  position: absolute;
  top: 18px;
  right: 20px;
  display: flex;
  align-items: center;
  gap: 8px;
  pointer-events: none;
}
.lumen-tag-line {
  width: 24px;
  height: 1px;
  background: rgb(var(--accent) / 0.5);
}
.lumen-tag-text {
  font-family: "Manrope", Arial, sans-serif;
  font-size: 10px;
  line-height: 1;
  letter-spacing: 0.12em;
  color: rgb(var(--accent));
  white-space: nowrap;
}
.lumen-tag-hero {
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}
.lumen-tag-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.lumen-time {
  font-family: "JetBrains Mono", monospace;
  font-size: 11px;
  line-height: 1;
  letter-spacing: 0.08em;
  color: rgb(var(--c-paper));
  white-space: nowrap;
}
@media (max-width: 640px) {
  .lumen-tag {
    display: none;
  }
}

/* LUMEN 首页同款 TERMINAL_DEVICE 区域：位于 Hero 右侧列内 */
.terminal-wrap {
  position: relative;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.terminal-animate {
  opacity: 0;
  animation: terminalFade 0.9s cubic-bezier(0.16, 1, 0.3, 1) 0.16s both;
}
@keyframes terminalFade {
  0% {
    opacity: 0;
  }
  60% {
    opacity: 0.4;
  }
  100% {
    opacity: 1;
  }
}
.terminal-node {
  transform-origin: center;
  /* 改为纯淡入，去掉 scale 回弹，避免「跳动抖动」观感 */
  animation: nodeFadeIn 1s cubic-bezier(0.16, 1, 0.3, 1) 0.35s both;
  transition: opacity 0.45s ease;
}
@keyframes nodeFadeIn {
  0% {
    opacity: 0;
  }
  100% {
    opacity: 1;
  }
}
/* 重新检测时整块变暗，提示数据待刷新 */
.terminal-node.is-dim {
  opacity: 0.45;
}
.terminal-detecting {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  min-height: 86px;
}
.detecting-text {
  font-family: "JetBrains Mono", monospace;
  font-size: 13px;
  letter-spacing: 0.06em;
  color: rgb(var(--c-paper) / 0.55);
}
/* 占位点呼吸节奏温和 + 错开，避免「抖动」观感 */
.detecting-text .dots i {
  display: inline-block;
  opacity: 0.2;
  animation: dotPulse 3s infinite ease-in-out;
}
.detecting-text .dots i:nth-child(2) { animation-delay: 1s; }
.detecting-text .dots i:nth-child(3) { animation-delay: 2s; }
@keyframes dotPulse {
  0%, 100% { opacity: 0.2; }
  50% { opacity: 0.55; }
}
/* 检测完成后数据柔和淡入（更长、更自然） */
.terminal-metrics.fade-in {
  animation: metricsFade 1s cubic-bezier(0.16, 1, 0.3, 1) both;
}
@keyframes metricsFade {
  0% {
    opacity: 0;
    transform: translateY(4px);
  }
  100% {
    opacity: 1;
    transform: translateY(0);
  }
}
.terminal-head {
  position: absolute;
  left: 0;
  width: 100%;
  height: 110px;
  pointer-events: none;
  z-index: 5;
}
.terminal-label {
  position: absolute;
  top: 4px;
  left: -22%;
  max-width: 45%;
  pointer-events: auto;
}
.terminal-tag {
  font-family: "Manrope", Arial, sans-serif;
  font-size: 10px;
  line-height: 1;
  letter-spacing: 0.12em;
  color: rgb(var(--accent));
  white-space: nowrap;
  margin-bottom: 6px;
}
.terminal-desc {
  margin-top: 6px;
  max-width: 180px;
  font-family: "Manrope", Arial, sans-serif;
  font-size: 10px;
  line-height: 14px;
  color: rgb(var(--c-paper) / 0.35);
  text-align: center;
}
.terminal-wire {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  z-index: 1;
}
.terminal-wire polyline {
  stroke: rgb(var(--c-paper) / 0.45);
  fill: none;
  stroke-width: 1;
}
.terminal-node {
  position: absolute;
  bottom: 0;
  right: 0;
  width: 100%;
  min-height: 110px;
  padding: 12px 16px 22px 16px;
  border: 1px solid rgb(var(--c-paper) / 0.18);
  background: rgb(var(--c-void) / 0.22);
  border-radius: 2px;
  overflow: hidden;
  pointer-events: auto;
}
.terminal-metrics {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.metric-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 14px;
  line-height: 18px;
}
.metric-label {
  color: rgb(var(--c-paper) / 0.45);
  font-family: "Manrope", Arial, sans-serif;
  letter-spacing: 0.08em;
  white-space: nowrap;
}
.metric-value {
  color: rgb(var(--c-paper) / 0.85);
  font-family: "JetBrains Mono", monospace;
  text-align: right;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.metric-value.gpu-values {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  white-space: normal;
}
.metric-value.gpu-values .gpu-name {
  display: block;
  width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 占位（检测中）时完全隐藏，避免「半透明文字」造成的视觉抖动。
   就绪后通过关键帧做一次真正的从 0→1 淡入（更长、更柔和）。 */
.bento-value {
  opacity: 0;
}
.bento-value.is-ready {
  animation: bentoFadeIn 1s cubic-bezier(0.16, 1, 0.3, 1) both;
}
@keyframes bentoFadeIn {
  0% { opacity: 0; transform: translateY(4px); }
  100% { opacity: 1; transform: translateY(0); }
}
.bento-placeholder {
  font-family: "JetBrains Mono", monospace;
  font-size: 16px;
  font-weight: 500;
  color: rgb(var(--c-paper) / 0.55);
}
.sb-dots i {
  display: inline-block;
  opacity: 0.2;
  animation: bentoDotPulse 3s infinite ease-in-out;
}
.sb-dots i:nth-child(2) { animation-delay: 1s; }
.sb-dots i:nth-child(3) { animation-delay: 2s; }
@keyframes bentoDotPulse {
  0%, 100% { opacity: 0.2; }
  50% { opacity: 0.55; }
}
@media (max-width: 1024px) {
  .terminal-desc {
    max-width: 140px;
  }
}
@media (max-width: 640px) {
  .terminal-wrap {
    height: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .terminal-label,
  .terminal-node {
    position: relative;
    top: auto;
    left: auto;
    bottom: auto;
    right: auto;
    width: 100%;
  }
  .terminal-wire {
    display: none;
  }
  .terminal-desc {
    display: none;
  }
}
</style>
