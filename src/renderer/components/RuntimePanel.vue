<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue';
import { invoke } from '../composables/useApi';
const profiles=ref<any[]>([]),selected=ref(''),draft=ref<any>({}),args=ref(''),message=ref(''),state=ref<any>({logs:[]}),report=ref<any>(null),search=ref('');
let timer:ReturnType<typeof setInterval>;
function edit(){draft.value={...profiles.value.find(p=>p.id===selected.value)};args.value=(draft.value.extraArgs||[]).join(' ');}
async function load(){const data=await invoke('getLaunchProfiles');profiles.value=data.profiles;selected.value=data.selected;edit();}
async function action(fn:()=>Promise<any>){try{await fn();message.value='操作完成';}catch(e:any){message.value=e.message;}}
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
<section class="card p-5 my-4 space-y-3" data-testid="runtime-panel">
<h2 class="text-lg">启动配置与只读诊断</h2>
<p class="text-sm text-paper-dim">配置归属当前环境；仅监听 127.0.0.1。直接受管启动不执行或改写 bat。旧脚本请在应用外手动运行，不接管其他 Python。</p>
<div class="flex gap-2 flex-wrap">
<select v-model="selected" @change="choose" data-testid="profile-select"><option v-for="p in profiles" :key="p.id" :value="p.id">{{p.name}}</option></select>
<button @click="copy" data-testid="profile-copy">新增 / 复制</button><button @click="remove">删除</button>
</div>
<div class="flex gap-2 flex-wrap">
<input v-model="draft.name" aria-label="配置名称" data-testid="profile-name" placeholder="配置名称" />
<select v-model="draft.mode" aria-label="运行方式"><option value="gpu">GPU</option><option value="cpu">CPU</option></select>
<input v-model.number="draft.port" type="number" aria-label="端口" data-testid="profile-port" />
<input v-model="args" aria-label="参数" data-testid="profile-args" placeholder="--lowvram" />
<button @click="save" data-testid="profile-save">保存并设为默认</button>
</div>
<p class="text-xs break-all">环境 ID：{{draft.environmentId}}</p>
<p class="text-sm">只接受显存策略与 --disable-auto-launch；版本支持性在启动前读取本版本 --help 验证。不支持任意脚本或环境变量。</p>
<div class="flex gap-3"><button @click="action(async()=>{const r=await invoke('launchProfile',selected);if(!r.ok)throw Error(r.error);await poll();})">启动所选配置</button>
<button @click="action(async()=>{const r=await invoke('runtimeStop');if(!r.ok)throw Error(r.error);await poll();})">终止受管实例</button>
<button @click="action(async()=>{report=await invoke('healthReport');})" data-testid="health-run">只读健康检测</button></div>
<p role="status" data-testid="runtime-message">{{message}}</p>
<p>状态：{{state.state}} · 退出码：{{state.exitCode ?? '—'}} · 耗时：{{state.elapsedMs ?? 0}} ms · {{state.error}}</p>
<p class="text-xs">终止只发送给本应用持有的子进程，Windows 上不是优雅停机；子进程创建的其他进程不自动清理。应用重启后不接管遗留进程。</p>
<input v-model="search" aria-label="搜索运行日志" placeholder="搜索运行日志" />
<button @click="action(copyLogs)">复制日志</button>
<button @click="exportText((state.logs||[]).join('\n'),'runtime-log.txt')">导出日志</button>
<pre class="max-h-48 overflow-auto text-xs whitespace-pre-wrap">{{(state.logs||[]).filter((s:string)=>s.includes(search)).join('\n')}}</pre>
<div v-if="report" data-testid="health-report"><h3>健康报告（脱敏预览）</h3><p v-for="c in report.checks" :key="c.name">{{c.name}} · {{c.status}} · {{c.detail}}</p><button @click="exportText(JSON.stringify(report,null,2),'health-report.json')">导出报告</button></div>
</section>
</template>
<style scoped>
input,select{background:#17191f;color:#eee;border:1px solid #555;border-radius:6px;padding:6px;max-width:250px}button{border:1px solid #666;border-radius:6px;padding:6px 10px}button:hover{background:#333}
</style>
