/** @type {import('tailwindcss').Config} */
export default {
  darkMode: "class",
  content: ["./index.html", "./src/renderer/**/*.{vue,ts}"],
  theme: {
    extend: {
      colors: {
        // 由 CSS 变量驱动，明暗通过 .dark/.light 切换
        void: "rgb(var(--c-void) / <alpha-value>)",
        ink: {
          900: "rgb(var(--c-ink-900) / <alpha-value>)",
          800: "rgb(var(--c-ink-800) / <alpha-value>)",
          700: "rgb(var(--c-ink-700) / <alpha-value>)",
          600: "rgb(var(--c-ink-600) / <alpha-value>)",
          500: "rgb(var(--c-ink-500) / <alpha-value>)",
        },
        accent: {
          DEFAULT: "rgb(var(--accent) / <alpha-value>)",
          soft: "rgb(var(--accent-soft) / <alpha-value>)",
        },
        paper: {
          DEFAULT: "rgb(var(--c-paper) / <alpha-value>)",
          dim: "rgb(var(--c-paper-dim) / <alpha-value>)",
          faint: "rgb(var(--c-paper-faint) / <alpha-value>)",
        },
        ok: "#10b981", /* emerald-500（floria accent 系） */
        warn: "#FBBF24",
        bad: "#F87171",
        hairline: "rgb(var(--c-hairline) / <alpha-value>)",
      },
      fontFamily: {
        sans: ["Inter", "PingFang SC", "system-ui", "sans-serif"],
        body: ["Inter", "PingFang SC", "system-ui", "sans-serif"],
        heading: ["Instrument Serif", "Georgia", "serif"],
        serif: ["Instrument Serif", "Georgia", "serif"],
        mono: ["JetBrains Mono", "SFMono-Regular", "Menlo", "monospace"],
      },
      borderRadius: {
        shell: "1.5rem", /* floria rounded-3xl */
        core: "1.5rem",
        pill: "9999px",
      },
      boxShadow: {
        ambient: "0 24px 70px -24px rgba(0,0,0,0.55)",
        "inner-hi": "inset 0 1px 1px rgba(255,255,255,0.06)",
      },
      transitionTimingFunction: {
        spring: "cubic-bezier(0.16, 1, 0.3, 1)", // floria 原版 expo-out
      },
      keyframes: {
        "fade-up": {
          "0%": { opacity: "0", transform: "translateY(10px)" },
          "100%": { opacity: "1", transform: "translateY(0)" },
        },
        "fade-in": {
          "0%": { opacity: "0" },
          "100%": { opacity: "1" },
        },
      },
      animation: {
        "fade-up": "fade-up 0.7s cubic-bezier(0.16,1,0.3,1) both",
        "fade-in": "fade-in 0.5s ease both",
      },
    },
  },
  plugins: [require("tailwindcss-animate")],
};
