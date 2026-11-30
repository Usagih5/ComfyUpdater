<script setup lang="ts">
import ManagementCheckbox from '../components/ManagementCheckbox.vue';
import { ref } from 'vue';
import type { WorkflowAnalysis } from '../../main/core/workflows';
interface WorkflowBridge { analyze(text: string): Promise<WorkflowAnalysis>; installBatch?(text: string, selections: {repoUrl:string;name:string;revision:string}[]): Promise<unknown>; cancelBatch?(): Promise<unknown> }
const selections = ref<Record<string, { selected: boolean; name: string; revision: string }>>({}), batchResult = ref('');
async function installBatch() { const api = props.service; if (!api?.installBatch) return; busy.value = true; error.value = ''; try { const chosen = Object.entries(selections.value).filter(([,v])=>v.selected).map(([repoUrl,v])=>({repoUrl,name:v.name,revision:v.revision})); batchResult.value = JSON.stringify(await api.installBatch(text.value,chosen),null,2); } catch(e) { error.value = String(e); } finally { busy.value = false; } }
const props = defineProps<{ service?: WorkflowBridge }>();
const text = ref(''), busy = ref(false), error = ref(''), result = ref<WorkflowAnalysis>();
async function load(event: Event) { const file = (event.target as HTMLInputElement).files?.[0]; if (!file) return; if (file.size > 10 * 1024 * 1024) { error.value = '工作流不得超过 10 MiB'; return; } text.value = await file.text(); result.value = undefined; }
async function analyze() {
  const api = props.service ?? (window as unknown as { api?: { workflows?: WorkflowBridge } }).api?.workflows;
  if (!api) { error.value = '工作流主进程桥尚未接入。分析不会联网、启动或安装。'; return; }
  busy.value = true; error.value = ''; result.value = undefined;
  try { result.value = await api.analyze(text.value); selections.value = Object.fromEntries(result.value.groups.map(g=>[g.repoUrl,{selected:false,name:g.repoUrl.split('/').pop() || '',revision:''}])); batchResult.value = ''; } catch (e) { error.value = String(e); } finally { busy.value = false; }
}
</script>
<template>
  <section class="manage-page"><header class="manage-heading"><h1>工作流辅助 <small>Beta · 离线分析</small></h1>
    <p>检查工作流需要哪些扩展时使用：选择或粘贴 JSON，再离线分析。分析不修改环境，不保证工作流可运行；只有确认安装候选后才写入扩展目录。支持 UI 与 API JSON。只分析节点类型及字面模型引用，不执行节点代码；未知项绝不自动启动或安装。</p><details><summary>术语与使用提示</summary><p>UI JSON 是界面保存的工作流，API JSON 是提交执行用的数据。候选来源来自离线映射，不代表扩展兼容；commit 是要安装的明确代码版本。</p></details></header><div class="manage-card"><div class="section-heading"><span class="section-number">01</span><h2>导入工作流</h2></div>
    <label>选择工作流 JSON<input type="file" accept=".json,application/json" aria-label="选择工作流 JSON" @change="load" /></label>
    <label>工作流 JSON<textarea v-model="text" aria-label="工作流 JSON" placeholder="选择本地文件或粘贴工作流 JSON" spellcheck="false" /></label>
    <button class="manage-primary" :disabled="busy || !text.trim()" @click="analyze">{{ busy ? '分析中…' : '离线分析' }}</button>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    </div><section v-if="result" class="manage-card"><h2>需求分析：{{ result.nodeTypes.length }} 种节点</h2>
      <p>可运行性：未验证。{{ result.registeredKnown ? '已与提供的注册清单比较' : '无注册清单，不能判定缺失' }}</p>
      <p v-if="result.cache">映射来源：{{ result.cache.source }} · {{ result.cache.updatedAt }} · {{ result.cache.stale ? '缓存过期，请谨慎核对' : '离线缓存' }}</p>
      <ul><li v-for="warning in result.warnings" :key="warning">{{ warning }}</li></ul>
      <h3>{{ result.registeredKnown ? '缺失节点' : '未验证节点' }}</h3><p>{{ (result.registeredKnown ? result.missingNodes : result.unverifiedNodes).join('、') || '无' }}</p>
      <h3>候选来源（不是兼容性保证）</h3><article v-for="group in result.groups" :key="group.repoUrl"><strong>{{ group.title }}</strong><div v-if="selections[group.repoUrl]"><ManagementCheckbox v-model="selections[group.repoUrl].selected" :disabled="busy" aria-label="选择候选安装">明确选择此候选</ManagementCheckbox><label>批量节点目录名<input v-model="selections[group.repoUrl].name" aria-label="批量节点目录名" :disabled="busy" /></label><label>候选完整 commit<input v-model="selections[group.repoUrl].revision" aria-label="候选完整 commit" placeholder="审核后的40位commit" :disabled="busy" /></label></div><p>{{ group.repoUrl }}</p><p>{{ group.nodes.join('、') }}</p><p>{{ group.installed ? '仓库已在本地，不代表节点成功注册' : '未匹配已装仓库' }} · {{ group.ambiguous ? '多来源冲突，请人工选择' : '映射候选' }}</p></article>
      <button class="manage-primary" :disabled="busy || !service?.installBatch || !Object.values(selections).some(item => item.selected)" @click="installBatch">主进程确认逐项安装所选候选</button><button v-if="busy && service?.cancelBatch" @click="service.cancelBatch()">安全停止批次（当前事务结束后）</button><pre data-testid="workflow-batch-result">{{ batchResult }}</pre><p>每项需要明确commit并再次主进程确认；不安装未知项，不自动pip；失败即停止，已成功项保留可恢复节点快照。</p>
      <h3>未知来源</h3><p>{{ result.unknownNodes.join('、') || '无' }}</p>
      <h3>字面模型引用</h3><p>不扫描模型目录；动态引用及 UI widget 不作猜测。</p><ul><li v-for="(model, i) in result.modelReferences" :key="i">{{ model.node }} / {{ model.input }}：{{ model.value }}</li></ul>
    </section>
  </section>
</template>
