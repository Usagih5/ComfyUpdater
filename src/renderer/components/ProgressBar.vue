<script setup lang="ts">
defineProps<{ steps: string[]; current: number }>();
</script>

<template>
  <div class="flex items-center gap-2 flex-wrap">
    <template v-for="(s, i) in steps" :key="i">
      <div
        class="flex items-center gap-2 px-3 py-1.5 rounded-pill text-[12px] transition-all duration-700 ease-spring border"
        :class="
          i < current
            ? 'step-done'
            : i === current
            ? 'step-active'
            : 'step-idle border-transparent'
        "
      >
        <span
          class="w-4 h-4 rounded-pill flex items-center justify-center text-[10px] transition-all duration-500"
          :class="i <= current ? 'step-num-active' : 'bg-transparent'"
        >
          {{ i + 1 }}
        </span>
        {{ s }}
      </div>
      <span v-if="i < steps.length - 1" class="text-paper-faint/40">→</span>
    </template>
  </div>
</template>
