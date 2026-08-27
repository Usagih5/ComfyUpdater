import type { Directive } from "vue";

// floria 式滚动衔接动画：元素初始隐藏（位移/缩放），进入视口后一次性播放
// 关键修正（修复“图标/内容闪一下就消失”）：
// · <main> 是 overflow-y-auto 的独立滚动容器，且页面用 <KeepAlive> 缓存，
//   纯 JS 控制 opacity 的 transition 在首次挂载/切换时不可靠，容易导致
//   元素被永久置为 opacity:0。
// · 因此改用 CSS @keyframes + animation-fill-mode: forwards：
//   mounted 时只负责添加一个动画类，动画结束态天然就是 opacity:1，
//   不依赖任何 JS 回调、observer 或 transitionend 事件。
// · 即使 JS 只成功执行了 addClass，或页面切换/缓存导致 mounted 重复/不触发，
//   元素最终都必然可见。
// · 尊重 prefers-reduced-motion：直接显示，不做动画。
//
// 动画时序与页面切换（.page 淡入）协调说明：
// · 默认 variant 为 "fade"（仅透明度过渡，无位移）。位移类动画（up/down…）
//   在快速切换 tab 时容易与页面淡入叠加产生“抖动/回弹”，故默认关闭位移。
// · 仅当显式指定 variant（如 v-reveal="{ variant:'up' }"）时才启用位移。
export type RevealVariant = "up" | "down" | "left" | "right" | "scale" | "fade";

interface RevealOpts {
  variant?: RevealVariant;
  delay?: number;
}

export const vReveal: Directive<HTMLElement, RevealOpts | undefined> = {
  mounted(el, binding) {
    const o = binding.value || {};
    // 默认 up：LUMEN 同款 fade-up 风格（轻微上移滑入），自然不突兀
    const variant = o.variant ?? "up";
    // 错峰上限收敛到 80ms：过大的错峰（原 180ms，配合页面各处 40~290ms 的调用值）
    // 会让元素在不同时间点「一个一个蹦出」，视觉上杂乱、一顿一顿。
    // 收敛后所有元素几乎同步轻轻浮入（floria 式丝滑），消除错峰抖动。
    const delay = Math.min(o.delay ?? 0, 80);

    // 减少动态效果：直接显示，不添加动画类
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      return;
    }

    // 页面级淡入模式：元素位于带 .page-fade-only / .page-fade-float 的容器内时，
    // 淡入完全交给外层 .page 的单一 opacity 过渡，本指令不再叠加自身的
    // opacity 0→1 动画。否则两层 opacity 曲线相乘会产生忽明忽暗的“闪烁”。
    // （KeepAlive 第二次切回时也不会出现里外层表现不一致）
    if (el.closest(".page-fade-only, .page-fade-float")) {
      return;
    }

    // KeepAlive 场景下，组件被缓存后再次激活时 mounted 不再触发，
    // 但 .reveal-anim 类仍留在 DOM 上。若每次切换都重新加类，会叠加在
    // 页面 .page 切换动画之上，造成“整体下沉再弹回”的怪异观感。
    // 因此用一个标记位保证动画只真正播放一次（首次挂载）。
    if ((el as any).__revealPlayed) return;
    (el as any).__revealPlayed = true;

    el.style.animationDelay = `${delay}ms`;
    el.classList.add("reveal-anim", `reveal-${variant}`);
  },
};
