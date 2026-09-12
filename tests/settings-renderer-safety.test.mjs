// Isolated source regression tests; no Electron, Python, process enumeration or real settings.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const ts = require('typescript');
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'comfy-settings-regression-'));
let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`PASS ${name}`); };
function load(file, mocks, globals = {}) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(path.join(project, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  vm.runInNewContext(code, { exports, require(id) {
    if (id in mocks) return mocks[id];
    throw Error(`Unmocked import: ${id}`);
  }, ...globals }, { filename: file });
  return exports;
}
try {
  const mockFs = { ...fs };
  const settings = load('src/main/core/settings.ts', {
    electron: { app: { getPath: () => owned } }, fs: mockFs, path, crypto
  });
  for (const input of [null, [], false, 'bad', 123]) await check(`normalize invalid ${JSON.stringify(input)}`, () => {
    assert.equal(settings.normalizeSettings(input).windowWidth, 1600);
    assert.equal(settings.normalizeSettings(input).rootDir, settings.DEFAULT_SETTINGS.rootDir);
  });
  for (const number of [NaN, Infinity, -1, 0, '1200']) await check(`invalid window ${number}`, () => {
    assert.equal(settings.normalizeSettings({windowWidth:number,windowHeight:number}).windowWidth,1600);
    assert.equal(settings.normalizeSettings({windowWidth:number,windowHeight:number}).windowHeight,1200);
  });
  await check('window bounds and unknown compatibility', () => {
    const s = settings.normalizeSettings({windowWidth:1,windowHeight:999999, future:true});
    assert.equal(s.windowWidth,960); assert.equal(s.windowHeight,16384); assert.equal(s.future,true);
  });
  await check('string and proxy validation', () => {
    const s = settings.normalizeSettings({rootDir:{},proxyHost:[],proxyPort:'65536'});
    assert.equal(s.rootDir,settings.DEFAULT_SETTINGS.rootDir); assert.equal(s.proxyHost,'127.0.0.1'); assert.equal(s.proxyPort,'7897');
    assert.equal(settings.normalizeSettings({proxyHost:'',proxyPort:''}).proxyPort,'');
  });
  await check('settings roundtrip', () => { settings.saveSettings({...settings.DEFAULT_SETTINGS,rootDir:owned}); assert.equal(settings.loadSettings().rootDir,owned); });
  const disk = fs.readFileSync(path.join(owned,'settings.json'));
  for (const method of ['writeFileSync','renameSync']) await check(`${method} EACCES preserves original and cleans temp`, () => {
    const original = mockFs[method]; let calls=0;
    mockFs[method] = (...args) => { if (method==='renameSync' || ++calls===2) throw Object.assign(Error('EACCES'),{code:'EACCES'}); return original(...args); };
    try { assert.throws(()=>settings.saveSettings({...settings.DEFAULT_SETTINGS,rootDir:'changed'}),/EACCES/); }
    finally { mockFs[method]=original; }
    assert.deepEqual(fs.readFileSync(path.join(owned,'settings.json')),disk);
    assert.equal(fs.readdirSync(owned).filter(n=>n.endsWith('.tmp')).length,0);
  });
  const timers=[];
  const { store } = load('src/renderer/store.ts', {vue:{reactive:x=>x}}, {
    localStorage:{getItem:()=>null},document:{documentElement:{classList:{add(){},remove(){}}}},
    setTimeout:fn=>{timers.push(fn);return timers.length;}
  });
  await check('old finish does not close new progress', () => { store.setProgress(10,'a'); store.finishProgress(); store.setProgress(20,'b'); timers.shift()(); assert.equal(store.progress.active,true); assert.equal(store.progress.percent,20); });
  await check('reset start and repeated finish are ordered', () => { store.finishProgress(); store.resetProgress(); store.setProgress(30,'c'); store.finishProgress(); timers.shift()(); assert.equal(store.progress.active,true); timers.shift()(); assert.equal(store.progress.active,false); });
  const dirs=['models','output','input','user','custom_nodes'];
  for(const dir of dirs) { fs.mkdirSync(path.join(owned,dir)); fs.writeFileSync(path.join(owned,dir,'sentinel'),'unchanged '+dir); }
  const hash=()=>dirs.map(dir=>crypto.createHash('sha256').update(fs.readFileSync(path.join(owned,dir,'sentinel'))).digest('hex')).join();
  const before=hash(); let tracked=''; let clean=''; let failure=false;
  const execFile=(cmd,args,opts,callback)=>{ assert.equal(cmd,'git'); assert.equal(opts.cwd,owned); callback(failure?Error('denied'):null,args[0]==='ls-files'?tracked:clean,''); };
  execFile[require('node:util').promisify.custom]=async(cmd,args,opts)=>new Promise((resolve,reject)=>execFile(cmd,args,opts,(err,stdout,stderr)=>err?reject(err):resolve({stdout,stderr})));
  const detector=load('src/main/core/detector.ts', {fs:{existsSync:fs.existsSync},path,'./pip.js':{},'./system.js':{},'./git.js':{gitDir:()=>owned},child_process:{execFile},util:require('node:util')});
  for(const dir of dirs) await check(`tracked top-level ${dir} detected`,async()=>{ tracked=dir+'/sentinel\0'; const r=await detector.checkDataDirProtection({rootDir:owned}); assert.equal(r.ok,true); assert.equal(r.risky.join(),dir+'/'); });
  await check('deep source names are not data dirs',async()=>{tracked='src/models/code.py\0src/input/code.py\0'; const r=await detector.checkDataDirProtection({rootDir:owned}); assert.equal(r.risky.length,0); });
  await check('clean dryrun still detects untracked data',async()=>{clean='Would remove output/sentinel\n'; const r=await detector.checkDataDirProtection({rootDir:owned}); assert.equal(r.risky.join(),'output/'); });
  await check('git failure is unknown not safe',async()=>{failure=true;const r=await detector.checkDataDirProtection({rootDir:owned}); assert.equal(r.ok,false);});
  await check('all five sentinel hashes unchanged',()=>assert.equal(hash(),before));
  store.versions = [{tag:'v1.0.0',commit:'1111111',isCurrent:true}, {tag:'v2.0.0rc1',commit:'tagobject',isCurrent:false}, {tag:'master',commit:'3333333',isCurrent:false}];
  for (const [operation,tag,commit,expected] of [
    ['update','v2.0.0rc1','2222222','v2.0.0rc1'],
    ['restore','v1.0.0','1111111','v1.0.0'],
    ['master describe','v2.0.0rc1 (+3)','3333333','master'],
    ['non-master describe','v1.0.0 (+1)','4444444',''],
    ['branch','master','3333333','master'],
    ['exact tag wins','v1.0.0','3333333','v1.0.0'],
  ]) await check(`current label ${operation}`,()=>{
    store.status={currentTag:tag,currentCommit:commit+'0'.repeat(33)};
    assert.equal(store.currentVersions.filter(v=>v.isCurrent).map(v=>v.tag).join(),expected);
    assert.equal(store.status.currentTag,tag);
    assert.equal(store.versions[0].isCurrent,true); // cached API flags cannot override detection
  });
  await check('Versions uses derived labels in both list and selection',()=>{
    const source=fs.readFileSync(path.join(project,'src/renderer/pages/Versions.vue'),'utf8');
    assert(source.includes('store.currentVersions.find((x) => x.tag === selected.value)'));
    assert(source.includes('return store.currentVersions.filter('));
    const app=fs.readFileSync(path.join(project,'src/renderer/App.vue'),'utf8');
    const refresh=app.slice(app.indexOf('async function refresh()'),app.indexOf('// IPC 有缓存'));
    assert(refresh.includes('store.status = status')); assert(!refresh.includes('getVersions'));
  });
  console.log(`SETTINGS/RENDERER SAFETY: ${passed} passed, 0 failed`);
} finally {
  assert.equal(path.dirname(owned),path.resolve(os.tmpdir()));
  assert(path.basename(owned).startsWith('comfy-settings-regression-'));
  function safe(p) { const st=fs.lstatSync(p); assert(!st.isSymbolicLink()); if(st.isDirectory()) for(const n of fs.readdirSync(p)) safe(path.join(p,n)); }
  safe(owned); fs.rmSync(owned,{recursive:true,force:true}); assert(!fs.existsSync(owned));
  console.log(`CLEANUP ${owned} exists=${fs.existsSync(owned)}`);
}
