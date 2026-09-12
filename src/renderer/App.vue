<script setup lang="ts">
import { onMounted, ref, watch, nextTick } from "vue";
import type { Ref } from "vue";
import { store } from "./store";
import { invoke, subscribeLogs } from "./composables/useApi";
import StatusBar from "./components/StatusBar.vue";
import Dashboard from "./pages/Dashboard.vue";
import Versions from "./pages/Versions.vue";
import Backups from "./pages/Backups.vue";
import Settings from "./pages/Settings.vue";
import Help from "./pages/Help.vue";
import Management from './pages/Management.vue';
import {
  LayoutGrid,
  GitBranch,
  Archive,
  Settings as Cog,
  BookOpen,
  Moon,
  Sun,
  Minus,
  X,
  Maximize,
  Minimize2,
} from "lucide-vue-next";

// 顶部导航滑动指示器（tab 同款：translateX + width 平滑滑动 + 轻微水平拉伸回弹）
const acceptance = ref({ enabled: false, root: "" });
const navRef: Ref<HTMLElement | null> = ref(null);
const indicatorLeft = ref(0);
const indicatorWidth = ref(0);
const isStretching = ref(false);
let stretchTimer: ReturnType<typeof setTimeout> | null = null;

function updateIndicator(immediate = false) {
  const navEl = navRef.value;
  if (!navEl) return;
  // 通过 data-tab-id 选中当前页对应的 tab（避开 v-for 函数式 ref 时序问题）
  const tabEl = navEl.querySelector<HTMLElement>(
    `button[data-tab-id="${store.currentPage}"]`
  );
  if (!tabEl) return;
  const navRect = navEl.getBoundingClientRect();
  const tabRect = tabEl.getBoundingClientRect();
  indicatorLeft.value = tabRect.left - navRect.left;
  indicatorWidth.value = tabRect.width;
  if (!immediate) {
    // 切换时给一次轻微水平拉伸回弹（tab 同款弹性）
    isStretching.value = true;
    if (stretchTimer) clearTimeout(stretchTimer);
    stretchTimer = setTimeout(() => { isStretching.value = false; }, 220);
  }
}

const nav = [
  { id: "dashboard", label: "概览", icon: LayoutGrid },
  { id: "versions", label: "版本", icon: GitBranch },
  { id: "backups", label: "备份", icon: Archive },
  { id: 'management', label: '管理中心', icon: LayoutGrid },
  { id: "settings", label: "设置", icon: Cog },
  { id: "help", label: "说明", icon: BookOpen },
] as const;

// LUMEN 背景舞台数据（仅在概览页显示，节点/标签对齐 Dashboard 实际内容）
const verticalLines = ['12.6%', '37.5%', '61.9%', '86.2%'];
const horizontalLines = ['32.7%', '71.4%'];

const nodes = [
  {
    square: 'top-[44%] left-[8%]',
    label: 'top-[38%] left-[2%]',
    labelClass: 'anim-slide-left',
    squareDelay: 1800,
    labelDelay: 1400,
    title: '[ VERSION_NODE ]',
    description: '当前版本与提交哈希监控',
  },
];
const stageFooters = [
  {
    tag: 'COMFYUPDATER — PORTABLE GUARD',
    text: '针对官方便携版 ComfyUI 的图形化管理器：探测环境、切换版本、整目录备份与一键还原。',
    style: 'bottom-[12%] right-[6%]',
    delay: 2400,
  },
];
// LUMEN 同款折线连线：先水平/垂直，再斜向连接标签与方块
const connectors = [
  { delay: 1500, points: [
    { x: 6, y: 42 }, { x: 12, y: 42 }, { x: 12, y: 48 }
  ]},
];

async function winControl(action: "minimize" | "maximize" | "close") {
  await invoke("windowControl", action);
}

// 最大化/还原切换：以主进程返回的真实窗口状态为准
async function toggleMaximize() {
  try {
    const nowMaximized = (await invoke("windowControl", "maximize")) as unknown as boolean;
    store.isMaximized = !!nowMaximized;
  } catch {
    /* 忽略 */
  }
}

onMounted(async () => {
  // 导航指示器定位【不依赖任何 IPC 数据】：必须立刻排布，
  // 不能放在 await refresh() 之后 —— 否则选中态药丸会等探测数据返回才出现。
  // 首屏额外做"从左到右滑动 + 拉伸回弹"入场：先把指示器放在 (0,0) 隐藏，
  // 下一帧再推到目标位置，靠 CSS transition 自身完成滑动；
  // 配合 isStretching 给出水平拉伸回弹。
  nextTick(() => {
    // 起点：把指示器放在 (0,0)、宽度 0，等下一帧推到目标
    indicatorLeft.value = 0;
    indicatorWidth.value = 0;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        // 推目标位置：非 immediate，让 CSS transition 播滑动 + 触发拉伸回弹
        updateIndicator(false);
      });
    });
  });
  // 多次兜底（字体/图标异步加载可能改变 tab 宽度）
  setTimeout(() => updateIndicator(true), 60);
  setTimeout(() => updateIndicator(true), 200);
  setTimeout(() => updateIndicator(true), 500);
  // 窗口缩放时也重新定位
  window.addEventListener("resize", () => updateIndicator(true));

  try {
    acceptance.value = await invoke("getAcceptanceMode");
    const s = await invoke("getSettings");
    if (s) store.settings = s;
  } catch {
    /* 忽略 */
  }

  // 崩溃恢复：上次升级若没走完（崩溃 / 进程被杀），catch 不会执行，
  // 环境会停在半途。这里启动即检测，主动把环境恢复到升级前。
  checkPendingUpdate();

  // 启动"检测中"→淡入过渡（最低 500ms 占位时间，避免 IPC 缓存导致"突然跳出来"）
  setReadyWithMinDelay();
  await refresh();
  // 若 refresh 极快完成（如命中缓存），再补一次以保证 setReadyWithMinDelay 已开始计时
  setReadyWithMinDelay();
  // 数据到达后布局可能微调（如 StatusBar 高度变化），再补一次定位
  nextTick(() => updateIndicator(true));
});

// 检测上次是否有未走完的升级，有则询问用户是否恢复到升级前环境。
// 备份阶段中断无需处理（代码没动），其余阶段必须回滚，否则环境停在半途。
const pendingTask = ref<any>(null);
async function abandonPending() {
  try { const r = await invoke("abandonPendingUpdate"); store.pushLog({ time: "", level: "warn", text: r.message }); pendingTask.value = await invoke("getPendingUpdate"); }
  catch (e: any) { store.pushLog({ time: "", level: "error", text: e.message }); }
}
const componentLabels: Record<string, string> = { code: "代码", python: "Python", plugins: "插件", config: "配置" };
const resultLabels: Record<string, string> = { ok: "已恢复", failed: "失败", skipped: "未恢复 / 不在范围", "best-effort": "尽力回装（不删除新增包，不保证精确复原）" };
async function checkPendingUpdate() {
  let pending: any = null;
  try {
    pending = await invoke("getPendingUpdate");
  } catch {
    return; // API 不可用（旧主进程）时静默跳过，不影响正常使用
  }
  pendingTask.value = pending;
  if (!pending) return;
  store.showRecovery(pending.result);
  if (pending.status === "corrupt") {
    store.pushLog({ time: "", level: "error", text: pending.error });
    return;
  }

  const phaseText =
    pending.phase === "backup" ? "备份阶段" : pending.phase === "switch" ? "切换版本阶段" : "更新依赖阶段";
  const when = pending.startedAt ? new Date(pending.startedAt).toLocaleString("zh-CN", { hour12: false }) : "未知时间";
  const target = pending.target ? ` → ${pending.target}` : "";

  const ok = confirm(
    `检测到上次升级没有正常结束\n\n` +
      `开始时间：${when}\n` +
      `中断阶段：${phaseText}\n` +
      `目标版本：${pending.beforeTag || "?"}${target}\n\n` +
      `这通常是应用崩溃或被强制关闭导致的。\n\n` +
      `点击「确定」将环境恢复到升级前的状态；\n` +
      `点击「取消」保持现状（若已切换过版本，环境可能处于中间态）。`
  );
  if (!ok) {
    store.pushLog({
      time: "",
      level: "warn",
      text: `检测到上次升级未完成（${phaseText}），你选择保持现状。任务继续保留，请使用待恢复横幅重试或明确放弃；其他变更保持阻断。`,
    });
    return;
  }

  store.pushLog({ time: "", level: "info", text: `>>> 恢复上次未完成的升级（${phaseText}）...` });
  store.resetProgress();
  const unsub = subscribeLogs("update", (_, raw) => {
    try {
      const e = JSON.parse(raw);
      store.pushLog({ time: e.time, level: e.level, text: e.text });
    } catch {}
  });
  try {
    const res = await invoke("recoverPendingUpdate");
    store.showRecovery(res);
    pendingTask.value = await invoke("getPendingUpdate");
    store.pushLog({
      time: "",
      level: res.success ? "info" : "error",
      text: res.message,
    });
    await refresh();
  } catch (e: any) {
    store.pushLog({ time: "", level: "error", text: `恢复失败: ${e?.message || e}` });
  } finally {
    store.finishProgress();
    unsub();
  }
}

async function refresh() {
  try {
    // 并行请求（主进程有探测缓存+并发去重，不会重复跑探测）
    const [status, detect, backups, systemInfo] = await Promise.all([
      invoke("getStatus"),
      invoke("detect"),
      invoke("listBackups"),
      invoke("getSystemInfo"),
    ]);
    pendingTask.value = await invoke("getPendingUpdate");
    store.status = status;
    store.detect = detect;
    store.backups = backups;
    store.systemInfo = systemInfo;
  } catch (e: any) {
    store.pushLog({ time: "", level: "error", text: `初始化失败: ${e?.message || e}` });
  }
}

// 监听 store 数据首次到达：用于控制"检测中"→淡入的过渡
// IPC 有缓存，refresh 通常 <50ms 就返回——但我们要保证最低 500ms 的占位，
// 否则"检测中"文字几乎看不到，数据就像突然跳出来一样。
// 状态挂到 store 上，让 StatusBar / Dashboard 等子组件直接读取。
const MIN_DETECTING_MS = 500;

function setReadyWithMinDelay() {
  const start = Date.now();
  setTimeout(() => {
    if (store.status) store.statusReady = true;
    if (store.backups) store.backupsReady = true;
    if (store.systemInfo) store.systemInfoReady = true;
  }, Math.max(0, MIN_DETECTING_MS - (Date.now() - start)));
}

// 兜底：一旦 store 任意一项赋值（子页面调 refresh 触发的），也立即认为 ready
watch(() => store.status, (v) => { if (v) store.statusReady = true; });
watch(() => store.systemInfo, (v) => { if (v) store.systemInfoReady = true; });
watch(() => store.backups, (v) => { if (v) store.backupsReady = true; });

// 切页时：① 滑动导航指示器；② 重放各页卡片/按钮入场（dash-stagger & btn-xform-slide）
watch(
  () => store.currentPage,
  () => {
    requestAnimationFrame(() => updateIndicator());
    nextTick(() => {
      document.querySelectorAll(".dash-stagger, .btn-xform-slide").forEach((el) => {
        const cls = ["dash-stagger", "btn-xform-slide"].filter((c) => el.classList.contains(c));
        if (!cls.length) return;
        cls.forEach((c) => el.classList.remove(c));
        void (el as HTMLElement).offsetWidth;
        cls.forEach((c) => el.classList.add(c));
      });
    });
  },
  { flush: "post" }
);
</script>

<template>
  <!-- LUMEN 黑色主题背景舞台：视频 + 网格 + 节点 + 连线（fixed 置于内容之下） -->
  <div class="lumen-stage" aria-hidden="true">
    <video
      src="/lumen-bg.mp4"
      autoplay
      muted
      loop
      playsinline
      class="anim-fade-in"
    />
    <!-- 网格线 -->
    <div
      v-for="(p, i) in verticalLines"
      :key="'v' + p"
      class="lumen-grid-v"
      :style="{ left: p, animationDelay: `${600 + i * 100}ms` }"
    />
    <div
      v-for="(p, i) in horizontalLines"
      :key="'h' + p"
      class="lumen-grid-h"
      :style="{ top: p, animationDelay: `${800 + i * 150}ms` }"
    />
    <!-- 网格交点十字标记 -->
    <template v-for="(top, hi) in horizontalLines" :key="'c' + top">
      <div
        v-for="(left, vi) in verticalLines"
        :key="top + left"
        class="lumen-node-mark anim-scale-in"
        :style="{ top, left, animationDelay: `${1000 + (hi * verticalLines.length + vi) * 80}ms` }"
      />
    </template>
    <!-- 连线（LUMEN 同款折线：polyline） -->
    <svg
      v-for="(c, i) in connectors"
      :key="`conn-${i}`"
      class="absolute inset-0 h-full w-full anim-fade-in"
      :style="{ animationDelay: `${c.delay}ms` }"
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
    >
      <polyline
        :points="c.points.map(p => `${p.x},${p.y}`).join(' ')"
        class="lumen-connector anim-draw-line"
        vector-effect="non-scaling-stroke"
        fill="none"
      />
    </svg>
    <!-- 节点方块 + 标签（仅桌面端 + 仅在概览页显示，贴合 Dashboard 实际内容） -->
    <div v-if="store.currentPage === 'dashboard'" class="hidden md:block">
      <div
        v-for="node in nodes"
        :key="node.title"
        class="lumen-node anim-scale-in"
        :class="node.square"
        :style="{ animationDelay: `${node.squareDelay}ms` }"
      />
      <div
        v-for="node in nodes"
        :key="'l' + node.title"
        class="lumen-node-label absolute"
        :class="[node.label, node.labelClass]"
        :style="{ animationDelay: `${node.labelDelay}ms` }"
      >
        <span class="t">{{ node.title }}</span>
        <p class="d">{{ node.description }}</p>
      </div>

      <!-- 底部信息小卡片（lumen 同款） -->
      <div
        v-for="f in stageFooters"
        :key="f.tag"
        class="lumen-stage-footer absolute"
        :class="f.style"
        :style="{ animationDelay: `${f.delay}ms` }"
      >
        <div class="tag">{{ f.tag }}</div>
        <p class="desc">{{ f.text }}</p>
      </div>
    </div>
  </div>

  <div class="relative z-10 h-full flex flex-col">
    <!-- floria 式顶栏：max-w-7xl flex justify-between rounded-full px-2 py-2 -->
    <!-- app-drag：无边框窗口拖拽区；内部交互元素 app-no-drag 恢复点击 -->
    <header class="sticky top-0 z-30 px-4 pt-3 app-drag">
      <div
        class="animate-fade-up mx-auto max-w-6xl px-2 py-2 grid grid-cols-[1fr_auto_1fr] items-center gap-3"
      >
        <!-- Logo（floria 原版）：w-10 h-10 rounded-full bg-white text-black -->
        <div class="flex items-center gap-3 pl-1 pr-3 shrink-0 app-no-drag cursor-pointer">
          <div
            class="w-10 h-10 rounded-full bg-paper text-void flex items-center justify-center"
          >
            <span class="text-[15px] font-semibold tracking-tight">C</span>
          </div>
          <div class="hidden sm:block leading-tight">
            <div class="text-paper font-medium text-[14px] tracking-tight">ComfyUpdater</div>
            <div class="text-paper-faint text-[9px] uppercase tracking-[0.22em]">portable guard</div>
          </div>
        </div>

        <!-- 导航：选中态用白底黑字药丸（floria 主按钮同款，一眼可辨），
             下方滑动指示器 tab-indicator 跟随选中项平滑滑动 + 轻微水平拉伸回弹 -->
        <nav ref="navRef" class="hidden md:flex items-center gap-1.5 flex-1 justify-center app-no-drag relative min-w-fit whitespace-nowrap">
          <!-- 滑动指示器（绝对定位，置于按钮之下，z-0） -->
          <span
            class="tab-indicator absolute z-0 top-1/2 -translate-y-1/2 rounded-full bg-paper pointer-events-none"
            :style="{
              left: indicatorLeft + 'px',
              width: indicatorWidth + 'px',
              opacity: indicatorWidth ? 1 : 0,
            }"
          >
            <span class="tab-indicator-fill" :class="{ 'is-stretching': isStretching }"></span>
          </span>

          <button
            v-for="item in nav"
            :key="item.id"
            :data-tab-id="item.id"
            @click="!store.operationActive && (store.currentPage = item.id as any)"
            :disabled="store.operationActive"
            class="group relative z-10 flex items-center gap-1.5 px-4 py-2 rounded-full text-sm font-semibold transition-colors duration-300"
            :class="
              store.operationActive
                ? 'cursor-not-allowed opacity-50 text-paper-dim'
                : store.currentPage === item.id
                  ? '!text-void font-bold cursor-pointer'
                  : 'text-paper-dim hover:text-paper hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer'
            "
          >
            <component
              :is="item.icon"
              :stroke-width="1.75"
              class="w-4 h-4"
            />
            {{ item.label }}
          </button>
        </nav>

        <!-- 右侧占位：与左侧 logo 区域视觉等重，确保 nav 在窗口水平正中央 -->
        <div class="w-[120px] shrink-0 justify-self-end"></div>
      </div>

      <!-- 右侧控制：固定贴窗口右上角（主题切换 + 窗口三键，符合 Windows 软件操作习惯） -->
      <div class="fixed top-1.5 right-2 z-40 flex items-center gap-1 pr-1 app-no-drag">
        <button
          @click="store.toggleTheme()"
          class="w-9 h-9 rounded-full flex items-center justify-center text-paper-dim hover:bg-black/5 dark:hover:bg-white/10 hover:text-paper transition-colors duration-200 active:scale-95 cursor-pointer"
          :title="store.theme === 'dark' ? '切换到浅色' : '切换到深色'"
        >
          <Moon v-if="store.theme === 'dark'" :stroke-width="1.5" class="w-4 h-4" />
          <Sun v-else :stroke-width="1.5" class="w-4 h-4" />
        </button>
        <button
          @click="winControl('minimize')"
          class="w-9 h-9 rounded-full flex items-center justify-center text-paper-dim hover:bg-black/5 dark:hover:bg-white/10 hover:text-paper transition-colors duration-200 active:scale-95 cursor-pointer"
          title="最小化"
        >
          <Minus :stroke-width="1.5" class="w-4 h-4" />
        </button>
        <button
          @click="toggleMaximize()"
          class="w-9 h-9 rounded-full flex items-center justify-center text-paper-dim hover:bg-black/5 dark:hover:bg-white/10 hover:text-paper transition-colors duration-200 active:scale-95 cursor-pointer"
          :title="store.isMaximized ? '向下还原' : '最大化'"
        >
          <Minimize2 v-if="store.isMaximized" :stroke-width="1.5" class="w-4 h-4" />
          <Maximize v-else :stroke-width="1.5" class="w-4 h-4" />
        </button>
        <button
          @click="winControl('close')"
          class="w-9 h-9 rounded-full flex items-center justify-center text-paper-dim hover:bg-bad/20 hover:text-bad transition-colors duration-200 active:scale-95 cursor-pointer"
          title="关闭"
        >
          <X :stroke-width="1.5" class="w-4 h-4" />
        </button>
      </div>
    </header>

    <!-- 全局「操作进行中」横幅：升级/备份/还原等长流程期间常驻显示，
         即使切到非版本页也能一眼知道后台在跑操作，避免误触二次操作。 -->
    <Transition name="banner">
      <div
        v-if="store.operationActive"
        class="sticky top-[60px] z-20 mx-auto max-w-6xl px-4"
      >
        <div
          class="flex items-center gap-2.5 px-4 py-2 rounded-xl border border-accent/40 bg-accent/10 text-accent text-[12.5px] font-medium backdrop-blur-sm"
        >
          <span class="relative flex h-2.5 w-2.5 shrink-0">
            <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent/60"></span>
            <span class="relative inline-flex h-2.5 w-2.5 rounded-full bg-accent"></span>
          </span>
          <span class="flex-1 min-w-0 truncate">
            {{ store.progress.label || "操作进行中，请勿关闭或切换页面…" }}
          </span>
          <span class="shrink-0 font-mono text-[11px] text-accent/80">
            {{ Math.round(store.progress.percent) }}%
          </span>
        </div>
      </div>
    </Transition>

    <section class="mx-auto max-w-6xl px-4 text-sm" v-if="pendingTask || store.recoveryResult">
      <div v-if="pendingTask" role="alert">
        <p>待恢复任务：{{ pendingTask.status === 'corrupt' ? pendingTask.error : '环境可能处于中间态，新的环境变更已阻断。' }}</p>
        <p>中断目录替换不能自动续接时，请保留 .comfyup-restore-* 目录与记录，人工检查；不要删除后盲目重试。</p>
        <button :disabled="store.operationActive || pendingTask.status === 'corrupt'" @click="checkPendingUpdate">重试恢复</button>
        <button :disabled="store.operationActive || pendingTask.status === 'corrupt'" @click="abandonPending">明确放弃（需确认，保留记录）</button>
        <button @click="store.currentPage = 'dashboard'">查看日志</button>
      </div>
      <div v-if="store.recoveryResult" role="status">
        <p>{{ store.recoveryResult.message }}</p>
        <span v-for="(label, key) in componentLabels" :key="key" class="mr-4">{{ label }}：{{ resultLabels[store.recoveryResult[key]] || '未知' }}</span>
      </div>
    </section>
    <div v-if="acceptance.enabled" role="alert" style="background:#facc15;color:#111;padding:10px 20px;font-weight:700;z-index:50;overflow-wrap:anywhere">
      隔离验收 / TEST MODE — 安全 fixture，非真实环境；仅允许本次临时 fixture 的管理操作；真实网络、进程执行及用户环境访问已禁用<br>
      <small>{{ acceptance.root }}</small>
    </div>
    <!-- StatusBar（细线，非粘性大栏） -->
    <StatusBar />

    <!-- 内容区：KeepAlive 缓存页面 + out-in 衔接过渡（快速点击不卡顿、切换有滑入感） -->
    <main class="flex-1 min-h-0 overflow-y-auto px-4 sm:px-6 pb-10">
      <KeepAlive>
          <Dashboard v-if="store.currentPage === 'dashboard'" :refresh="refresh" />
          <Versions v-else-if="store.currentPage === 'versions'" :key="'versions'" :refresh="refresh" />
          <Backups v-else-if="store.currentPage === 'backups'" :refresh="refresh" />
          <Settings v-else-if="store.currentPage === 'settings'" :refresh="refresh" />
          <Help v-else-if="store.currentPage === 'help'" />
          <Management v-else-if="store.currentPage === 'management'" />
      </KeepAlive>
    </main>
  </div>
</template>

<style scoped>
/* 页面切换衔接（对齐 LUMEN 的自然观感）：
   · 旧页瞬间离场（不淡出、不黑屏），避免 opacity:0→0 的"闪一下"；
   · 新页只做纯淡入（去掉 translateY 位移），不再整体下沉回弹，避免抖动感；
   · 时长 0.45s + 强 ease-out(cubic-bezier(0.16,1,0.3,1))，柔和自然淡入。 */
.page-leave-active {
  transition: none;
}
.page-enter-active {
  transition: opacity 0.5s cubic-bezier(0.16, 1, 0.3, 1);
}
.page-enter-from {
  opacity: 0;
}

/* 全局操作横幅：下滑淡入 + 轻微位移，消失时上浮淡出 */
.banner-enter-active,
.banner-leave-active {
  transition: opacity 0.35s cubic-bezier(0.16, 1, 0.3, 1),
    transform 0.35s cubic-bezier(0.16, 1, 0.3, 1);
}
.banner-enter-from,
.banner-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}

/* 顶部导航滑动指示器：translateX + width 平滑滑动（tab 同款弹性曲线） */
.tab-indicator {
  height: 36px;
  background: rgb(var(--c-paper));
  box-shadow: 0 2px 12px -2px rgba(0, 0, 0, 0.18);
  transition: left 0.42s cubic-bezier(0.34, 1.56, 0.5, 1),
              width 0.42s cubic-bezier(0.34, 1.56, 0.5, 1),
              opacity 0.2s ease;
  overflow: hidden;
}
/* 内层用于"拉伸回弹"：宽度由外层决定，内层只做 scaleX 微弹，不影响文字布局 */
.tab-indicator-fill {
  display: block;
  width: 100%;
  height: 100%;
  transform-origin: center;
  transition: transform 0.4s cubic-bezier(0.34, 1.56, 0.5, 1);
}
.tab-indicator-fill.is-stretching {
  transform: scaleX(1.08);
}
</style>

