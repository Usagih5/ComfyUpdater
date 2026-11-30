<script setup lang="ts">
import { ref, watch, nextTick, onMounted, onBeforeUnmount, onActivated } from 'vue';
const props = defineProps<{ modelValue: string; tabs: string[][] }>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const nav = ref<HTMLElement>();
const left = ref(0), width = ref(0), stretching = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
let observer: ResizeObserver | undefined;
function update(immediate = false) {
  const el = nav.value?.querySelector<HTMLElement>('[aria-selected="true"]');
  if (!el || !nav.value) return;
  left.value = el.getBoundingClientRect().left - nav.value.getBoundingClientRect().left + nav.value.scrollLeft;
  width.value = el.getBoundingClientRect().width;
  if (!immediate) { stretching.value = true; clearTimeout(timer); timer = setTimeout(() => stretching.value = false, 220); }
}
watch(() => props.modelValue, () => nextTick(() => update()));
onMounted(() => { observer = new ResizeObserver(() => update(true)); if (nav.value) observer.observe(nav.value); nextTick(() => update()); });
onActivated(() => nextTick(() => update(true)));
onBeforeUnmount(() => { observer?.disconnect(); clearTimeout(timer); });
function key(event: KeyboardEvent, index: number) {
  if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
  event.preventDefault();
  const target = event.key === 'Home' ? 0 : event.key === 'End' ? props.tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + props.tabs.length) % props.tabs.length;
  emit('update:modelValue', props.tabs[target][0]);
  nav.value?.querySelectorAll<HTMLButtonElement>('button')[target]?.focus();
}
</script>
<template><nav ref="nav" role="tablist" aria-label="管理中心页面" class="management-tabs"><span aria-hidden="true" data-testid="management-tab-indicator" class="tab-indicator absolute z-0 top-1/2 -translate-y-1/2 rounded-full bg-paper pointer-events-none" :style="{left:left+'px',width:width+'px',opacity:width?1:0}"><span class="tab-indicator-fill" :class="{'is-stretching':stretching}" /></span><button v-for="([id,label],index) in tabs" :key="id" role="tab" :tabindex="modelValue===id?0:-1" :data-testid="`manage-${id}`" :aria-selected="modelValue===id" @click="emit('update:modelValue',id)" @keydown="key($event,index)">{{label}}</button></nav></template>
<style scoped>
.management-tabs { position:relative; }
.management-tabs button { position:relative; z-index:1; transition:color .3s; }
.management-tabs button[aria-selected=true] { background:transparent; color:rgb(var(--c-void)); font-weight:700; }
.tab-indicator { height:36px; background:rgb(var(--c-paper)); box-shadow:0 2px 12px -2px rgba(0,0,0,.18); transition:left .42s cubic-bezier(.34,1.56,.5,1),width .42s cubic-bezier(.34,1.56,.5,1),opacity .2s ease; overflow:hidden; }
.tab-indicator-fill { display:block; width:100%; height:100%; transform-origin:center; transition:transform .4s cubic-bezier(.34,1.56,.5,1); }
.tab-indicator-fill.is-stretching { transform:scaleX(1.08); }
</style>
