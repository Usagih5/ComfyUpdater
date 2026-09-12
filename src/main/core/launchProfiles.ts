import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, lstatSync } from 'node:fs';
import { dirname, join, resolve, parse } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
export interface LaunchProfile { id: string; environmentId: string; name: string; mode: 'gpu'|'cpu'; port: number; extraArgs: string[]; managedArgs?: string[] }
export function environmentKey(root: string) { return createHash('sha256').update(resolve(root).toLowerCase()).digest('hex'); }
export function validateProfile(p: any, environmentId: string): LaunchProfile {
 if (!p || p.environmentId !== environmentId || typeof p.name !== 'string' || !p.name.trim() || p.name.length>80 || !['gpu','cpu'].includes(p.mode) || !Number.isInteger(p.port) || p.port<1024 || p.port>65535) throw new Error('配置所属环境、名称、模式或端口无效（1024–65535）');
 if (!Array.isArray(p.extraArgs) || p.extraArgs.length>16 || p.extraArgs.some((a:any)=>typeof a!=='string' || !['--lowvram','--normalvram','--highvram','--novram','--disable-auto-launch'].includes(a))) throw new Error('不支持的参数；端口、监听地址和执行路径由启动器管理');
 if (p.extraArgs.filter((a:string)=>a.endsWith('vram')).length>1) throw new Error('显存参数互斥');
 if (p.id && !/^[a-zA-Z0-9-]{1,80}$/.test(p.id)) throw new Error('无效配置ID');
 return {id:p.id || randomUUID(), environmentId, name:p.name.trim(),mode:p.mode,port:p.port,extraArgs:[...new Set<string>(p.extraArgs)]};
}
export class LaunchProfiles {
 constructor(private directory: string) {}
 private file(root:string) { let p=resolve(this.directory); while(p!==parse(p).root){if(existsSync(p)&&lstatSync(p).isSymbolicLink())throw new Error('配置路径不允许链接');p=dirname(p);} return join(this.directory,environmentKey(root)+'.json'); }
 list(root:string): {profiles:LaunchProfile[]; selected:string} {
 const file=this.file(root), env=environmentKey(root);
 if(!existsSync(file)) return {profiles:[validateProfile({id:'gpu',environmentId:env,name:'默认 GPU',mode:'gpu',port:8188,extraArgs:[]},env),validateProfile({id:'cpu',environmentId:env,name:'默认 CPU',mode:'cpu',port:8188,extraArgs:[]},env)],selected:'gpu'};
 if(lstatSync(file).isSymbolicLink())throw new Error('拒绝链接配置');
 const data=JSON.parse(readFileSync(file,'utf8'));
 if(data.version!==1 || !Array.isArray(data.profiles))throw new Error('不支持的启动配置格式');
 const profiles=data.profiles.map((p:any)=>validateProfile(p,env));
 if(!profiles.length || new Set(profiles.map((p:LaunchProfile)=>p.id)).size!==profiles.length || !profiles.some((p:LaunchProfile)=>p.id===data.selected)) throw new Error('启动配置索引损坏');
 return {profiles,selected:data.selected};
 }
 change(root:string,action:string,value:any) {
 const data=this.list(root);
 if(action==='save'){const p=validateProfile(value,environmentKey(root));data.profiles=data.profiles.filter(x=>x.id!==p.id);data.profiles.push(p);data.selected=p.id;}
 else if(action==='select'){if(!data.profiles.some(p=>p.id===value))throw new Error('配置不存在');data.selected=value;}
 else if(action==='delete'){data.profiles=data.profiles.filter(p=>p.id!==value);if(!data.profiles.length)throw new Error('至少保留一个配置');if(data.selected===value)data.selected=data.profiles[0].id;}
 else throw new Error('未知配置操作');
 const file=this.file(root);mkdirSync(dirname(file),{recursive:true});
 if(existsSync(file)&&lstatSync(file).isSymbolicLink() || existsSync(file+'.tmp')&&lstatSync(file+'.tmp').isSymbolicLink())throw new Error('拒绝链接配置');
 writeFileSync(file+'.tmp',JSON.stringify({version:1,...data},null,2),{flush:true});renameSync(file+'.tmp',file);return data;
 }
}
export function redact(text:string,root:string) { return text.split(root).join('<environment>').replace(/[A-Za-z]:[\\/][^\r\n"<>]*/g,'<path>').replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi,'$1<credentials>@').replace(/((?:token|password|secret|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi,'$1<redacted>'); }
