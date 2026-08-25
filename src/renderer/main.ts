import { createApp } from "vue";
import App from "./App.vue";
import "./style.css";
import { store, applyTheme } from "./store";
import { vReveal } from "./directives/reveal";

// 启动前先应用主题，避免首帧闪烁
applyTheme(store.theme);

createApp(App).directive("reveal", vReveal).mount("#app");
