import type { Directive } from "vue";

// floria 式滚动衔接动画：元素初始隐藏（位移/缩放），进入视口后一次性播放
// 性能与正确性要点：
// · IntersectionObserver 的 root 显式绑定应用内部滚动容器 <main>，
//   修复早期 root:null 与内部滚动容器不匹配导致的卡顿/误判
// · 触发后立即 unobserve（one-shot），绝不重复触发
// · 配合 KeepAlive 页面缓存：切回已看过的页面不重播动画，瞬时呈现
// · 仅过渡 opacity/transform，结束后释放 will-change 合成层
export type RevealVariant = "up" | "down" | "left" | "right" | "scale" | "fade";

interface RevealOpts {
  variant?: RevealVariant;
  y?: number;
  x?: number;
  scale?: number;
  delay?: number;
}

// floria 原版缓动：[0.16, 1, 0.3, 1]（expo-out，前快后缓，从其 JS chunk 提取）
const EASE = "cubic-bezier(0.16, 1, 0.3, 1)";
let io: IntersectionObserver | null = null;

function observer(): IntersectionObserver {
  if (!io) {
    io = new IntersectionObserver(
      (entries, obs) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          play(entry.target as HTMLElement);
          obs.unobserve(entry.target); // one-shot（对应 framer viewport.once）
        }
      },
      {
        root: document.querySelector("main"),
        threshold: 0.06,
        // 对应 framer viewport.margin:"-100px"：元素进入视口底部 80px 后才触发
        rootMargin: "0px 0px -80px 0px",
      }
    );
  }
  return io;
}

function play(el: HTMLElement) {
  const delay = Number(el.dataset.revealDelay || 0);
  el.style.transition = `opacity 0.45s ${EASE} ${delay}ms, transform 0.45s ${EASE} ${delay}ms`;
  el.style.opacity = "1";
  el.style.transform = "none";
  const done = () => {
    el.style.transition = "";
    el.removeEventListener("transitionend", done);
  };
  el.addEventListener("transitionend", done);
}

export const vReveal: Directive<HTMLElement, RevealOpts | undefined> = {
  mounted(el, binding) {
    // 尊重系统减弱动态效果设置
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

    const o = binding.value || {};
    const variant: RevealVariant = o.variant ?? "up";
    el.style.opacity = "0";
    switch (variant) {
      case "fade":
        break;
      case "down":
        el.style.transform = `translateY(${-(o.y ?? 24)}px)`;
        break;
      case "left":
        el.style.transform = `translateX(${-(o.x ?? 36)}px)`;
        break;
      case "right":
        el.style.transform = `translateX(${o.x ?? 36}px)`;
        break;
      case "scale":
        el.style.transform = `scale(${o.scale ?? 0.95})`;
        break;
      default:
        el.style.transform = `translateY(${o.y ?? 26}px)`;
    }
    el.dataset.revealDelay = String(Math.min(o.delay ?? 0, 240));
    observer().observe(el);
  },
  unmounted(el) {
    io?.unobserve(el);
  },
};
