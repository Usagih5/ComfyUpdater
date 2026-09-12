import { spawn, execFile } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { get } from 'node:http';
import { RuntimeAdapter } from './managedRuntime.js';
function command(file:string,args:string[],cwd:string):Promise<string>{return new Promise((resolve,reject)=>execFile(file,args,{cwd,windowsHide:true,timeout:15000,maxBuffer:512*1024,env:{...process.env,PYTHONDONTWRITEBYTECODE:'1',PYTHONNOUSERSITE:'1',PIP_DISABLE_PIP_VERSION_CHECK:'1'}},(error,stdout,stderr)=>error?reject(new Error(String(stderr||error.message))):resolve(String(stdout))));}
const python=(root:string)=>join(root,'python_embeded','python.exe');
export function productionRuntimeAdapter():RuntimeAdapter{
 const children=new Map<string,ReturnType<typeof spawn>>();
 return {
 async check(root,p){
 if(!existsSync(python(root))||!lstatSync(python(root)).isFile()||!existsSync(join(root,'ComfyUI','main.py'))||!lstatSync(join(root,'ComfyUI','main.py')).isFile())throw new Error('内嵌解释器或 ComfyUI/main.py 缺失');
 await new Promise<void>((resolve,reject)=>{const s=createServer();s.once('error',()=>reject(new Error(`端口 ${p.port} 被占用或不可监听`)));s.listen(p.port,'127.0.0.1',()=>s.close(()=>resolve()));});
 // Ask this installed version, not a hard-coded compatibility promise.
 const help=await command(python(root),['-B','-s',join(root,'ComfyUI','main.py'),'--help'],root);
 if (p.managedArgs?.length && (p.managedArgs.length !== 2 || p.managedArgs[0] !== '--extra-model-paths-config' || !existsSync(p.managedArgs[1]) || lstatSync(p.managedArgs[1]).isSymbolicLink())) throw new Error('受管 YAML 参数无效');
 for(const flag of ['--listen','--port',...(p.mode==='cpu'?['--cpu']:[]),...p.extraArgs,...(p.managedArgs?.length ? ['--extra-model-paths-config'] : [])])if(!help.includes(flag))throw new Error(`此 ComfyUI 版本未声明支持 ${flag}`);
 },
 spawn(root,p,onLog,onExit){
 const child=spawn(python(root),['-B','-s',join(root,'ComfyUI','main.py'),'--listen','127.0.0.1','--port',String(p.port),...(p.mode==='cpu'?['--cpu']:[]),...p.extraArgs,...(p.managedArgs ?? [])],{cwd:root,windowsHide:true,shell:false,stdio:['ignore','pipe','pipe'],env:{...process.env,PYTHONNOUSERSITE:'1',PYTHONDONTWRITEBYTECODE:'1'}});
 children.set(root,child);
 child.stdout?.on('data',b=>onLog(String(b)));child.stderr?.on('data',b=>onLog(String(b)));
 child.once('error',e=>{onLog(e.message);onExit(-1);});child.once('exit',code=>{if(children.get(root)===child)children.delete(root);onExit(code);});
 return {stop:()=>child.exitCode===null&&child.signalCode===null&&child.kill('SIGTERM')};
 },
 async probe(root,p){
 const child=children.get(root);if(!child?.pid||child.exitCode!==null||child.signalCode!==null)return false;
 // Read-only listener identity check; never use this output as a kill target.
 const output=await command('netstat.exe',['-ano','-p','tcp'],root);
 const owned=output.split(/\r?\n/).some(line=>{const cells=line.trim().split(/\s+/);return cells[0]==='TCP'&&cells[1]===`127.0.0.1:${p.port}`&&cells[3]==='LISTENING'&&Number(cells[4])===child.pid;});
 if(!owned)return false;
 return new Promise<boolean>(resolve=>{const req=get(`http://127.0.0.1:${p.port}/queue`,res=>{let body='';res.on('data',b=>{body+=b;if(body.length>65536){req.destroy();resolve(false);}});res.on('end',()=>{try{const json=JSON.parse(body);resolve(res.statusCode===200&&Array.isArray(json.queue_running)&&Array.isArray(json.queue_pending)&&children.get(root)===child&&child.exitCode===null);}catch{resolve(false);}});});req.setTimeout(1500,()=>{req.destroy();resolve(false);});req.on('error',()=>resolve(false));});
 },
 async diagnose(root){
 const checks:Awaited<ReturnType<RuntimeAdapter['diagnose']>>=[];
 for(const [name,args] of [ ['Python',['-B','-s','--version']], ['Torch/CUDA',['-B','-s','-c','import json,torch; print(json.dumps({"torch":torch.__version__,"cuda_build":torch.version.cuda,"cuda_available":torch.cuda.is_available()}))']], ['pip check',['-B','-s','-m','pip','check']] ] as [string,string[]][]){
 try{const detail=await command(python(root),args,root);checks.push({name,status:name==='Torch/CUDA'&&/"cuda_available": false/.test(detail)?'warning':'pass',detail});}catch(e:any){checks.push({name,status:'failed',detail:e.message});}
 }
 for(const name of ['GPU/驱动','磁盘/权限','代理连通性'])checks.push({name,status:'unchecked',detail:'本版未检测；不会联网或自动修复'});
 return checks;
 }
 };
}
