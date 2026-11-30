<script setup lang="ts">
import ManagementSelect from './ManagementSelect.vue';
import { ref, onMounted, onUnmounted } from 'vue';
import { statusLabel } from '../managementPresentation';
import { invoke } from '../composables/useApi';
const profiles=ref<any[]>([]),selected=ref(''),draft=ref<any>({}),args=ref(''),message=ref(''),state=ref<any>({logs:[]}),report=ref<any>(null),search=ref('');
let timer:ReturnType<typeof setInterval>;
function edit(){draft.value={...profiles.value.find(p=>p.id===selected.value)};args.value=(draft.value.extraArgs||[]).join(' ');}
async function load(){const data=await invoke('getLaunchProfiles');profiles.value=data.profiles;selected.value=data.selected;edit();}
async function action(fn:()=>Promise<any>){try{await fn();message.value='';}catch(e:any){message.value=e.message;}}
async function choose(){await action(async()=>{await invoke('changeLaunchProfile','select',selected.value);edit();});}
async function save(){await action(async()=>{await invoke('changeLaunchProfile','save',{...draft.value,extraArgs:args.value.split(/\s+/).filter(Boolean)});await load();});}
async function remove(){if(confirm('删除此启动配置？不会修改环境文件。'))await action(async()=>{await invoke('changeLaunchProfile','delete',selected.value);await load();});}
function copy(){draft.value={...draft.value,id:'',name:draft.value.name+' 副本'};}
async function poll(){try{state.value=await invoke('runtimeState');}catch{/* unavailable */}}
function copyLogs(){return navigator.clipboard.writeText((state.value.logs||[]).join('\n'));}
function exportText(text:string,name:string){const url=URL.createObjectURL(new Blob([text],{type:'text/plain'}));const a=document.createElement('a');a.href=url;a.download=name;a.click();URL.revokeObjectURL(url);}
onMounted(async()=>{await action(load);await poll();timer=setInterval(poll,2000);});onUnmounted(()=>clearInterval(timer));
</script>
<template>
<section class="manage-page" data-testid="runtime-panel">
  <header class="manage-heading"><h2>启动配置与只读诊断</h2><p>保存不同启动方式，方便切换显卡运行或低显存设置。先选配置或复制，再保存并启动；保存只修改启动配置，不删除环境，也不改写启动脚本。</p></header>
  <div class="runtime-grid">
    <div class="manage-card">
      <div class="section-heading"><span class="section-number">01</span><h3>配置编辑</h3></div>
      <ManagementSelect label="当前启动配置" v-model="selected" @change="choose" data-testid="profile-select" :options="profiles.map(p=>({value:p.id,label:p.name}))" />
      <div class="manage-fields">
        <label>配置名称<input v-model="draft.name" aria-label="配置名称" data-testid="profile-name" placeholder="配置名称" /></label>
        <ManagementSelect label="运行方式" v-model="draft.mode" :options="[{value:'gpu',label:'GPU · 显卡运行'},{value:'cpu',label:'CPU · 处理器运行'}]" />
        <label>本地端口<input v-model.number="draft.port" type="number" aria-label="端口" data-testid="profile-port" /></label>
        <label>显存与启动参数<input v-model="args" aria-label="参数" data-testid="profile-args" placeholder="--lowvram" /></label>
      </div>
      <div class="manage-actions"><button class="manage-primary" @click="save" data-testid="profile-save">保存并设为默认</button><button @click="copy" data-testid="profile-copy">新增 / 复制</button><button class="manage-danger" @click="remove">删除所选启动配置</button></div>
      <details><summary>环境标识与参数说明</summary><p>环境 ID：{{draft.environmentId || '尚未读取'}}</p><p>只接受显存策略与 --disable-auto-launch；版本支持性在启动前读取本版本 --help 验证。不支持任意脚本或环境变量。旧脚本请在应用外手动运行，不接管其他 Python。</p></details>
    </div>
    <div class="manage-card">
      <div class="section-heading"><span class="section-number">02</span><h3>受管实例状态</h3></div>
      <dl class="status-grid"><div><dt>运行状态</dt><dd>{{statusLabel(state.state)}}</dd></div><div><dt>退出码</dt><dd>{{state.exitCode ?? '—'}}</dd></div><div><dt>运行耗时</dt><dd>{{state.elapsedMs ?? 0}} ms</dd></div></dl>
      <p v-if="state.error" :role="state.state === 'unmanaged' ? 'status' : 'alert'">{{state.error}}</p>
      <div class="manage-actions"><button class="manage-primary" @click="action(async()=>{const r=await invoke('launchProfile',selected);if(!r.ok)throw Error(r.error);await poll();})">启动所选配置</button><button class="manage-danger" @click="action(async()=>{const r=await invoke('runtimeStop');if(!r.ok)throw Error(r.error);await poll();})">终止受管实例</button></div>
      <p class="manage-notice">终止只发送给本应用持有的子进程，Windows 上不是优雅停机；子进程创建的其他进程不自动清理。应用重启后不接管遗留进程。</p>
      <p role="status" data-testid="runtime-message">{{message}}</p>
    </div>
  </div>
  <div class="manage-card">
    <div class="section-heading"><span class="section-number">03</span><h3>运行日志与诊断</h3></div>
    <label>筛选日志<input v-model="search" aria-label="搜索运行日志" placeholder="搜索运行日志" /></label>
    <div class="manage-actions"><button @click="action(copyLogs)">复制日志</button><button @click="exportText((state.logs||[]).join('\n'),'runtime-log.txt')">导出日志</button><button @click="action(async()=>{report=await invoke('healthReport');})" data-testid="health-run">只读健康检测</button></div>
    <pre>{{(state.logs||[]).filter((s:string)=>s.includes(search)).join('\n') || '暂无匹配日志。启动受管实例后将在此显示输出。'}}</pre>
    <div v-if="report" data-testid="health-report" class="manage-stack"><h3>健康报告（脱敏预览）</h3><p v-for="c in report.checks" :key="c.name">{{c.name}} · {{statusLabel(c.status)}} · {{c.detail}}</p><div><button @click="exportText(JSON.stringify(report,null,2),'health-report.json')">导出报告</button></div></div>
  </div>
</section>
</template>
