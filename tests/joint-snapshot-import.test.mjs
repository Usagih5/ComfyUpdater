import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url), ts = require('typescript');
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const build = await fs.mkdtemp(path.join(os.tmpdir(), 'comfy-joint-build-')), fixtures = [];
for (const name of ['nodeSafety', 'environment', 'jointSnapshot', 'backupImport']) {
  const text = await fs.readFile(path.join(project, 'src/main/core', name + '.ts'), 'utf8');
  await fs.writeFile(path.join(build, name + '.js'), ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText);
}
const { createJointSnapshotService, snapshotDigest } = require(path.join(build, 'jointSnapshot.js'));
const { createBackupImportService } = require(path.join(build, 'backupImport.js'));
async function fixture(extra = {}) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'comfy-joint-fixture-')); fixtures.push(temp);
  const root = path.join(temp, '环境 with spaces'), store = path.join(temp, 'joint'), disabledNodes = path.join(temp, 'node-management/disabled'), config = path.join(temp, 'config/profiles.json');
  for (const p of ['ComfyUI/custom_nodes', 'ComfyUI/models', 'ComfyUI/output', 'ComfyUI/input', 'ComfyUI/user', 'python_embeded']) await fs.mkdir(path.join(root, p), { recursive: true });
  await fs.mkdir(disabledNodes, { recursive: true }); await fs.mkdir(path.dirname(config));
  for (const [p, text] of [['ComfyUI/main.py','old-code'],['python_embeded/python.exe','inert-fixture'],['ComfyUI/custom_nodes/node.py','old-node'],['ComfyUI/models/sentinel','KEEP'],['ComfyUI/output/sentinel','KEEP']]) await fs.writeFile(path.join(root, p), text);
  await fs.writeFile(config, '{"fixture":true}'); await fs.writeFile(path.join(disabledNodes, 'off.py'), 'disabled');
  let locked = false;
  const deps = { root, store, disabledNodes, configFiles: [config], withExclusive: async work => { assert.equal(locked, false); locked = true; try { return await work(); } finally { locked = false; } }, assertStopped: async () => { assert.ok(locked); }, assertNoOtherPending: async () => {}, confirm: async () => true, metadata: async () => { assert.ok(locked); return { nodes: ['fixture'], launch: { fixture: true }, managedModelPaths: [{ directory: path.join(root, 'ComfyUI/models') }] }; }, ...extra };
  return { temp, root, store, config, disabledNodes, deps, service: createJointSnapshotService(deps) };
}
test.after(async () => { for (const p of fixtures) await fs.rm(p, { recursive: true, force: true }); await fs.rm(build, { recursive: true, force: true }); });
test('joint byte restore covers Python, enabled/disabled nodes, config; protected payload untouched', async () => {
  const f = await fixture(), m = await f.service.create(); assert.equal(m.restorable, true); assert.equal(m.atomic, false);
  await fs.writeFile(path.join(f.root, 'ComfyUI/main.py'), 'new-code');
  await fs.writeFile(path.join(f.root, 'ComfyUI/added.py'), 'new-file');
  await fs.writeFile(path.join(f.root, 'python_embeded/added-package'), 'new-package');
  await fs.writeFile(path.join(f.root, 'ComfyUI/custom_nodes/node.py'), 'new-node');
  await fs.writeFile(path.join(f.disabledNodes, 'off.py'), 'new-disabled'); await fs.writeFile(f.config, 'new-config');
  const r = await f.service.restore(m.id); assert.equal(r.success, true); assert.equal(r.state, 'committed');
  assert.equal(await fs.readFile(path.join(f.root, 'ComfyUI/main.py'), 'utf8'), 'old-code');
  await assert.rejects(fs.stat(path.join(f.root, 'ComfyUI/added.py'))); await assert.rejects(fs.stat(path.join(f.root, 'python_embeded/added-package')));
  assert.equal(await fs.readFile(path.join(f.root, 'ComfyUI/custom_nodes/node.py'), 'utf8'), 'old-node');
  assert.equal(await fs.readFile(path.join(f.disabledNodes, 'off.py'), 'utf8'), 'disabled'); assert.equal(await fs.readFile(f.config, 'utf8'), '{"fixture":true}');
  assert.equal(await fs.readFile(path.join(f.root, 'ComfyUI/models/sentinel'), 'utf8'), 'KEEP');
  assert.equal(await fs.readFile(path.join(f.root, 'ComfyUI/output/sentinel'), 'utf8'), 'KEEP');
  assert.ok((await fs.readdir(path.join(f.store, 'operations', r.id, 'previous'))).length);
});
test('all components verified before any restore mutation; scope tampering rejected', async () => {
  const f = await fixture(), m = await f.service.create(), before = await snapshotDigest(f.root);
  const n = m.items.findIndex(i => i.component === 'config');
  await fs.writeFile(path.join(f.store, 'snapshots', m.id, 'payload', String(n)), 'corrupt');
  await assert.rejects(f.service.restore(m.id), /corrupt/); assert.deepEqual(await snapshotDigest(f.root), before);
  const file = path.join(f.store, 'snapshots', m.id, 'manifest.json'); m.items[n].target = path.join(f.temp, 'outside'); await fs.writeFile(file, JSON.stringify(m));
  await assert.rejects(f.service.verify(m.id), /scope/);
});
test('failed cross-component restore rolls back without claiming success', async () => {
  let fail = false; const f = await fixture({ checkpoint: async phase => { if (fail && phase === 'component:python') throw Error('injected commit failure'); } });
  const m = await f.service.create(); await fs.writeFile(path.join(f.root, 'ComfyUI/main.py'), 'before-restore'); const before = await snapshotDigest(f.root);
  fail = true; const r = await f.service.restore(m.id); assert.equal(r.state, 'rolled-back'); assert.equal(r.success, false); assert.deepEqual(await snapshotDigest(f.root), before); assert.equal((await f.service.pending()).length, 0);
});
test('rollback failure stays partial and restart retries durable move journal', async () => {
  let fail = false; const f = await fixture({ checkpoint: async phase => { if (fail && (phase === 'component:python' || phase === 'rollback')) throw Error('injected failure'); } });
  const m = await f.service.create(); await fs.writeFile(path.join(f.root, 'ComfyUI/main.py'), 'before'); const before = await snapshotDigest(f.root);
  fail = true; const r = await f.service.restore(m.id); assert.equal(r.state, 'partial'); assert.equal(r.success, false); assert.equal((await f.service.pending()).length, 1); await assert.rejects(f.service.create(), /pending/);
  fail = false; const restarted = createJointSnapshotService(f.deps), recovered = await restarted.recover(r.id); assert.equal(recovered.state, 'rolled-back'); assert.deepEqual(await snapshotDigest(f.root), before); assert.equal((await restarted.pending()).length, 0);
});
test('snapshot freeze rejects changes and retains visibly pending snapshot', async () => {
  let root; const f = await fixture({ checkpoint: async phase => { if (phase === 'snapshot:0') await fs.writeFile(path.join(root, 'ComfyUI/main.py'), 'raced'); } }); root = f.root;
  await assert.rejects(f.service.create(), /changed/); const list = await f.service.list(); assert.equal(list[0].state, 'pending');
});
test('cancel, running, hardlinks and overlapping layout fail closed', async () => {
  const f = await fixture({ confirm: async () => false }); await assert.rejects(f.service.create(), /cancelled/);
  assert.throws(() => createJointSnapshotService({ ...f.deps, store: f.root }), /outside/);
  const s = createJointSnapshotService({ ...f.deps, assertStopped: async () => { throw Error('running'); } }); await assert.rejects(s.create(), /running/);
  await fs.link(path.join(f.root, 'ComfyUI/main.py'), path.join(f.root, 'ComfyUI/link.py'));
  await assert.rejects(createJointSnapshotService({ ...f.deps, confirm: async () => true }).create(), /link/i);
});
async function legacy(f, extra = {}) {
  const base = path.join(f.temp, 'legacy'), sourceDirectory = path.join(base, 'bk_123'), sourceManifest = path.join(base, 'manifest.json'), sourceRoot = path.join(f.temp, 'historical-root');
  await fs.mkdir(sourceDirectory, { recursive: true });
  // Deliberately synthetic archive fixture: injected validator ONLY; no real archive/executable is invoked.
  for (const n of ['ComfyUI', 'python_embeded']) await fs.writeFile(path.join(sourceDirectory, n + '.7z'), 'fixture:' + n);
  const original = [{ id: 'bk_123', createdAt: '2020-01-01T00:00:00Z', comfyuiTag: 'fixture', comfyuiCommit: 'a'.repeat(40), torchVersion: 'fixture', pipSnapshotPath: '', sizeBytes: 32 }];
  await fs.writeFile(sourceManifest, JSON.stringify(original));
  const deps = { root: f.root, store: path.join(f.temp, 'imports'), withExclusive: work => work(), assertStopped: async () => {}, assertNoPending: async () => {}, authorizeSource: async p => { assert.ok(p.startsWith(f.temp + path.sep)); return p; }, confirmSource: async () => true, validateArchive: async (file, expected) => { assert.equal(await fs.readFile(file, 'utf8'), 'fixture:' + expected); }, ...extra };
  return { request: { sourceDirectory, sourceManifest, sourceRoot, backupId: 'bk_123' }, deps, service: createBackupImportService(deps) };
}
test('legacy confirmed import copies new ID, preserves original bytes, records lowered guarantees', async () => {
  const f = await fixture(), l = await legacy(f), before = await snapshotDigest(path.dirname(l.request.sourceDirectory));
  const r = await l.service.importBackup(l.request); assert.notEqual(r.id, l.request.backupId); assert.equal(r.userConfirmed, true); assert.equal(r.restorable, false); assert.ok(r.degraded.length >= 3); assert.equal(r.source.sourceRoot, l.request.sourceRoot);
  assert.deepEqual(await snapshotDigest(path.dirname(l.request.sourceDirectory)), before); assert.equal((await l.service.list())[0].state, 'complete');
  const r2 = await l.service.importBackup(l.request); assert.notEqual(r.id, r2.id);
  await fs.writeFile(path.join(l.deps.store, r.id, 'payload/ComfyUI.7z'), 'corrupt'); assert.equal((await l.service.list()).find(i => i.id === r.id).state, 'pending');
});
test('legacy missing confirmation, corrupt archives, declared foreign identity, cross-path rejected', async () => {
  const f = await fixture(), l = await legacy(f, { confirmSource: async () => false });
  await assert.rejects(l.service.importBackup(l.request), /confirmation/); await assert.rejects(fs.stat(l.deps.store));
  const service = createBackupImportService({ ...l.deps, confirmSource: async () => true });
  await assert.rejects(service.importBackup({ ...l.request, sourceManifest: path.join(f.temp, 'manifest.json') }), /cross-path/);
  await fs.writeFile(path.join(l.request.sourceDirectory, 'ComfyUI.7z'), 'bad'); await assert.rejects(service.importBackup(l.request));
  await fs.writeFile(path.join(l.request.sourceDirectory, 'ComfyUI.7z'), 'fixture:ComfyUI');
  const manifest = JSON.parse(await fs.readFile(l.request.sourceManifest)); manifest[0].environmentId = '0'.repeat(64); await fs.writeFile(l.request.sourceManifest, JSON.stringify(manifest));
  await assert.rejects(service.importBackup(l.request), /identity/); await assert.rejects(fs.stat(l.deps.store));
});
test('legacy mutation during confirmation and traversing pip reference refused', async () => {
  const f = await fixture(), l = await legacy(f);
  const s = createBackupImportService({ ...l.deps, confirmSource: async () => { await fs.writeFile(path.join(l.request.sourceDirectory, 'pip_freeze.txt'), 'changed'); return true; } });
  await assert.rejects(s.importBackup(l.request), /changed/);
  const manifest = JSON.parse(await fs.readFile(l.request.sourceManifest)); manifest[0].pipSnapshotPath = '../external'; await fs.writeFile(l.request.sourceManifest, JSON.stringify(manifest));
  await assert.rejects(l.service.importBackup(l.request), /cross-path/);
});
