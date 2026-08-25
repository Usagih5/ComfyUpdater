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
export type RevealVariant = "up" | "down" | "left" | "right" | "scale" | "fade";

interface RevealOpts {
  variant?: RevealVariant;
  delay?: number;
}

export const vReveal: Directive<HTMLElement, RevealOpts | undefined> = {
  mounted(el, binding) {
    const o = binding.value || {};
    const variant = o.variant ?? "up";
    const delay = Math.min(o.delay ?? 0, 240);

    // 减少动态效果：直接显示，不添加动画类
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      return;
    }

    el.style.animationDelay = `${delay}ms`;
    el.classList.add("reveal-anim", `reveal-${variant}`);
  },
};
