<script setup lang="ts">
import ManagementCheckbox from '../components/ManagementCheckbox.vue';
import { statusLabel } from '../managementPresentation';
import { computed, onMounted, ref } from 'vue';
import type { NodeInfo, NodePreview, NodeRecord, NodeRequest } from '../../main/core/nodeManager';
interface NodeBridge { notes?():Promise<Record<string,string>>; setNote?(name:string,note:string):Promise<unknown>; openDirectory?(name:string):Promise<unknown>; jointPreflight?():Promise<unknown>; list(): Promise<{ items: NodeInfo[]; warnings: string[] }>; preview(request: NodeRequest): Promise<NodePreview>; apply(id: string): Promise<NodeRecord>; records(): Promise<NodeRecord[]>; restore(id: string): Promise<NodeRecord> }
const props = defineProps<{ service?: NodeBridge }>();
const service = () => props.service ?? (window as unknown as { api?: { nodes?: NodeBridge } }).api?.nodes;
const items = ref<NodeInfo[]>([]), records = ref<NodeRecord[]>([]), warnings = ref<string[]>([]), error = ref(''), busy = ref(false), search = ref('');
const nodeNote = ref(''), joint = ref('');
const name = ref(''), source = ref(''), revision = ref(''), dependencies = ref(false), preview = ref<NodePreview>();
const filtered = computed(() => items.value.filter(n => `${n.name} ${n.source}`.toLowerCase().includes(search.value.toLowerCase())));
async function run(work: (api: NodeBridge) => Promise<void>) { const api = service(); if (!api) { error.value = '节点主进程桥尚未接入；不会扫描或修改环境。'; return; } busy.value = true; error.value = ''; try { await work(api); } catch (e) { error.value = String(e); } finally { busy.value = false; } }
async function refresh() { await run(async api => { const result = await api.list(); items.value = result.items; warnings.value = result.warnings; records.value = await api.records(); }); }
async function prepare(request: NodeRequest) { await run(async api => { preview.value = await api.preview(request); }); }
async function apply() { if (!preview.value) return; const id = preview.value.id; preview.value = undefined; await run(async api => { await api.apply(id); }); const failure = error.value; await refresh(); if (failure) error.value = failure; }
async function restore(id: string) { await run(async api => { await api.restore(id); }); const failure = error.value; await refresh(); if (failure) error.value = failure; }
onMounted(refresh);
</script>
<template>
  <section class="manage-page">
<header class="manage-heading">
    <h1>节点管理 <small>Beta</small></h1>
    <p>节点就是 ComfyUI 扩展；需要安装、更新或排查扩展时使用。先刷新清单，再预览变更。禁用只将扩展移至环境外受管目录，不卸载 Python 依赖；所有变更需停止 ComfyUI 并再次确认。</p><details><summary>术语与使用提示</summary><p>commit 是仓库中某一次代码版本的完整编号；requirements 是扩展声明的 Python 依赖清单。请从可信仓库核对编号；允许依赖安装可能执行第三方代码，恢复不保证精确还原。</p></details></header><div class="manage-card"><div class="section-heading"><span class="section-number">01</span><h2>本地节点清单</h2></div>
    <p class="error" role="alert" v-if="error">{{ error }}</p>
    <button :disabled="busy" @click="refresh">刷新清单</button>
    <label>搜索节点<input v-model="search" aria-label="搜索节点" placeholder="搜索名称或来源" /></label>
    <ul v-if="warnings.length"><li v-for="warning in warnings" :key="warning">{{ warning }}</li></ul>
    <div class="manage-table"><table><thead><tr><th>节点 / 来源</th><th>版本 / 状态</th><th>操作</th></tr></thead><tbody>
      <tr v-for="node in filtered" :key="node.path"><td><strong>{{ node.name }}</strong><div>{{ node.source || '本地文件，来源未知' }}</div><small>{{ node.path }}</small><div v-if="node.hasInstallScript">含 install.py，绝不自动执行</div></td><td>{{ node.version.slice(0, 12) || '未知版本' }}<br />{{ node.enabled ? '启用' : '禁用（环境外）' }}</td><td>
        <button :disabled="busy" @click="prepare({ action: node.enabled ? 'disable' : 'enable', name: node.name })">{{ node.enabled ? '禁用' : '启用' }}</button>
        <button :disabled="busy || !node.source" @click="prepare({ action: 'update', name: node.name, revision, dependencies })">更新至下方 commit</button>
        <button class="manage-danger" :disabled="busy" @click="prepare({ action: 'uninstall', name: node.name })">快照卸载</button>
        <button :disabled="busy" @click="run(async a=>{ await a.openDirectory?.(node.name) })">确认打开节点目录</button><button :disabled="busy" @click="run(async a=>{ await a.setNote?.(node.name,nodeNote) })">保存下方节点备注</button>
      </td></tr>
    </tbody></table></div>
    <p v-if="!items.length">暂无可安全管理的节点。</p>
    <label>独立节点备注<textarea v-model="nodeNote" aria-label="节点备注" maxlength="4000" /></label>
    <button :disabled="busy" @click="run(async a=>{ joint = JSON.stringify(await a.jointPreflight?.(),null,2) })">联合升级只读预检</button><pre data-testid="joint-preflight">{{ joint }}</pre><p>预检仅清单，不是完整可恢复快照，不执行联合升级。</p>
    </div><div class="manage-card"><div class="section-heading"><span class="section-number">02</span><h2>单节点安装 / 更新目标</h2></div><div class="manage-fields">
    <label>安装目录名<input v-model="name" aria-label="安装目录名" placeholder="安装目录名" /></label>
    <label>HTTPS 来源仓库<input v-model="source" aria-label="HTTPS 来源仓库" placeholder="https://… 仓库" /></label>
    <label>目标完整 commit<input v-model="revision" aria-label="目标完整 commit" placeholder="明确的 40 位 commit（安装/更新必填）" /></label>
    </div><ManagementCheckbox v-model="dependencies">允许 requirements 依赖安装（可能执行第三方代码；pip 仅尽力恢复）</ManagementCheckbox>
    <button class="manage-primary" :disabled="busy" @click="prepare({ action: 'install', name, source, revision, dependencies })">预览安装</button>
    <section v-if="preview" class="preview"><h2>变更预览</h2><pre>{{ JSON.stringify(preview, null, 2) }}</pre><button class="manage-primary" :disabled="busy" @click="apply">继续至主进程确认</button><button @click="preview = undefined">取消</button></section>
    </div><div class="manage-card"><div class="section-heading"><span class="section-number">03</span><h2>快照与中断恢复</h2></div><p>节点副本不包含 Python、模型或输出；恢复会保留被替换文件。pip 回装不删除新增包，不等于完整环境恢复。</p>
    <div v-for="record in records" :key="record.id" class="record">{{ record.request.name }} · {{ statusLabel(record.request.action) }} · {{ statusLabel(record.stage) }} · Python {{ record.python }}<p v-if="record.error">{{ record.error }}</p><button :disabled="busy || record.stage === 'restored'" @click="restore(record.id)">预览确认恢复</button></div>
  </div></section>
</template>
