<script setup lang="ts" generic="T extends string">
import { ref, computed, nextTick, onMounted, onBeforeUnmount, onDeactivated, watch, useId } from 'vue';
import { Check, ChevronDown, GitCommit } from 'lucide-vue-next';
defineOptions({ inheritAttrs:false });
const props = defineProps<{ modelValue:T; label?:string; options:ReadonlyArray<{value:T;label:string;disabled?:boolean}>; disabled?:boolean }>();
const emit = defineEmits<{ 'update:modelValue':[value:T]; change:[value:T] }>();
const id = useId(), open = ref(false), active = ref(0), trigger = ref<HTMLButtonElement>(), popup = ref<HTMLElement>();
const position = ref({left:'0px',top:'0px',width:'0px',maxHeight:'240px'});
const selected = computed(() => props.options.find(o => o.value === props.modelValue)?.label || '请选择');
function close(focus=false) { open.value=false; if(focus) trigger.value?.focus(); }
async function place() {
  const r = trigger.value?.getBoundingClientRect();
  if (!r || !open.value) return;
  const edge = 6, gap = 8;
  const width = Math.max(0, Math.min(r.width, innerWidth - edge * 2));
  // Render at the final width before measuring wrapped option content.
  position.value = { left: Math.max(edge, Math.min(r.left, innerWidth - width - edge)) + 'px', top: edge + 'px', width: width + 'px', maxHeight: '240px' };
  await nextTick();
  const el = popup.value;
  if (!el || !open.value) return;
  const below = Math.max(0, innerHeight - r.bottom - gap - edge);
  const above = Math.max(0, r.top - gap - edge);
  const desired = Math.min(240, el.scrollHeight + el.offsetHeight - el.clientHeight);
  const useBelow = desired <= below || below >= above;
  position.value.maxHeight = Math.min(240, useBelow ? below : above) + 'px';
  await nextTick();
  if (!popup.value || !open.value) return;
  // offsetHeight excludes the dropdown's enter transform; align its real edge.
  const height = popup.value.offsetHeight;
  const top = useBelow ? r.bottom + gap : r.top - gap - height;
  position.value.top = Math.max(edge, Math.min(top, innerHeight - height - edge)) + 'px';
}
function focusActive() { nextTick(() => popup.value?.querySelectorAll<HTMLButtonElement>('[role=option]')[active.value]?.focus()); }
function show() { if(props.disabled || trigger.value?.matches(':disabled'))return; open.value=true; void place().then(focusActive); active.value=Math.max(0,props.options.findIndex(o=>o.value===props.modelValue&&!o.disabled)); if(props.options[active.value]?.disabled) active.value=props.options.findIndex(o=>!o.disabled); focusActive(); }
function choose(index:number) { const option=props.options[index]; if(!option || option.disabled || props.disabled)return; emit('update:modelValue',option.value); emit('change',option.value); close(true); }
function key(e:KeyboardEvent) { if(e.key==='Escape'){e.preventDefault();close(true);return;} if(e.key==='Tab'){close();return;} if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){e.preventDefault();if(!open.value){show();return;} const enabled=props.options.map((o,i)=>o.disabled?-1:i).filter(i=>i>=0); const current=enabled.indexOf(active.value); active.value=e.key==='Home'?enabled[0]:e.key==='End'?enabled[enabled.length-1]:enabled[(current+(e.key==='ArrowDown'?1:-1)+enabled.length)%enabled.length]; focusActive();} else if(e.key==='Enter'||e.key===' '){e.preventDefault();open.value?choose(active.value):show();} }
function outside(e:PointerEvent) { if(!trigger.value?.contains(e.target as Node)&&!popup.value?.contains(e.target as Node))close(); }
function scroll(e:Event) { if(open.value&&!popup.value?.contains(e.target as Node))close(); }
onMounted(()=>{document.addEventListener('pointerdown',outside);window.addEventListener('resize',place);window.addEventListener('scroll',scroll,true);});
onBeforeUnmount(()=>{document.removeEventListener('pointerdown',outside);window.removeEventListener('resize',place);window.removeEventListener('scroll',scroll,true);});
onDeactivated(()=>close()); watch(()=>props.disabled,v=>{if(v)close();});
</script>
<template><div class="management-select"><label v-if="label" :id="id+'-label'" :for="id">{{label}}</label><button v-bind="$attrs" :id="id" ref="trigger" type="button" class="version-select-trigger" :class="{'version-select-open':open}" :disabled="disabled" aria-haspopup="listbox" :aria-expanded="open" :aria-controls="id+'-list'" :aria-labelledby="(label?id+'-label ':'')+id+'-value'" @click="open?close():show()" @keydown="key"><span :id="id+'-value'" class="truncate">{{selected}}</span><ChevronDown :stroke-width="1.5" class="w-4 h-4 text-paper-dim shrink-0 transition-transform duration-300" :class="{'rotate-180':open}" /></button><Teleport to="body"><Transition name="dropdown"><div v-if="open" :id="id+'-list'" ref="popup" role="listbox" :aria-labelledby="label?id+'-label':undefined" class="management-select-popup version-select-dropdown" :style="position" @keydown="key"><button v-for="(option,index) in options" :key="option.value" type="button" role="option" :data-value="option.value" :aria-selected="modelValue===option.value" :disabled="option.disabled" :tabindex="active===index?0:-1" class="version-select-option w-full" :class="modelValue===option.value?'version-select-active':'version-select-idle'" @focus="active=index" @click="choose(index)"><GitCommit :stroke-width="1.5" class="w-3.5 h-3.5 text-paper shrink-0" /><span class="min-w-0">{{option.label}}</span><Check v-if="modelValue===option.value" class="icon-emph w-3.5 h-3.5 text-ok shrink-0 self-center" /></button><p v-if="!options.length">暂无选项</p></div></Transition></Teleport></div></template>
<style scoped>
.management-select { display:grid; gap:8px; min-width:0; }
.management-select-popup { position:fixed!important; right:auto!important; z-index:1000!important; overflow-y:auto!important; }
.management-select-popup button:focus-visible { outline:2px solid rgb(var(--accent)); outline-offset:-2px; }
.management-select-popup button:disabled { opacity:.5; cursor:not-allowed; }
.version-select-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  width: 100%;
  height: 2.75rem;
  padding: 0 1rem;
  border-radius: 9999px;
  font-size: 13px;
  color: rgb(var(--c-paper) / 0.85);
  background: rgb(var(--c-void) / 0.25);
  border: 1px solid rgb(var(--c-paper) / 0.18);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  transition: border-color 0.3s cubic-bezier(0.16, 1, 0.3, 1),
    background-color 0.3s cubic-bezier(0.16, 1, 0.3, 1);
}
.version-select-trigger:hover:not(:disabled) {
  background: rgb(var(--c-paper) / 0.04);
  border-color: rgb(var(--c-paper) / 0.3);
}
.version-select-trigger:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.version-select-open {
  border-color: rgb(var(--accent) / 0.5);
  background: rgb(var(--c-void) / 0.4);
}

.version-select-dropdown {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  right: 0;
  width: 100%;
  z-index: 50;
  border-radius: 16px;
  background: rgb(var(--c-void) / 0.85);
  border: 1px solid rgb(var(--c-paper) / 0.12);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  box-shadow: 0 24px 50px -16px rgba(0, 0, 0, 0.6);
  overflow: hidden;
  padding: 4px 6px;
}

.version-select-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  min-width: 0;
  padding: 11px 16px;
  margin: 2px 0;
  border-radius: 14px;
  /* 弹层 Teleport 到 body 后不再继承管理区 13px 上下文，必须显式声明与版本页一致 */
  font-size: 13px;
  line-height: 1.5;
  text-align: left;
  color: rgb(var(--c-paper) / 0.75);
  transition: background-color 0.2s ease, color 0.2s ease;
}
.version-select-option:hover {
  background: rgb(var(--c-paper) / 0.06);
  color: rgb(var(--c-paper) / 0.95);
}
.version-select-active {
  background: rgb(var(--c-paper) / 0.12);
  color: rgb(var(--c-paper) / 0.95);
  border: 1px solid rgb(var(--c-paper) / 0.2);
}
.version-select-idle {
  border: 1px solid transparent;
}

/* 浅色主题下版本选择下拉增强可读性 */
:global(:root.light) .version-select-trigger {
  background: rgba(0, 0, 0, 0.06);
  border-color: rgba(0, 0, 0, 0.2);
  color: rgb(var(--c-paper));
}
:global(:root.light) .version-select-trigger:hover:not(:disabled) {
  background: rgba(0, 0, 0, 0.09);
  border-color: rgba(0, 0, 0, 0.3);
}
:global(:root.light) .version-select-open {
  background: rgba(0, 0, 0, 0.09);
  border-color: rgb(var(--c-paper) / 0.35);
}
:global(:root.light) .version-select-dropdown {
  background: rgb(var(--c-ink-900));
  border-color: rgba(0, 0, 0, 0.12);
  box-shadow: 0 24px 50px -16px rgba(0, 0, 0, 0.2);
}
:global(:root.light) .version-select-option {
  color: rgb(var(--c-paper) / 0.75);
}
:global(:root.light) .version-select-option:hover {
  background: rgba(0, 0, 0, 0.05);
  color: rgb(var(--c-paper));
}
:global(:root.light) .version-select-active {
  background: rgba(0, 0, 0, 0.1);
  border-color: rgba(0, 0, 0, 0.22);
  color: rgb(var(--c-paper));
}

.dropdown-enter-active,
.dropdown-leave-active {
  transition: opacity 0.2s ease, transform 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}
.dropdown-enter-from,
.dropdown-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}

</style>
