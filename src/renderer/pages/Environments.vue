<script setup lang="ts">
import { ref } from 'vue';
import type { WorkspaceService, WorkspaceState } from '../../main/core/workspaces';
const props = defineProps<{ api?: WorkspaceService }>();
const state = ref<WorkspaceState>({ version: 1, activeId: null, workspaces: [], transactions: [] });
const root = ref(''), name = ref(''), tag = ref<'stable' | 'experimental'>('experimental'), target = ref(''), sourceId = ref(''), error = ref(''), busy = ref(false);
const switchPreview = ref<Awaited<ReturnType<WorkspaceService['previewSwitch']>> | null>(null);
const clonePreview = ref<Awaited<ReturnType<WorkspaceService['previewClone']>> | null>(null);
async function run(fn: (api: WorkspaceService) => Promise<unknown>) { if (!props.api || busy.value) return; busy.value = true; error.value = ''; try { await fn(props.api); state.value = await props.api.list(); } catch (e) { error.value = String(e); } finally { busy.value = false; } }
</script>
<template>
  <section class="space-y-4 p-6">
    <h1 class="text-2xl font-semibold">多环境管理</h1>
    <p>注册与切换不会启动或修改环境。克隆默认排除模型、用户数据、节点与原共享模型配置；不是完整备份。</p>
    <p v-if="!api" role="status">环境服务尚未接入；没有扫描或写入本地配置。</p>
    <p v-if="error" role="alert" class="text-red-500">{{ error }}</p>
    <fieldset :disabled="busy || !api" class="space-y-3">
      <button @click="run(async a => { state = await a.list() })">读取已注册环境</button>
      <form class="flex flex-wrap gap-2" @submit.prevent="run(a => a.register({ rootDir: root, name, tag }))">
        <input v-model="root" aria-label="便携环境绝对路径" placeholder="便携环境绝对路径" required class="border rounded p-2 bg-transparent" />
        <input v-model="name" aria-label="环境名称" placeholder="环境/副本名称" required class="border rounded p-2 bg-transparent" />
        <select v-model="tag" aria-label="环境标签"><option value="stable">稳定</option><option value="experimental">实验</option></select>
        <button type="submit">验证并注册</button>
      </form>
      <article v-for="w in state.workspaces" :key="w.id" class="border rounded p-3 space-y-2">
        <h2>{{ w.name }} · {{ w.tag === 'stable' ? '稳定' : '实验' }} <span v-if="state.activeId === w.id">（当前）</span></h2>
        <p class="break-all">{{ w.rootDir }}</p><small>{{ w.id }}</small>
        <div class="flex gap-4"><button @click="run(async a => { switchPreview = await a.previewSwitch(w.id) })">预览切换</button><button @click="sourceId = w.id; clonePreview = null">选择为克隆来源</button><button @click="run(a => a.relocate(w.id, w.rootDir, target))">显式重新定位到下方目标路径</button></div>
      </article>
      <aside v-if="switchPreview" class="border rounded p-3"><h2>确认切换到 {{ switchPreview.to.name }}</h2><p v-for="effect in switchPreview.effects" :key="effect">{{ effect }}</p><button @click="run(async a => { if (switchPreview) await a.switchTo(switchPreview.to.id, switchPreview.fromId); switchPreview = null })">确认切换</button><button @click="switchPreview = null">取消</button></aside>
      <label class="block">克隆/重定位目标绝对路径 <input v-model="target" class="border rounded p-2 bg-transparent" @input="clonePreview = null" /></label>
      <p>重定位保留注册 ID，不自动认领新路径的备份，历史备份需要显式导入。请确认所选路径确实属于该环境。</p>
      <button :disabled="!sourceId || !target" @click="run(async a => { clonePreview = await a.previewClone(sourceId, target) })">计算克隆范围与空间</button>
      <aside v-if="clonePreview" class="border rounded p-3 space-y-2">
        <p>{{ clonePreview.source.name }} → {{ clonePreview.target }}</p><p>复制 {{ clonePreview.files.length }} 文件 / {{ clonePreview.bytes }} 字节；所需 {{ clonePreview.requiredBytes }} / 可用 {{ clonePreview.freeBytes }} 字节</p>
        <p>默认排除策略：{{ clonePreview.policy.join(', ') }}；另排除模型扩展名和 Python 外超过 256 MiB 的文件。</p>
        <details><summary>实际排除清单（{{ clonePreview.excluded.length }}）</summary><pre>{{ clonePreview.excluded.join('\n') }}</pre></details>
        <button @click="run(async a => { if (clonePreview) await a.clone(clonePreview.source.id, clonePreview.target, clonePreview.token, name); clonePreview = null })">确认创建实验副本</button>
      </aside>
      <h2>克隆事务记录</h2><p v-for="t in state.transactions" :key="t.id" class="break-all">{{ t.target }} · {{ t.status }} {{ t.error }}<span v-if="t.status !== 'complete'"> — 不视为有效环境；残留目录不会自动删除。</span></p>
    </fieldset>
  </section>
</template>
