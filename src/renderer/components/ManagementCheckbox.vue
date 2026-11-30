<script setup lang="ts">
import { Check } from 'lucide-vue-next';
defineOptions({inheritAttrs:false});
defineProps<{modelValue:boolean;disabled?:boolean}>();
const emit=defineEmits<{'update:modelValue':[value:boolean]}>();
</script>
<template><label class="management-check flex items-center gap-3 text-[13px] text-paper-dim cursor-pointer group"><input v-bind="$attrs" type="checkbox" :checked="modelValue" :disabled="disabled" @change="emit('update:modelValue',($event.target as HTMLInputElement).checked)" /><span aria-hidden="true" class="check-visual w-5 h-5 rounded-full flex items-center justify-center border transition-all duration-300 shrink-0" :class="modelValue?'bg-paper border-transparent':'check-idle'"><Check v-if="modelValue" class="icon-emph w-3 h-3 text-void" /></span><span><slot /></span></label></template>
<style scoped>
.management-check { position:relative; }
.management-check input { position:absolute; opacity:0; width:20px; height:20px; }
.management-check input:focus-visible + .check-visual { outline:2px solid rgb(var(--accent)); outline-offset:3px; }
.management-check:has(input:disabled) { opacity:.5; cursor:not-allowed; }
</style>
