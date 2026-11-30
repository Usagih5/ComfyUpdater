<script setup lang="ts">
import AnimatedTabs from '../components/AnimatedTabs.vue';
import ManagementCheckbox from '../components/ManagementCheckbox.vue';
import { ref, watch } from 'vue';
import '../management.css';
import { statusLabel } from '../managementPresentation';
import Snapshots from './Snapshots.vue';
import RuntimePanel from '../components/RuntimePanel.vue';
import Nodes from './Nodes.vue';
import Workflow from './Workflow.vue';
import Environments from './Environments.vue';
import Models from './Models.vue';
import type { BetaApi } from '../../main/core/betaIntegration';
import { store } from '../store';
const bridge = (window as any).api;
const api = Object.fromEntries(['nodes','workflows','workspaces','models','modelPaths','resources','integration','snapshots','migrate'].map(name => [name, Object.fromEntries(Object.keys(bridge[name]).map(method => [method, (...args: unknown[]) => bridge[name][method](...JSON.parse(JSON.stringify(args)))]))])) as unknown as BetaApi & { getSettings(): Promise<any> };
api.getSettings = () => bridge.getSettings();
const tab = ref('environments');
const tabs = [['runtime','启动 / 诊断'],['nodes','节点'],['workflow','工作流'],['environments','环境'],['models','模型 / 共享路径'],['resources','资源目录'],['snapshots','快照 / 导入']];
const mirror = ref<any>(null), mirrorEnabled = ref(false), mirrorPrefix = ref('');
async function saveMirror() { busy.value = true; error.value = ''; try { mirror.value = await api.resources.saveMirror({enabled:mirrorEnabled.value,prefix:mirrorPrefix.value}); } catch(e) { error.value = String(e); } finally { busy.value = false; } await resources(); }
const catalog = ref<any>(null), items = ref<any[]>([]), query = ref(''), error = ref(''), busy = ref(false), pending = ref<any>(null);
async function resources(refresh = false) { busy.value = true; error.value = ''; try { if (refresh) await api.resources.refresh(); mirror.value = await api.resources.getMirror(); mirrorEnabled.value = mirror.value.config.enabled; mirrorPrefix.value = mirror.value.config.prefix; catalog.value = await api.resources.load(); items.value = (await api.resources.search(query.value)).items; } catch(e) { error.value = String(e); } finally { busy.value = false; } }
const workspaceApi = { ...api.workspaces, async switchTo(id: string, expected: string | null) { const result = await api.workspaces.switchTo(id, expected); store.settings = await api.getSettings(); store.logs = []; store.detect = null; store.status = null; store.backups = []; store.versions = []; store.recoveryResult = null; return result; } };
watch(tab, async value => { try { pending.value = await api.integration.state(); } catch(e) { error.value = String(e); } if (value === 'resources') await resources(); }, { immediate: true });
</script>
<template>
  <section class="management">
    <header class="management-header"><p class="eyebrow">BETA · 管理中心</p><h1>环境与<span class="display">资源管理</span></h1><p>按需要管理启动方式、扩展和多套环境。先查看说明与预览，再确认变更；测试模式仅使用临时样例。</p></header>
    <AnimatedTabs v-model="tab" :tabs="tabs" />
    <p v-if="pending?.pending?.length || pending?.error" role="alert">存在待恢复任务，请到节点页处理后再启动或变更。{{ pending?.error }}</p>
    <div class="management-content">
      <RuntimePanel v-if="tab === 'runtime'" />
      <Nodes v-else-if="tab === 'nodes'" :service="api.nodes" />
      <Workflow v-else-if="tab === 'workflow'" :service="api.workflows" />
      <Environments v-else-if="tab === 'environments'" :api="workspaceApi" :migrate="api.migrate" />
      <Models v-else-if="tab === 'models'" :api="api.models as any" :paths-api="api.modelPaths" />
      <Snapshots v-else-if="tab === 'snapshots'" :api="api.snapshots" />
      <section v-else class="manage-page"><header class="manage-heading"><h2>资源目录 · 离线缓存</h2><p>需要查找插件资料时，在此搜索缓存目录；刷新前请确认来源。这里不是全能安装市场，查看不会安装插件，许可与兼容性需自行核对。</p></header><p v-if="error" role="alert">{{ error }}</p>
        <article class="manage-stack"><div class="section-heading"><span class="section-number">01</span><h2>元数据来源 / 显式镜像</h2></div><p>默认官方。不内置任何未经核验镜像；这里只配置公开元数据，不隐式改变Git/pip来源。</p><ManagementCheckbox v-model="mirrorEnabled" aria-label="启用元数据镜像">显式启用</ManagementCheckbox><label>镜像 HTTPS 前缀<input v-model="mirrorPrefix" aria-label="镜像 HTTPS 前缀" placeholder="用户自行审核的 HTTPS 前缀" /></label><button :disabled="busy" @click="saveMirror">预览来源并确认保存</button><p v-for="s in mirror?.sources" :key="s.originalSource">{{ s.originalSource }} → {{ s.actualSource }}</p></article>
        <div class="manage-card"><div class="section-heading"><span class="section-number">02</span><h2>搜索离线目录</h2></div><div class="manage-actions"><label>搜索资源<input v-model="query" aria-label="搜索资源" placeholder="搜索原始名称 / 简介" /></label><button class="manage-primary" :disabled="busy" @click="resources()">离线搜索</button><button :disabled="busy" @click="resources(true)">确认来源并刷新</button></div>
        <p data-testid="catalog-status">{{ statusLabel(catalog?.extensions?.status || 'unavailable') }} · {{ catalog?.extensions?.catalog?.fetchedAt || '无持久缓存' }}</p>
        <p class="source">原始来源：{{ catalog?.extensions?.catalog?.source?.originalSource || '尚无缓存' }}<br />实际来源：{{ catalog?.extensions?.catalog?.source?.actualSource || '尚无缓存' }} · License：未知</p>
        <p v-for="warning in catalog?.extensions?.warnings" :key="warning">{{ warning }}</p>
        </div><article v-for="item in items" :key="item.reference"><h3>{{ item.title }}</h3><p>{{ item.description }}</p><p>{{ item.repoUrl || item.reference }}</p><small>{{ item.category }} · {{ item.installed ? '已装仓库（注册未验证）' : '未匹配已装来源' }} · License 未知</small></article>
        <p v-if="!items.length">暂无匹配的离线条目；不会自动联网。</p>
        <article data-testid="component-unavailable"><div class="section-heading"><span class="section-number">03</span><h2>环境组件</h2></div><p>无可用兼容项：尚无已审查 wheel、完整兼容矩阵、SHA256 与许可资料。安装未开放，不能假报成功。</p><button disabled>无可用兼容项</button></article>
      </section>
    </div>
  </section>
</template>
