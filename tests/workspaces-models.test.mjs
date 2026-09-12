import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createWorkspaceService } from '../src/main/core/workspaces.ts';
import { createModelService } from '../src/main/core/models.ts';
import { createModelPathService } from '../src/main/core/modelPaths.ts';
test('concurrent notes preserve both updates and rejected writes do not poison queue', async t => {
  const f = await fixture(t); await f.write('models/a.safetensors'); await f.write('models/b.safetensors');
  const root = path.join(f.dir, 'models'), models = createModelService({ notesPath: path.join(f.dir, 'notes.json') });
  await Promise.all([models.setNote(root, 'a.safetensors', 'A'), models.setNote(root, 'b.safetensors', 'B')]);
  assert.deepEqual(Object.values(await models.notes()).sort(), ['A', 'B']);
  const results = await Promise.allSettled([models.setNote(root, 'missing.safetensors', 'bad'), models.setNote(root, 'a.safetensors', 'A2')]);
  assert.equal(results[0].status, 'rejected'); assert.equal(results[1].status, 'fulfilled');
  assert.deepEqual(Object.values(await models.notes()).sort(), ['A2', 'B']);
});
test('registry handle reads reject oversize and growth with bounded allocation and handle cleanup', async t => {
  const f = await fixture(t), limit = 4 * 1024 * 1024;
  await fs.writeFile(f.registryPath, ' '.repeat(limit + 1));
  await assert.rejects(f.service.list(), /4 MiB/);
  await fs.writeFile(f.registryPath, JSON.stringify({ version: 1, activeId: null, workspaces: [], transactions: [] }));
  let closed = false, readBytes = 0;
  const injected = { ...fs, open: async (...args) => {
    const handle = await fs.open(...args);
    return {
      stat: () => handle.stat(),
      read: async (buffer, offset, length) => {
        readBytes += length; buffer.fill(32, offset, offset + length);
        return { bytesRead: length, buffer };
      },
      close: async () => { closed = true; await handle.close(); }
    };
  } };
  await assert.rejects(createWorkspaceService({ registryPath: f.registryPath, fs: injected }).list(), /4 MiB/);
  assert.equal(readBytes, limit + 1); assert.equal(closed, true);
  assert.equal((await f.service.list()).version, 1);
});
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'comfy-workspaces-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  async function write(relative, data = 'fixture') { const file = path.join(dir, relative); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, data); return file; }
  await write('源 环境/ComfyUI/main.py'); await write('源 环境/python_embeded/python.exe');
  const root = path.join(dir, '源 环境'), registryPath = path.join(dir, 'registry.json');
  return { dir, root, registryPath, write, service: createWorkspaceService({ registryPath, freeBytes: async () => 1e12 }) };
}
test('construction/list/preview are read-only; persistent IDs, canonical duplicate, explicit switch and relocation', async t => {
  const f = await fixture(t); assert.deepEqual((await f.service.list()).workspaces, []); await assert.rejects(fs.stat(f.registryPath));
  const w = await f.service.register({ rootDir: f.root, name: 'Stable', tag: 'stable' });
  assert.equal((await f.service.list()).activeId, null);
  await assert.rejects(f.service.register({ rootDir: path.join(f.root, '.'), name: 'duplicate', tag: 'stable' }));
  const p = await f.service.previewSwitch(w.id); assert.equal((await f.service.list()).activeId, null);
  await f.service.switchTo(w.id, p.fromId); await assert.rejects(f.service.switchTo(w.id, null));
  const moved = path.join(f.dir, 'moved'); await fs.rename(f.root, moved); await assert.rejects(f.service.previewSwitch(w.id));
  const relocated = await f.service.relocate(w.id, f.root, moved); assert.equal(relocated.workspace.id, w.id); assert.equal(relocated.workspace.backupIdentity, w.backupIdentity); assert.equal(relocated.requiresExplicitBackupImport, true);
  assert.equal((await createWorkspaceService({ registryPath: f.registryPath }).list()).workspaces[0].rootDir, moved);
});
test('clone exclusions, space preflight, exclusive target and transaction completion', async t => {
  const f = await fixture(t); await f.write('源 环境/ComfyUI/models/huge.safetensors'); await f.write('源 环境/ComfyUI/user/workflow.json'); await f.write('源 环境/ComfyUI/custom_nodes/node.py'); await f.write('源 环境/ComfyUI/extra_model_paths.yaml', '# personal');
  const w = await f.service.register({ rootDir: f.root, name: 'source', tag: 'stable' }), target = path.join(f.dir, 'clone');
  await assert.rejects(createWorkspaceService({ registryPath: f.registryPath, freeBytes: async () => 0 }).previewClone(w.id, target), /空间/);
  await assert.rejects(f.service.previewClone(w.id, path.join(f.root, 'nested')));
  const p = await f.service.previewClone(w.id, target); assert.ok(p.excluded.includes(path.join('ComfyUI', 'models'))); await assert.rejects(fs.stat(target));
  const c = await f.service.clone(w.id, target, p.token, '实验'); assert.notEqual(c.id, w.id); assert.equal(c.tag, 'experimental');
  await assert.rejects(fs.stat(path.join(target, 'ComfyUI', 'models'))); assert.equal(await fs.readFile(path.join(target, 'ComfyUI', 'main.py'), 'utf8'), 'fixture');
  await assert.rejects(f.service.previewClone(w.id, target), /已存在/); assert.equal((await f.service.list()).transactions[0].status, 'complete');
});
test('clone copy failure and persisted interrupted transaction never register valid targets', async t => {
  const f = await fixture(t), w = await f.service.register({ rootDir: f.root, name: 'source', tag: 'stable' });
  const failing = createWorkspaceService({ registryPath: f.registryPath, fs: { ...fs, copyFile: async () => { throw new Error('injected interruption'); } }, freeBytes: async () => 1e12 });
  const target = path.join(f.dir, 'failed'), p = await failing.previewClone(w.id, target);
  await assert.rejects(failing.clone(w.id, target, p.token, 'bad'), /injected/);
  assert.equal((await f.service.list()).workspaces.length, 1); assert.equal((await f.service.list()).transactions[0].status, 'failed');
  await f.write('failed/ComfyUI/main.py'); await f.write('failed/python_embeded/python.exe');
  await assert.rejects(f.service.register({ rootDir: target, name: 'unsafe', tag: 'experimental' }), /未完成/);
  const state = await f.service.list(); state.transactions[0].status = 'copying'; await fs.writeFile(f.registryPath, JSON.stringify(state));
  await assert.rejects(f.service.register({ rootDir: target, name: 'unsafe', tag: 'experimental' }), /未完成/);
});
test('junction roots rejected, scanner skips junctions, file traversal rejected', async t => {
  const f = await fixture(t), link = path.join(f.dir, 'linked'); await fs.symlink(f.root, link, 'junction');
  await assert.rejects(f.service.register({ rootDir: link, name: 'link', tag: 'stable' }), /symlink/);
  await f.write('models/a.safetensors', 'abc'); await fs.symlink(f.root, path.join(f.dir, 'models', 'escape'), 'junction');
  const models = createModelService(), scan = await models.scan(path.join(f.dir, 'models')); assert.equal(scan.files.length, 1); assert.equal(scan.warnings.length, 1);
  await assert.rejects(models.hash(path.join(f.dir, 'models'), '../源 环境/ComfyUI/main.py'), /越界/);
  const w = await f.service.register({ rootDir: f.root, name: 'source', tag: 'stable' }); await fs.symlink(path.join(f.dir, 'models'), path.join(f.root, 'linked-models'), 'junction');
  await assert.rejects(f.service.previewClone(w.id, path.join(f.dir, 'clone')), /symlink/);
});
test('read-only search/occupancy/suspected duplicates/hash/bounded metadata, isolated notes and confirmed injected trash', async t => {
  const f = await fixture(t); await f.write('models/a/same.safetensors', 'abc'); await f.write('models/b/same.safetensors', 'def'); await f.write('models/b/other.safetensors', 'abcd'); await f.write('models/a/same.json', '{"description":"<script>not executed</script>"}');
  const root = path.join(f.dir, 'models'), calls = [], models = createModelService({ notesPath: path.join(f.dir, 'notes.json'), trash: async file => { calls.push(file); } });
  const scan = await models.scan(root, 'same'); assert.equal(scan.files.length, 2); assert.equal(scan.modelBytes, 10); assert.equal(scan.suspectedDuplicates.length, 1);
  assert.equal((await models.scan(root, '', 1)).truncated, true);
  assert.equal((await models.hash(root, 'a/same.safetensors')).sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.match((await models.metadata(root, 'a/same.safetensors')).data.description, /not executed/);
  await f.write('models/a/same.json', 'x'.repeat(256 * 1024 + 1)); assert.equal((await models.metadata(root, 'a/same.safetensors')).warnings.length, 1);
  await models.setNote(root, 'a/same.safetensors', 'local'); assert.equal(Object.values(await models.notes())[0], 'local');
  const p = await models.previewTrash(root, 'a/same.safetensors'); await assert.rejects(models.trash(root, 'a/same.safetensors', p.token, false)); assert.equal(calls.length, 0);
  await models.trash(root, 'a/same.safetensors', p.token, true); assert.equal(calls.length, 1); assert.equal(await fs.readFile(p.file, 'utf8'), 'abc');
  await f.write('models/a/same.safetensors', 'changed'); await assert.rejects(models.trash(root, 'a/same.safetensors', p.token, true), /变化/);
});
test('shared config exports verifiable independent YAML, preserves original bytes and refuses overwrite', async t => {
  const f = await fixture(t), original = await f.write('源 环境/ComfyUI/extra_model_paths.yaml', '# comment\ncustom: &x\n  checkpoints: "D:\\personal"\n'); await fs.mkdir(path.join(f.dir, 'shared # 模型'));
  const bytes = await fs.readFile(original), service = createModelPathService(), entries = [{ kind: 'checkpoints', directory: path.join(f.dir, 'shared # 模型') }], p = await service.preview(entries);
  const out = path.join(f.dir, 'managed.yaml'); await assert.rejects(fs.stat(out));
  const exported = await service.exportConfig(entries, out, p.sha256); assert.deepEqual(exported.launchArgs, ['--extra-model-paths-config', out]); assert.equal(exported.active, false);
  const scalar = p.content.split('  checkpoints: ')[1].trim(); assert.equal(JSON.parse(scalar), entries[0].directory);
  assert.deepEqual(await fs.readFile(original), bytes); await assert.rejects(service.exportConfig(entries, original, p.sha256)); await assert.rejects(service.exportConfig(entries, out, p.sha256));
  await assert.rejects(service.preview([{ kind: '__proto__', directory: entries[0].directory }]));
});
