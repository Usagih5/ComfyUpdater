import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMigrationService, assertMigrationOwnership, assertMigrationPath, captureMigrationRecoveryPoint } from '../src/main/core/environmentMigrate.ts';

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(tmpdir(), 'migration-owned-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const source = path.join(base, 'source'), pkg = path.join(base, 'package'), target = path.join(base, 'target');
  for (const root of [source, pkg]) {
    for (const name of ['ComfyUI/input', 'ComfyUI/output', 'ComfyUI/user', 'ComfyUI/models', 'ComfyUI/custom_nodes', 'python_embeded']) await fs.mkdir(path.join(root, name), { recursive: true });
    await fs.writeFile(path.join(root, 'ComfyUI/main.py'), '# inert');
    await fs.writeFile(path.join(root, 'python_embeded/python.exe'), 'not executable');
  }
  await fs.writeFile(path.join(source, 'ComfyUI/input/data.txt'), 'source bytes');
  const service = createMigrationService({ root: () => source, authorizePath: async p => p, assertStopped: async () => {}, confirm: async () => true, recordPath: path.join(base, 'record.json'), freeBytes: async () => 1e12, registerWorkspace: async () => ({ id: 'fixture' }) });
  const plan = () => service.plan(pkg, target, { models: 'skip' });
  const execute = async () => { const p = await plan(); await service.commitPlan(p.token); return service.execute(p.token, 'fixture', 'experimental'); };
  return { base, source, pkg, target, service, plan, execute };
}

test('migration owns target exclusively, uses internal staging and preserves foreign partial', async t => {
  const f = await fixture(t);
  await fs.mkdir(f.target + '.partial'); await fs.writeFile(path.join(f.target + '.partial', 'foreign'), 'keep');
  const r = await f.execute();
  await assertMigrationOwnership(r);
  assert.equal(await fs.readFile(path.join(f.target, 'ComfyUI/input/data.txt'), 'utf8'), 'source bytes');
  assert.equal(await fs.readFile(path.join(f.target + '.partial', 'foreign'), 'utf8'), 'keep');
  await assert.rejects(fs.stat(path.join(f.target, '.comfyup-staging')), { code: 'ENOENT' });
  assert.ok(r.recoveryPoint.directory.startsWith(f.target + path.sep));
  await fs.writeFile(path.join(f.target, '.comfyup-migration-owner.json'), '{}');
  await assert.rejects(assertMigrationOwnership(r), /所有权/);
});

test('equal, nested and package-overlapping target paths fail closed', async t => {
  const f = await fixture(t);
  for (const target of [f.source, path.join(f.source, 'nested'), f.pkg, path.join(f.pkg, 'nested')]) await assert.rejects(f.service.plan(f.pkg, target, { models: 'skip' }));
});

test('hardlinked source fails instead of copying and existing targets remain untouched', async t => {
  const f = await fixture(t);
  await fs.link(path.join(f.source, 'ComfyUI/input/data.txt'), path.join(f.source, 'ComfyUI/input/link.txt'));
  await assert.rejects(f.execute(), /硬链接/);
  assert.equal(await fs.readFile(path.join(f.source, 'ComfyUI/input/data.txt'), 'utf8'), 'source bytes');
  await fs.unlink(path.join(f.source, 'ComfyUI/input/link.txt'));
  await fs.mkdir(f.target); await fs.writeFile(path.join(f.target, 'foreign'), 'keep');
  await assert.rejects(f.execute(), /已存在/);
  assert.equal(await fs.readFile(path.join(f.target, 'foreign'), 'utf8'), 'keep');
});

test('database recovery copies db WAL SHM read-only and marks WAL view unknown', async t => {
  const f = await fixture(t);
  const db = path.join(f.source, 'ComfyUI/user/comfyui.db');
  for (const suffix of ['', '-wal', '-shm']) await fs.writeFile(db + suffix, 'inert database' + suffix);
  const before = await Promise.all(['', '-wal', '-shm'].map(s => fs.readFile(db + s)));
  const r = await f.execute();
  assert.equal(r.preflight.dbMigrations.autoBacksUp, false);
  assert.equal(r.preflight.dbMigrations.walView, 'unknown');
  assert.equal(r.preflight.dbMigrations.unknownRisk, true);
  assert.equal(r.recoveryPoint.walView, 'unknown'); assert.equal(r.recoveryPoint.files.length, 3);
  for (let i = 0; i < before.length; i++) { const suffix = ['', '-wal', '-shm'][i]; assert.deepEqual(await fs.readFile(db + suffix), before[i]); assert.deepEqual(await fs.readFile(path.join(r.recoveryPoint.directory, 'comfyui.db' + suffix)), before[i]); }
});

test('unstable database fails recovery; destination guards reject escape and hardlinks', async t => {
  const f = await fixture(t); await fs.mkdir(f.target);
  const db = path.join(f.source, 'ComfyUI/user/comfyui.db'); await fs.writeFile(db, 'before');
  let changed = false;
  await assert.rejects(captureMigrationRecoveryPoint(f.source, f.target, async () => { if (!changed) { changed = true; await fs.writeFile(db, 'after'); } }), /变化|不稳定/);
  await assert.rejects(assertMigrationPath(f.target, path.join(f.base, 'outside')), /超出/);
  await fs.writeFile(path.join(f.target, 'one'), 'a'); await fs.link(path.join(f.target, 'one'), path.join(f.target, 'two'));
  await assert.rejects(assertMigrationPath(f.target, path.join(f.target, 'two')), /硬链接/);
});

test('ownership checks reject target directory replacement and unowned legacy records', async t => {
  const f = await fixture(t); const r = await f.execute();
  await assert.rejects(assertMigrationOwnership({ ...r, ownership: undefined }), /所有权/);
  await fs.rename(f.target, f.target + '-original'); await fs.mkdir(f.target);
  await fs.copyFile(path.join(f.target + '-original', '.comfyup-migration-owner.json'), path.join(f.target, '.comfyup-migration-owner.json'));
  await assert.rejects(assertMigrationOwnership(r), /身份变化/);
});

test('tampered item semantics fail before target reservation or record mutation', async t => {
  const f = await fixture(t); const p = await f.plan(); await f.service.commitPlan(p.token);
  const file = path.join(f.base, 'record.json'); const original = await fs.readFile(file, 'utf8');
  for (const change of [i => { i.label = '../escape'; }, i => { i.source = f.pkg; }, i => { i.strategy = 'reference'; }, i => { i.kind = 'unknown'; }]) {
    const r = JSON.parse(original); change(r.items.find(i => i.kind === 'input'));
    const bytes = JSON.stringify(r); await fs.writeFile(file, bytes);
    await assert.rejects(f.service.execute(p.token, 'fixture', 'experimental'));
    await assert.rejects(fs.stat(f.target), { code: 'ENOENT' });
    assert.equal(await fs.readFile(file, 'utf8'), bytes);
  }
});

test('reserved package top-level entries fail before target reservation', async t => {
  const f = await fixture(t); const p = await f.plan(); await f.service.commitPlan(p.token);
  for (const name of ['.comfyup-migration-owner.json', '_comfyup_backups', '.comfyup-staging']) {
    await fs.writeFile(path.join(f.pkg, name), 'foreign');
    await assert.rejects(f.service.execute(p.token, 'fixture', 'experimental'), /保留路径|安装包身份变化/);
    await assert.rejects(fs.stat(f.target), { code: 'ENOENT' });
    await fs.unlink(path.join(f.pkg, name));
  }
});

test('discard removes only the plan record, not foreign partial or target content', async t => {
  const f = await fixture(t); const p = await f.plan(); await f.service.commitPlan(p.token);
  await fs.mkdir(f.target + '.partial'); await fs.writeFile(path.join(f.target + '.partial', 'foreign'), 'keep');
  await fs.mkdir(f.target); await fs.writeFile(path.join(f.target, 'foreign'), 'keep');
  await f.service.discard();
  assert.equal(await fs.readFile(path.join(f.target, 'foreign'), 'utf8'), 'keep');
  assert.equal(await fs.readFile(path.join(f.target + '.partial', 'foreign'), 'utf8'), 'keep');
});


test('whole node replacement preserves package without mixed code', async t => {
  const f=await fixture(t);
  for(const root of [f.source,f.pkg]) await fs.mkdir(path.join(root,'ComfyUI/custom_nodes/demo'),{recursive:true});
  await fs.writeFile(path.join(f.source,'ComfyUI/custom_nodes/demo/source.py'),'source');
  await fs.writeFile(path.join(f.pkg,'ComfyUI/custom_nodes/demo/package.py'),'package');
  await f.execute();
  await assert.rejects(fs.stat(path.join(f.target,'ComfyUI/custom_nodes/demo/package.py')),{code:'ENOENT'});
  assert.equal(await fs.readFile(path.join(f.target,'_comfyup_backups/package-nodes/demo/package.py'),'utf8'),'package');
});

test('new journal resumes verified files and blocks foreign staging without deleting it', async t => {
  const f=await fixture(t); let fail=true;
  const service=createMigrationService({root:()=>f.source,authorizePath:async p=>p,assertStopped:async()=>{},confirm:async()=>true,recordPath:path.join(f.base,'record.json'),freeBytes:async()=>1e12,onProgress:p=>{if(fail && p.stage==='copy' && p.label.includes('data.txt')) {fail=false;throw Error('fixture interruption');}}});
  const p=await service.plan(f.pkg,f.target,{models:'skip'}); await service.commitPlan(p.token);
  await assert.rejects(service.execute(p.token,'test','experimental'),/fixture interruption/);
  const preview=await service.recoverPreview(); assert.equal(preview.allowed,true,preview.blocked.join(';')); assert.ok(preview.verifiedFiles>0);
  const foreign=path.join(f.target,'.comfyup-staging/foreign'); await fs.writeFile(foreign,'keep');
  const blocked=await service.recoverPreview(); assert.equal(blocked.allowed,false); assert.equal(await fs.readFile(foreign,'utf8'),'keep');
  await fs.unlink(foreign);
  const fresh=await service.recoverPreview(); const result=await service.recoverExecute(fresh.token,'test','experimental'); assert.equal(result.stage,'copied');
});


test('real archive owned preflight reuses extraction and default vae succeeds',async t=>{
 const f=await fixture(t); const {execFileSync}=await import('node:child_process');
 const sevenZip=path.join(process.env.USERPROFILE,'scoop','shims','7z.exe');
 try {await fs.stat(sevenZip);}catch{t.skip('7z unavailable');return;}
 for(const root of [f.source,f.pkg]) {await fs.mkdir(path.join(root,'ComfyUI/models/vae_approx'),{recursive:true});await fs.writeFile(path.join(root,'ComfyUI/models/vae_approx/taesdxl_encoder.pth'),'same');}
 const archive=path.join(f.base,'package.7z'); execFileSync(sevenZip,['a',archive,path.join(f.pkg,'*')],{windowsHide:true});
 const progress=[]; const service=createMigrationService({root:()=>f.source,authorizePath:async p=>p,assertStopped:async()=>{},confirm:async()=>true,recordPath:path.join(f.base,'record.json'),freeBytes:async()=>1e12,sevenZip,onProgress:p=>progress.push(p)});
 const p=await service.plan(archive,f.target,{models:'copy'}); assert.equal(p.preparedArchive,true); assert.equal(p.conflicts[0].action,'skip-identical');
 const original = await service.commitPlan(p.token);
 const ownerBytes = await fs.readFile(path.join(f.target,'.comfyup-migration-owner.json'),'utf8');
 const extras = ['advanced','dataset_pic','datasets','workFlowPic'];
 for (const name of extras) { await fs.mkdir(path.join(f.source,name)); await fs.writeFile(path.join(f.source,name,'data.txt'),'extra'); }
 // Candidates are captured by planning, so explicitly prepare this fixture's discovery list.
 original.extraCandidates.push(...extras); await fs.writeFile(path.join(f.base,'record.json'),JSON.stringify(original));
 progress.length=0;
 const updated = await service.updatePlan(p.token,{models:'copy',extraDirs:extras});
 assert.equal(updated.token,original.token); assert.equal(updated.createdAt,original.createdAt);
 assert.deepEqual(updated.ownership,original.ownership); assert.deepEqual(updated.packageIdentity,original.packageIdentity); assert.deepEqual(updated.journal,original.journal);
 assert.equal(updated.conflictsStatus,'pending'); assert.equal(updated.conflicts,undefined);
 assert.equal(updated.items.filter(i=>i.kind==='extraDir').length,4);
 assert.equal(await fs.readFile(path.join(f.target,'.comfyup-migration-owner.json'),'utf8'),ownerBytes);
 assert.ok(!progress.some(p=>/SHA-256|解压|安装包/.test(p.label)));
 const beforeFailure=await fs.readFile(path.join(f.base,'record.json'),'utf8');
 await assert.rejects(service.updatePlan(p.token,{models:'copy',extraDirs:['invalid']}));
 assert.equal(await fs.readFile(path.join(f.base,'record.json'),'utf8'),beforeFailure);
 const r=await service.execute(p.token,'archive','experimental'); assert.equal(r.stage,'copied'); assert.ok(progress.some(p=>p.label.includes('初始化数据库')));
 assert.equal(await fs.readFile(path.join(f.target,'ComfyUI/models/vae_approx/taesdxl_encoder.pth'),'utf8'),'same');
});


test('same-size source conflict changes refresh current decisions before copying',async t=>{
 const f=await fixture(t); await fs.writeFile(path.join(f.pkg,'ComfyUI/input/data.txt'),'package byte');
 const p=await f.plan(); await f.service.commitPlan(p.token);
 await fs.writeFile(path.join(f.source,'ComfyUI/input/data.txt'),'changed byte');
 const result = await f.service.execute(p.token,'test','experimental');
 assert.equal(result.conflictsStatus,'ready');
 assert.equal(await fs.readFile(path.join(f.target,'ComfyUI/input/data.txt'),'utf8'),'changed byte');
 assert.equal(await fs.readFile(path.join(f.target,'_comfyup_backups/package-conflicts/ComfyUI/input/data.txt'),'utf8'),'package byte');
});

test('different bytes preserve package copy and old evidence-less recovery is blocked',async t=>{
 const f=await fixture(t); await fs.writeFile(path.join(f.pkg,'ComfyUI/input/data.txt'),'package byte');
 const r=await f.execute(); assert.equal(await fs.readFile(path.join(f.target,'_comfyup_backups/package-conflicts/ComfyUI/input/data.txt'),'utf8'),'package byte');
 const recordPath=path.join(f.base,'record.json'); delete r.ownership; delete r.journal; await fs.writeFile(recordPath,JSON.stringify(r));
 const preview=await f.service.recoverPreview(); assert.equal(preview.allowed,false); assert.ok(preview.blocked.length);
});
