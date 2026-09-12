import { LaunchProfile, redact } from './launchProfiles.js';
export interface RuntimeAdapter {
 check(root:string,profile:LaunchProfile):Promise<void>;
 spawn(root:string,profile:LaunchProfile,onLog:(text:string)=>void,onExit:(code:number|null)=>void): {stop():boolean};
 probe(root:string,profile:LaunchProfile):Promise<boolean>;
 diagnose(root:string):Promise<{name:string;status:'pass'|'warning'|'failed'|'unchecked';detail:string}[]>;
}
export class ManagedRuntime {
 private diagnosing=false;
 private probes=new Map<string,Promise<boolean>>();
 private runs=new Map<string,{state:string;ready:boolean;running:boolean;startedAt:number;exitCode:number|null;error:string;profile:LaunchProfile;logs:string[];child?:{stop():boolean}}>();
 constructor(private adapter:RuntimeAdapter){}
 hasRunning():boolean{return this.diagnosing || [...this.runs.values()].some(r=>r.running);}
 hasPreparing():boolean{return [...this.runs.values()].some(r=>r.running&&!r.child); }
 async launch(root:string,profile:LaunchProfile){
 if(this.hasRunning() || this.probes.has(root)) return {ok:false,error:'本环境已有受管实例'};
 const run={state:'starting',ready:false,running:true,startedAt:Date.now(),exitCode:null as number|null,error:'',profile,logs:[] as string[],child:undefined as {stop():boolean}|undefined};this.runs.set(root,run);
 try{await this.adapter.check(root,profile);run.child=this.adapter.spawn(root,profile,text=>{run.logs.push(redact(text.slice(-8192),root));if(run.logs.length>500)run.logs.shift();},code=>{run.running=false;run.ready=false;run.exitCode=code;run.state=code===0?'exited':'failed';});return {ok:true,ready:false};}
 catch(e:any){run.running=false;run.state='failed';run.error=redact(e.message,root);return {ok:false,error:run.error};}
 }
 async state(root:string){const r=this.runs.get(root);if(!r)return {state:'unmanaged',running:false,ready:false,logs:[],error:'没有本次应用启动的受管实例'};
 if(r.running&&r.state==='starting'){
 try {let probe=this.probes.get(root);if(!probe){probe=this.adapter.probe(root,r.profile);this.probes.set(root,probe);probe.finally(()=>{if(this.probes.get(root)===probe)this.probes.delete(root);}).catch(()=>{});}const ready=await probe;if(r.running&&r.state==='starting'&&ready){r.ready=true;r.state='ready';}}catch{/* keep unknown */}
 if(r.running&&!r.ready&&Date.now()-r.startedAt>60000){r.state='timeout';r.error='就绪超时；进程保留，请查看日志或停止受管实例';}
 }
 const {child,...state}=r;return {...state,elapsedMs:Date.now()-r.startedAt};}
 stop(root:string){const r=this.runs.get(root);if(!r?.running||!r.child)return {ok:false,error:'无可停止的受管子进程；不会枚举或终止其他 Python'};
 const previous=r.state;r.state='stopping';r.ready=false;
 if(!r.child.stop()){r.state=previous;return {ok:false,error:'受管子进程终止请求失败'};}return {ok:true,killed:0,message:'已发送终止请求，等待退出事件；Windows 上不是优雅停机'};}
 async diagnose(root:string){if(this.diagnosing)throw new Error('诊断正在进行');this.diagnosing=true;try{return {createdAt:new Date().toISOString(),checks:(await this.adapter.diagnose(root)).map(x=>({...x,detail:redact(x.detail,root)}))};}finally{this.diagnosing=false;}}
}
