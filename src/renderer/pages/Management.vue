<script setup lang="ts">
import { ref, watch } from 'vue';
import Snapshots from './Snapshots.vue';
import RuntimePanel from '../components/RuntimePanel.vue';
import Nodes from './Nodes.vue';
import Workflow from './Workflow.vue';
import Environments from './Environments.vue';
import Models from './Models.vue';
import type { BetaApi } from '../../main/core/betaIntegration';
import { store } from '../store';
const bridge = (window as any).api;
const api = Object.fromEntries(['nodes','workflows','workspaces','models','modelPaths','resources','integration','snapshots'].map(name => [name, Object.fromEntries(Object.keys(bridge[name]).map(method => [method, (...args: unknown[]) => bridge[name][method](...JSON.parse(JSON.stringify(args)))]))])) as unknown as BetaApi & { getSettings(): Promise<any> };
api.getSettings = () => bridge.getSettings();
const tab = ref('runtime');
const tabs = [['runtime','启动 / 诊断'],['nodes','节点'],['workflow','工作流'],['environments','环境'],['models','模型 / 共享路径'],['resources','资源目录'],['snapshots','快照 / 导入']];
const mirror = ref<any>(null), mirrorEnabled = ref(false), mirrorPrefix = ref('');
async function saveMirror() { busy.value = true; error.value = ''; try { mirror.value = await api.resources.saveMirror({enabled:mirrorEnabled.value,prefix:mirrorPrefix.value}); } catch(e) { error.value = String(e); } finally { busy.value = false; } await resources(); }
const catalog = ref<any>(null), items = ref<any[]>([]), query = ref(''), error = ref(''), busy = ref(false), pending = ref<any>(null);
async function resources(refresh = false) { busy.value = true; error.value = ''; try { if (refresh) await api.resources.refresh(); mirror.value = await api.resources.getMirror(); mirrorEnabled.value = mirror.value.config.enabled; mirrorPrefix.value = mirror.value.config.prefix; catalog.value = await api.resources.load(); items.value = (await api.resources.search(query.value)).items; } catch(e) { error.value = String(e); } finally { busy.value = false; } }
const workspaceApi = { ...api.workspaces, async switchTo(id: string, expected: string | null) { const result = await api.workspaces.switchTo(id, expected); store.settings = await api.getSettings(); store.logs = []; store.detect = null; store.status = null; store.backups = []; store.versions = []; store.recoveryResult = null; return result; } };
watch(tab, async value => { try { pending.value = await api.integration.state(); } catch(e) { error.value = String(e); } if (value === 'resources') await resources(); });
</script>
<template>
  <section class="management">
    <header><p class="eyebrow">BETA · 管理中心</p><h1>环境与资源管理</h1><p>操作由主进程确认；离线模式不执行真实网络、Git 或 Python。</p></header>
    <nav aria-label="管理中心页面" class="management-tabs"><button v-for="[id,label] in tabs" :key="id" :data-testid="`manage-${id}`" :aria-selected="tab === id" @click="tab = id">{{ label }}</button></nav>
    <p v-if="pending?.pending?.length || pending?.error" role="alert">存在待恢复任务，请到节点页处理后再启动或变更。{{ pending?.error }}</p>
    <div class="management-content">
      <RuntimePanel v-if="tab === 'runtime'" />
      <Nodes v-else-if="tab === 'nodes'" :service="api.nodes" />
      <Workflow v-else-if="tab === 'workflow'" :service="api.workflows" />
      <Environments v-else-if="tab === 'environments'" :api="workspaceApi" />
      <Models v-else-if="tab === 'models'" :api="api.models as any" :paths-api="api.modelPaths" />
      <Snapshots v-else-if="tab === 'snapshots'" :api="api.snapshots" />
      <section v-else class="resource-page"><h2>资源目录 · 离线缓存</h2><p>公开元数据不是执行授权；许可未知，不提供自动安装。</p><p v-if="error" role="alert">{{ error }}</p>
        <article><h3>元数据来源 / 显式镜像</h3><p>默认官方。不内置任何未经核验镜像；这里只配置公开元数据，不隐式改变Git/pip来源。</p><label><input type="checkbox" v-model="mirrorEnabled" aria-label="启用元数据镜像" />显式启用</label><input v-model="mirrorPrefix" aria-label="镜像 HTTPS 前缀" placeholder="用户自行审核的 HTTPS 前缀" /><button :disabled="busy" @click="saveMirror">预览来源并主进程确认保存</button><p v-for="s in mirror?.sources" :key="s.originalSource">{{ s.originalSource }} → {{ s.actualSource }}</p></article>
        <div class="resource-actions"><input v-model="query" aria-label="搜索资源" placeholder="搜索原始名称 / 简介" /><button :disabled="busy" @click="resources()">离线搜索</button><button :disabled="busy" @click="resources(true)">确认来源并刷新</button></div>
        <p data-testid="catalog-status">{{ catalog?.extensions?.status || 'unavailable' }} · {{ catalog?.extensions?.catalog?.fetchedAt || '无持久缓存' }}</p>
        <p class="source">原始来源：{{ catalog?.extensions?.catalog?.source?.originalSource || '尚无缓存' }}<br />实际来源：{{ catalog?.extensions?.catalog?.source?.actualSource || '尚无缓存' }} · License：未知</p>
        <p v-for="warning in catalog?.extensions?.warnings" :key="warning">{{ warning }}</p>
        <article v-for="item in items" :key="item.reference"><h3>{{ item.title }}</h3><p>{{ item.description }}</p><p>{{ item.repoUrl || item.reference }}</p><small>{{ item.category }} · {{ item.installed ? '已装仓库（注册未验证）' : '未匹配已装来源' }} · License 未知</small></article>
        <p v-if="!items.length">暂无匹配的离线条目；不会自动联网。</p>
        <article data-testid="component-unavailable"><h2>环境组件</h2><p>无可用兼容项：尚无已审查 wheel、完整兼容矩阵、SHA256 与许可资料。安装未开放，不能假报成功。</p><button disabled>无可用兼容项</button></article>
      </section>
    </div>
  </section>
</template>
<style scoped>
.management{position:relative;max-width:1200px;margin:0 auto;padding:24px;isolation:isolate}.management>header{margin-bottom:24px}.management h1{font-size:26px;font-weight:600}.eyebrow{font-size:12px;letter-spacing:.15em;opacity:.6}.management-tabs{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:20px}.management-tabs button{padding:10px 16px;border:1px solid #8884;border-radius:10px}.management-tabs button[aria-selected=true]{background:#8882;border-color:#8888}.management-content{border:1px solid #8883;border-radius:16px;background:var(--bg-card,rgba(100,100,100,.05));overflow:hidden;min-height:360px}.management-content :deep(section){max-width:100%;box-sizing:border-box}.management-content :deep(input),.management-content :deep(textarea),.management-content :deep(select){max-width:100%;padding:8px;border:1px solid #8885;border-radius:7px;background:transparent;color:inherit}.management-content :deep(button){padding:8px 12px;border:1px solid #8884;border-radius:7px;cursor:pointer}.management-content :deep(button:disabled){opacity:.45;cursor:not-allowed}.management-content :deep(pre),.management-content :deep(p){overflow-wrap:anywhere}.management-content :deep(table){display:block;overflow-x:auto}.management-content :deep(article){padding:16px;border:1px solid #8883;border-radius:10px;margin:12px 0}.resource-page{padding:24px}.resource-actions{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0}.source{font-size:12px;opacity:.7}
</style>
