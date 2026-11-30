<script setup lang="ts">
import ManagementSelect from '../components/ManagementSelect.vue';
import { computed, ref } from 'vue';
import type { ModelService, ModelScan } from '../../main/core/models';
import type { ModelPathService } from '../../main/core/modelPaths';
const props = defineProps<{ api?: ModelService & { openDirectory?(root: string): Promise<unknown> }; pathsApi?: ModelPathService & { activate?(file: string, sha256: string): Promise<unknown>; deactivate?(): Promise<unknown> } }>();
const active = ref(false);
const root = ref(''), query = ref(''), error = ref(''), busy = ref(false), kind = ref('checkpoints'), destination = ref(''), note = ref('');
const scan = ref<ModelScan | null>(null), selected = ref(''), detail = ref<Awaited<ReturnType<ModelService['metadata']>> | null>(null), digest = ref('');
const config = ref<Awaited<ReturnType<ModelPathService['preview']>> | null>(null), args = ref<string[]>([]);
const removal = ref<Awaited<ReturnType<ModelService['previewTrash']>> | null>(null);
const filtered = computed(() => scan.value?.files.filter(f => f.relative.toLowerCase().includes(query.value.toLowerCase())) ?? []);
async function run(fn: () => Promise<unknown>) { if (busy.value) return; busy.value = true; error.value = ''; try { await fn(); } catch (e) { error.value = String(e); } finally { busy.value = false; } }
async function refresh() { if (props.api) { scan.value = await props.api.scan(root.value); selected.value = ''; detail.value = null; removal.value = null; } }
</script>
<template>
  <section class="manage-page"><header class="manage-heading">
    <h1 class="text-2xl font-semibold">模型管理与共享目录</h1><p>查看模型位置，或让多套环境共享目录时使用。先填写目录并扫描，再按需导出共享配置；共享仅保存路径引用，不搬动模型文件。仅手动扫描指定目录；不联网、不执行模型或节点代码。疑似重复仅按名称与大小判断，不代表内容相同，不自动删除。</p><details><summary>术语与使用提示</summary><p>YAML 是共享路径配置文件；类别需与模型用途一致。SHA256 是文件内容校验值，只有完整计算后才可用于比较内容。</p></details></header>
    <p v-if="!api">模型服务尚未接入；不会扫描真实模型目录。</p><p v-if="error" role="alert" class="text-red-500">{{ error }}</p>
    <fieldset :disabled="busy" class="manage-stack"><div class="manage-card"><div class="section-heading"><span class="section-number">01</span><h2>本地模型清单</h2></div>
      <label>模型目录 <input v-model="root" aria-label="模型目录" class="border rounded p-2 bg-transparent" @input="scan = null; selected = ''; detail = null; removal = null; config = null" /></label>
      <button class="manage-primary" :disabled="!api || !root" @click="run(refresh)">只读扫描</button>
      <button :disabled="!api?.openDirectory || !scan" @click="run(async () => { await api?.openDirectory?.(root) })">主进程确认打开模型目录</button>
      <label>搜索模型<input v-model="query" aria-label="搜索模型" placeholder="搜索路径/名称" class="border rounded p-2 bg-transparent" /></label>
      <template v-if="scan"><p>已扫描文件逻辑占用 {{ scan.totalBytes }} 字节 / 模型 {{ scan.modelBytes }} 字节；{{ scan.truncated ? '扫描已截断，占用不是总量' : '扫描完成' }}</p><p v-for="warning in scan.warnings" :key="warning">{{ warning }}</p>
      <details><summary>疑似重复 {{ scan.suspectedDuplicates.length }} 组（不会自动删除）</summary><pre>{{ JSON.stringify(scan.suspectedDuplicates, null, 2) }}</pre></details>
      <p v-if="filtered.length > 500">仅显示前 500 项，请缩小搜索。</p>
      <article v-for="f in filtered.slice(0, 500)" :key="f.relative" class="border rounded p-2"><button @click="run(async () => { if (api) { selected = f.relative; digest = ''; removal = null; detail = await api.metadata(root, f.relative); note = (await api.notes())[f.path] ?? '' } })">{{ f.relative }}</button> · {{ f.bytes }} 字节</article></template>
      <aside v-if="selected" class="border rounded p-3 space-y-2"><h2>{{ selected }}</h2><img v-if="detail?.preview" :src="`data:${detail.preview.mime};base64,${detail.preview.base64}`" alt="本地模型预览" class="max-w-xs max-h-64" /><pre class="whitespace-pre-wrap break-all">{{ JSON.stringify(detail?.data, null, 2) }}</pre><p v-for="warning in detail?.warnings" :key="warning">{{ warning }}</p>
        <button @click="run(async () => { if (api) digest = (await api.hash(root, selected)).sha256 })">手动 SHA256（大文件可能耗时）</button><p class="break-all">{{ digest }}</p>
        <label>本地备注<textarea v-model="note" aria-label="本地备注" maxlength="4000" class="border rounded p-2 bg-transparent" /></label><button @click="run(async () => { await api?.setNote(root, selected, note) })">保存独立备注</button>
        <button class="manage-danger" @click="run(async () => { if (api) removal = await api.previewTrash(root, selected) })">预览移入回收站</button>
        <div v-if="removal"><p>再次确认移入回收站：{{ removal.file }}（{{ removal.bytes }} 字节）。可能导致工作流缺失模型。</p><button class="manage-danger" @click="run(async () => { if (api && removal) { await api.trash(root, selected, removal.token, true); await refresh() } })">确认移入回收站</button><button @click="removal = null">取消</button></div>
      </aside>
      </div><div class="manage-card"><div class="section-heading"><span class="section-number">02</span><h2>共享模型配置（独立导出）</h2></div><p>不修改既有 extra_model_paths.yaml。导出后须由启动器显式接入参数；不会自动生效。两个环境可导出引用同一目录的配置。</p>
      <ManagementSelect label="模型类别" v-model="kind" :disabled="busy" @change="config = null" :options="['checkpoints','loras','vae','embeddings','controlnet','upscale_models','clip','clip_vision','diffusion_models','text_encoders','unet'].map(k=>({value:k,label:k}))" />
      <button :disabled="!pathsApi" @click="run(async () => { if (pathsApi) config = await pathsApi.preview([{ kind, directory: root }]) })">验证并预览配置</button>
      <pre v-if="config" class="whitespace-pre-wrap">{{ config.content }}</pre><label>独立导出 YAML 绝对路径 <input v-model="destination" aria-label="独立 YAML 路径" class="border rounded p-2 bg-transparent" /></label>
      <button class="manage-primary" :disabled="!config || !pathsApi" @click="run(async () => { if (pathsApi && config) args = (await pathsApi.exportConfig(config.entries, destination, config.sha256)).launchArgs })">确认导出（拒绝覆盖）</button><pre v-if="args.length">启动参数数组：{{ JSON.stringify(args) }}（{{ active ? '已保存受管启动参数；启动时检查版本支持' : '未启用' }}）</pre>
      <button class="manage-primary" v-if="args.length && pathsApi?.activate" @click="run(async () => { if (config) { await pathsApi?.activate?.(args[1], config.sha256); active = true } })">确认用于当前环境启动</button>
      <button class="manage-danger" v-if="pathsApi?.deactivate" @click="run(async () => { await pathsApi?.deactivate?.(); active = false })">停用受管共享配置</button>
    </div></fieldset>
  </section>
</template>
