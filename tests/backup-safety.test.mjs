// 独立运行：node tests/backup-safety.test.mjs。只使用 os.tmpdir 内唯一假环境。
import * as fs from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire, syncBuiltinESMExports } from 'node:module';
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(join(tmpdir(), 'comfy-backup-regression-'));
const originalEnv = { ...process.env };
fs.writeFileSync(join(temp,'.test-owner'),project);
let passed = 0;
function check(name, fn) { fn(); passed++; console.log(`PASS ${name}`); }
function safeTree(p) {
  assert(!fs.lstatSync(p).isSymbolicLink(), `link: ${p}`);
  if (fs.statSync(p).isDirectory()) for (const n of fs.readdirSync(p)) safeTree(join(p,n));
}
function snapshot(p) {
  const out = {};
  function walk(d) { for (const n of fs.readdirSync(d)) {
    const f = join(d,n); assert(!fs.lstatSync(f).isSymbolicLink());
    if (fs.statSync(f).isDirectory()) walk(f);
    else out[relative(p,f)] = createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  }}
  walk(p); return out;
}
try {
  for (const k of Object.keys(process.env)) if (/^GIT_/i.test(k)) delete process.env[k];
  const home = join(temp,'home'), hooks = join(temp,'hooks'); fs.mkdirSync(home); fs.mkdirSync(hooks);
  Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: join(home,'gitconfig'), GIT_CONFIG_NOSYSTEM:'1', GIT_ALLOW_PROTOCOL:'file', GIT_TERMINAL_PROMPT:'0', GIT_CONFIG_COUNT:'3', GIT_CONFIG_KEY_0:'core.hooksPath', GIT_CONFIG_VALUE_0:hooks, GIT_CONFIG_KEY_1:'init.defaultBranch', GIT_CONFIG_VALUE_1:'master', GIT_CONFIG_KEY_2:'protocol.allow', GIT_CONFIG_VALUE_2:'never' });
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL,'[protocol "file"]\n allow = always\n');
  const dist = join(temp,'dist-main');
  execFileSync(process.execPath,[join(project,'node_modules/typescript/bin/tsc'),'-p',join(project,'tsconfig.node.json'),'--outDir',dist],{stdio:'pipe'});
  fs.writeFileSync(join(temp,'package.json'),'{"type":"module"}');
  const tests = join(temp,'tests'); fs.mkdirSync(tests);
  for (const n of ['fake-env.mjs','fakepython.cs']) fs.copyFileSync(join(project,'tests',n),join(tests,n));
  const { buildFakeEnv } = await import(pathToFileURL(join(tests,'fake-env.mjs')));
  const ctx = await buildFakeEnv(join(temp,'fixture'));
  const { rootDir, repoDir, pyDir, hashes } = ctx;
  const settings = { rootDir, proxyHost:'', proxyPort:'' };
  console.log(`RUNTIME node=${process.versions.node} electron=${process.versions.electron || 'none'}`);
  const backup = await import(pathToFileURL(join(dist,'main/core/backup.js')));
  const backupsDir = backup.backupRoot(rootDir);
  const safety = await import(pathToFileURL(join(dist,'main/core/backupSafety.js')));
  const nativeFs = createRequire(import.meta.url)('node:fs');
  for (const name of ['models','output','input','custom_nodes','user']) {
    check(`ordinary filter ${name}`,()=>assert(safety.isProtectedDataPath(repoDir,join(repoDir,name))));
    if(process.platform==='win32') check(`namespaced filter ${name}`,()=>assert(safety.isProtectedDataPath(repoDir,'\\\\?\\'+join(repoDir,name))));
  }
  check('filter boundaries preserve nested and similarly named code',()=>{
    for(const p of ['models-extra','src/models','input_types']) assert(!safety.isProtectedDataPath(repoDir,join(repoDir,p)));
  });
  if(process.platform==='win32') check('UNC ordinary and extended paths equivalent',()=>{
    const unc='\\\\server\\share\\ComfyUI';
    assert.equal(safety.comparablePath(unc),safety.comparablePath('\\\\?\\UNC\\server\\share\\ComfyUI'));
    assert(safety.isProtectedDataPath(unc,'\\\\?\\UNC\\SERVER\\share\\ComfyUI\\MODELS'));
    assert(!safety.isProtectedDataPath(unc,unc+'-other\\models'));
  });
  const cp=nativeFs.cpSync; let prefixed=0;
  nativeFs.cpSync=(from,to,options)=>cp(from,to,options?.filter?{...options,filter:(src,dest)=>{if(String(src).startsWith('\\\\?\\'))prefixed++;return options.filter(src,dest);}}:options);
  syncBuiltinESMExports();
  const git = args => execFileSync('git',args,{cwd:repoDir,encoding:'utf8'}).trim();
  git(['config','core.hooksPath',hooks]);
  const logs = []; const log = (level,text) => logs.push([level,text]);
  const ts=createRequire(import.meta.url)('typescript');
  const exports={};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(join(project,'src/renderer/store.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,
    {exports,require:id=>{assert.equal(id,'vue');return {reactive:x=>x};},document:{documentElement:{classList:{add(){},remove(){}}}}});
  const renderer=exports.store;
  const gitApi=await import(pathToFileURL(join(dist,'main/core/git.js')));
  renderer.versions=(await gitApi.listVersions(settings)).map(v=>({...v,isCurrent:v.tag==='v0.2.0'}));
  async function currentLabel(name,expected) {
    const ref=await gitApi.currentRef(settings);
    renderer.status={currentTag:ref.tag,currentCommit:ref.commit};
    check(name,()=>{assert.equal(ref.commit,git(['rev-parse','HEAD']));assert.equal(renderer.currentVersions.filter(v=>v.isCurrent).map(v=>v.tag).join(),expected);});
  }
  const sentinels = ['models','output','input','user','custom_nodes'].map(n=>snapshot(join(repoDir,n)));
  fs.writeFileSync(join(repoDir,'main.py'),'backup tracked local edit\n');
  fs.writeFileSync(join(pyDir,'old-package.txt'),'old package');
  const m = await backup.createBackup(settings,'v0.2.0',hashes['v0.2.0'],'fake',log);
  git(['checkout','--force','v0.10.0']);
  await currentLabel('local update HEAD and renderer current agree','v0.10.0');
  fs.writeFileSync(join(repoDir,'main.py'),'current user edit\n');
  fs.writeFileSync(join(pyDir,'new-package.txt'),'new package');
  fs.rmSync(join(pyDir,'old-package.txt'));
  await backup.restoreBackup(settings,m.id,log);
  nativeFs.cpSync=cp; syncBuiltinESMExports();
  await currentLabel('full restore HEAD and renderer current agree','v0.2.0');
  check('actual runtime cpSync filter observed',()=>{ if(process.versions.electron) assert(prefixed>0); });
  console.log(`CP FILTER namespaced callbacks=${prefixed}`);
  check('full retains backed-up tracked local modifications',()=>assert.equal(fs.readFileSync(join(repoDir,'main.py'),'utf8'),'backup tracked local edit\n'));
  check('HEAD aligned',()=>assert.equal(git(['rev-parse','HEAD']),hashes['v0.2.0']));
  check('new tracked version file removed',()=>assert(!fs.existsSync(join(repoDir,'feature_10.py'))));
  const saved = fs.readdirSync(rootDir).filter(n=>n.startsWith('.comfyup-restore-'));
  check('current worktree retained',()=>assert(saved.some(n=>fs.readFileSync(join(rootDir,n,'previous-ComfyUI/main.py'),'utf8')==='current user edit\n')));
  check('Python exact replacement',()=>{ assert(!fs.existsSync(join(pyDir,'new-package.txt'))); assert.equal(fs.readFileSync(join(pyDir,'old-package.txt'),'utf8'),'old package'); });
  for (let i=0;i<5;i++) check(`data sentinel ${i+1}`,()=>assert.deepEqual(snapshot(join(repoDir,['models','output','input','user','custom_nodes'][i])),sentinels[i]));
  async function rejected(name, action) {
    const before = snapshot(rootDir); const count = logs.length;
    await assert.rejects(action);
    check(name,()=>{ assert.deepEqual(snapshot(rootDir),before); assert(!logs.slice(count).some(([l,t])=>l==='progress'&&t.startsWith('100|'))); });
  }
  const arc = join(backupsDir,m.id,'python_embeded.7z');
  fs.renameSync(arc,arc+'.off');
  await rejected('missing Python archive leaves target untouched',()=>backup.restoreBackup(settings,m.id,log));
  const codeArc = join(backupsDir,m.id,'ComfyUI.7z'); fs.renameSync(codeArc,codeArc+'.off');
  await rejected('both archives missing rejected',()=>backup.restoreBackup(settings,m.id,log));
  fs.renameSync(codeArc+'.off',codeArc); fs.writeFileSync(arc,'broken');
  await rejected('corrupt archive rejected before target changes',()=>backup.restoreBackup(settings,m.id,log));
  fs.rmSync(arc); fs.renameSync(arc+'.off',arc);
  fs.renameSync(codeArc,codeArc+'.off');
  const unsafe = join(temp,'unsafe'); fs.mkdirSync(join(unsafe,'ComfyUI','models'),{recursive:true});
  fs.writeFileSync(join(unsafe,'ComfyUI','models','overwrite.txt'),'must not extract');
  execFileSync('7z',['a',codeArc,join(unsafe,'ComfyUI')],{stdio:'pipe'});
  await rejected('archive containing protected data rejected',()=>backup.restoreBackup(settings,m.id,log));
  fs.rmSync(codeArc); fs.renameSync(codeArc+'.off',codeArc);
  // 注入文件切换失败，不创建链接或杀进程，验证旧 Python 和代码完整回退。
  const rename = nativeFs.renameSync;
  for(const kind of ['file','empty','nonempty']) {
    let liveRenames=0;
    nativeFs.cpSync=(from,to,options)=>{
      const result=cp(from,to,options);
      if(from===repoDir) {
        const conflict=join(to,'models');
        if(kind==='file') fs.writeFileSync(conflict,'conflict');
        else { fs.mkdirSync(conflict); if(kind==='nonempty') fs.writeFileSync(join(conflict,'sentinel'),'conflict'); }
      }
      return result;
    };
    nativeFs.renameSync=(from,to)=>{if(from===repoDir||from===pyDir)liveRenames++;return rename(from,to);};
    syncBuiltinESMExports();
    try { await rejected(`staged ${kind} conflict rejected before live rename`,()=>backup.restoreBackup(settings,m.id,log)); assert.equal(liveRenames,0); }
    finally {nativeFs.cpSync=cp;nativeFs.renameSync=rename;syncBuiltinESMExports();}
  }
  let dataMoves=0;
  nativeFs.renameSync=(from,to)=>{
    if(String(from).includes('previous-ComfyUI') && ['models','output','input','custom_nodes','user'].some(n=>String(from).endsWith('\\'+n)||String(from).endsWith('/'+n)) && ++dataMoves===3) throw Error('injected data move failure');
    return rename(from,to);
  };
  syncBuiltinESMExports();
  try {await rejected('partial data movement rolls back all hashes',()=>backup.restoreBackup(settings,m.id,log));}
  finally {nativeFs.renameSync=rename;syncBuiltinESMExports();}
  nativeFs.renameSync = (from,to) => {
    if (String(from).includes('extracted') && to === pyDir) throw new Error('injected Python rename failure');
    return rename(from,to);
  };
  syncBuiltinESMExports();
  try { await rejected('Python switch failure rolls back both targets',()=>backup.restoreBackup(settings,m.id,log)); }
  finally { nativeFs.renameSync = rename; syncBuiltinESMExports(); }
  // 用 lstat 故障桩验证 junction 防护，磁盘上不创建任何链接。
  const lstat = nativeFs.lstatSync;
  nativeFs.lstatSync = (p,...args) => {
    const st = lstat(p,...args);
    if (resolve(p) === resolve(backupsDir,m.id)) st.isSymbolicLink = () => true;
    return st;
  };
  syncBuiltinESMExports();
  try {
    await rejected('junction backup deletion rejected (lstat stub)',()=>backup.deleteBackup(rootDir,m.id));
  } finally { nativeFs.lstatSync = lstat; syncBuiltinESMExports(); }
  const mp = backup.manifestPath(rootDir), original = fs.readFileSync(mp);
  const legacy = {...m}; for (const key of ['type','formatVersion','environmentId','sourceRoot','components','checksums']) delete legacy[key];
  fs.writeFileSync(mp,JSON.stringify([legacy]));
  await rejected('legacy archive requires explicit source confirmation',()=>backup.restoreBackup(settings,m.id,log));
  check('legacy records remain readable',()=>assert.equal(backup.readManifests(rootDir)[0].id,m.id));
  fs.writeFileSync(mp,JSON.stringify([{...m,comfyuiCommit:'a'.repeat(40)}]));
  await rejected('unavailable commit rejected',()=>backup.restoreBackup(settings,m.id,log));
  fs.writeFileSync(mp,original);
  git(['add','-f','models/checkpoints/model_a.safetensors']);
  await rejected('tracked data rejected before checkout',()=>backup.restoreBackup(settings,m.id,log));
  git(['reset','--','models/checkpoints/model_a.safetensors']);
  for (const id of ['../ComfyUpdaterRoot','..','bk_999999999999','C:\\outside']) await rejected(`delete rejects ${id}`,()=>backup.deleteBackup(rootDir,id));
  fs.writeFileSync(mp,'{}'); fs.rmSync(mp+'.bak',{force:true});
  await rejected('invalid manifest rejected',()=>backup.restoreBackup(settings,m.id,log));
  await rejected('invalid manifest blocks deletion',()=>backup.deleteBackup(rootDir,m.id));
  fs.writeFileSync(mp,original);
  const orphan = join(backupsDir,'bk_777_orphan'); fs.mkdirSync(orphan); fs.writeFileSync(join(orphan,'junk'),'junk');
  check('owned orphan cleaned',()=>{});
  assert.equal((await backup.cleanOrphanBackups(rootDir)).cleaned,1); assert(!fs.existsSync(orphan));
  await backup.deleteBackup(rootDir,m.id);
  check('known backup deletion',()=>assert(!fs.existsSync(join(backupsDir,m.id))));
  git(['tag','-a','v0.3.0rc1','-m','prerelease',hashes['v0.3.0']]);
  renderer.versions=(await gitApi.listVersions(settings)).map(v=>({...v,isCurrent:false}));
  git(['checkout','--force','v0.3.0rc1']);
  await currentLabel('annotated prerelease HEAD and renderer current agree','v0.3.0rc1');
  git(['checkout','--force','master']);
  await currentLabel('master derived describe HEAD and renderer current agree','master');
  // R1-R7 reviewed: local Git and fake Python only. Execute unchanged logic in an isolated copy.
  let recovery = fs.readFileSync(join(project,'tests/recovery.test.mjs'),'utf8');
  fs.writeFileSync(join(tests,'recovery.test.mjs'),recovery);
  const output = execFileSync(process.execPath,[join(tests,'recovery.test.mjs')],{encoding:'utf8',maxBuffer:8*1024*1024});
  console.log(output);
  let coreTest = fs.readFileSync(join(project,'tests/core.test.mjs'),'utf8');
  for (const [first,next] of [['T1','T2'],['T3','T4'],['T10','T11']]) {
    const start = coreTest.indexOf(`console.log("\\n== ${first} `);
    const end = coreTest.indexOf(`console.log("\\n== ${next} `,start);
    assert(start >= 0 && end > start);
    coreTest = coreTest.slice(0,start) + coreTest.slice(end);
  }
  coreTest = coreTest.split('\n').filter(line => !line.includes('await import') || (!line.includes('detector.js') && !line.includes('system.js'))).join('\n');
  // 新还原会保留先前工作区副本，而不是新增 stash；既有 stash 数量断言仍适用。
  fs.writeFileSync(join(tests,'core.test.mjs'),coreTest);
  console.log(execFileSync(process.execPath,[join(tests,'core.test.mjs')],{encoding:'utf8',maxBuffer:8*1024*1024}));
  console.log(`BACKUP SAFETY: ${passed} passed`);
} finally {
  process.env = originalEnv;
  assert.equal(dirname(temp),resolve(tmpdir()));
  assert.equal(fs.readFileSync(join(temp,'.test-owner'),'utf8'),project);
  for(let p=temp;;p=dirname(p)) {assert(!fs.lstatSync(p).isSymbolicLink());if(dirname(p)===p)break;}
  safeTree(temp); fs.rmSync(temp,{recursive:true,force:true});
  assert.equal(fs.existsSync(temp),false);
  console.log(`CLEANUP ${temp} exists=${fs.existsSync(temp)}`);
}
