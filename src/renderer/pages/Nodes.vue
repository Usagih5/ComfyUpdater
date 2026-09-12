<script setup lang="ts">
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
  <section class="nodes-page">
    <h1>节点管理 <small>Beta</small></h1>
    <p>禁用将节点移至环境外受管目录，不依赖 DISABLED 标记。所有变更需停止 ComfyUI 并由主进程再次确认。</p>
    <p class="error" role="alert" v-if="error">{{ error }}</p>
    <button :disabled="busy" @click="refresh">刷新清单</button>
    <input v-model="search" aria-label="搜索节点" placeholder="搜索名称或来源" />
    <ul v-if="warnings.length"><li v-for="warning in warnings" :key="warning">{{ warning }}</li></ul>
    <table><thead><tr><th>节点 / 来源</th><th>版本 / 状态</th><th>操作</th></tr></thead><tbody>
      <tr v-for="node in filtered" :key="node.path"><td><strong>{{ node.name }}</strong><div>{{ node.source || '本地文件，来源未知' }}</div><small>{{ node.path }}</small><div v-if="node.hasInstallScript">含 install.py，绝不自动执行</div></td><td>{{ node.version.slice(0, 12) || '未知版本' }}<br />{{ node.enabled ? '启用' : '禁用（环境外）' }}</td><td>
        <button :disabled="busy" @click="prepare({ action: node.enabled ? 'disable' : 'enable', name: node.name })">{{ node.enabled ? '禁用' : '启用' }}</button>
        <button :disabled="busy || !node.source" @click="prepare({ action: 'update', name: node.name, revision, dependencies })">更新至下方 commit</button>
        <button :disabled="busy" @click="prepare({ action: 'uninstall', name: node.name })">快照卸载</button>
        <button :disabled="busy" @click="run(async a=>{ await a.openDirectory?.(node.name) })">确认打开节点目录</button><button :disabled="busy" @click="run(async a=>{ await a.setNote?.(node.name,nodeNote) })">保存下方节点备注</button>
      </td></tr>
    </tbody></table>
    <p v-if="!items.length">暂无可安全管理的节点。</p>
    <label>独立节点备注<textarea v-model="nodeNote" aria-label="节点备注" maxlength="4000" /></label>
    <button :disabled="busy" @click="run(async a=>{ joint = JSON.stringify(await a.jointPreflight?.(),null,2) })">联合升级只读预检</button><pre data-testid="joint-preflight">{{ joint }}</pre><p>预检仅清单，不是完整可恢复快照，不执行联合升级。</p>
    <h2>单节点安装 / 更新目标</h2>
    <input v-model="name" aria-label="安装目录名" placeholder="安装目录名" />
    <input v-model="source" aria-label="HTTPS 来源仓库" placeholder="https://… 仓库" />
    <input v-model="revision" aria-label="目标完整 commit" placeholder="明确的 40 位 commit（安装/更新必填）" />
    <label><input type="checkbox" v-model="dependencies" />允许 requirements 依赖安装（可能执行第三方代码；pip 仅尽力恢复）</label>
    <button :disabled="busy" @click="prepare({ action: 'install', name, source, revision, dependencies })">预览安装</button>
    <section v-if="preview" class="preview"><h2>变更预览</h2><pre>{{ JSON.stringify(preview, null, 2) }}</pre><button :disabled="busy" @click="apply">继续至主进程确认</button><button @click="preview = undefined">取消</button></section>
    <h2>快照与中断恢复</h2><p>节点副本不包含 Python、模型或输出；恢复会保留被替换文件。pip 回装不删除新增包，不等于完整环境恢复。</p>
    <div v-for="record in records" :key="record.id" class="record">{{ record.request.name }} · {{ record.request.action }} · {{ record.stage }} · Python {{ record.python }}<p v-if="record.error">{{ record.error }}</p><button :disabled="busy || record.stage === 'restored'" @click="restore(record.id)">预览确认恢复</button></div>
  </section>
</template>
<style scoped>
th:nth-child(2),td:nth-child(2){min-width:130px;white-space:nowrap}.nodes-page{padding:24px;max-width:1200px;margin:auto}h1 small{font-size:14px;color:#947025}input,button{padding:8px;margin:5px}table{width:100%;border-collapse:collapse;margin:18px 0}td,th{text-align:left;border-bottom:1px solid #8884;padding:12px;overflow-wrap:anywhere}small{opacity:.7}label{display:block}.error{color:#d65b50}.preview,.record{padding:16px;border:1px solid #8885;border-radius:8px;margin-top:12px}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:360px;overflow:auto}button:disabled{opacity:.5}
</style>
