import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url), ts = require('typescript');
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const build = await fs.mkdtemp(path.join(os.tmpdir(), 'comfy-node-build-'));
for (const name of ['nodeSafety', 'nodeManager', 'workflows']) {
  const text = await fs.readFile(path.join(project, 'src/main/core', name + '.ts'), 'utf8');
  const output = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  await fs.writeFile(path.join(build, name + '.js'), output.outputText);
}
const { createNodeManagementService } = require(path.join(build, 'nodeManager.js'));
const { analyzeWorkflow, createWorkflowService } = require(path.join(build, 'workflows.js'));
const safety = require(path.join(build, 'nodeSafety.js'));
const fixtures = [];
test('same-volume validation runs before storage creation or command execution', async () => {
  const f = await fixture({ execute: async () => { assert.fail('No command may execute'); } });
  await safety.assertSameVolume([f.nodes, f.managed]);
  await assert.rejects(safety.assertSameVolume([f.nodes, f.managed], async p => p === f.nodes ? 1 : 2), /same volume/);
  const original = safety.assertSameVolume; let checks = 0;
  safety.assertSameVolume = async paths => { checks++; assert.ok(paths.includes(f.nodes)); throw Error('must be on the same volume'); };
  try {
    await assert.rejects(f.service.preview({ action: 'install', name: 'X', source: 'https://example.test/repo', revision: 'a'.repeat(40) }), /same volume/);
    await assert.rejects(fs.stat(f.managed)); assert.equal(checks, 1);
  } finally { safety.assertSameVolume = original; }
});
test('identity and operation metadata enforce byte and enumeration limits', async () => {
  const f = await fixture(); await f.service.list();
  const identity = path.join(f.managed, 'identity.json'), original = await fs.readFile(identity);
  await fs.writeFile(identity, ' '.repeat(16 * 1024 + 1));
  await assert.rejects(f.service.list(), /size limit/); await fs.writeFile(identity, original);
  const op = path.join(f.managed, 'operations', 'a'.repeat(36)); await fs.mkdir(op);
  await fs.writeFile(path.join(op, 'record.json'), ' '.repeat(64 * 1024 + 1));
  await assert.rejects(f.service.records(), /size limit/);
  await fs.rm(op, { recursive: true });
  for (let i = 0; i < 1001; i++) await fs.writeFile(path.join(f.managed, 'operations', 'ignored-' + i), '');
  await assert.rejects(f.service.records(), /entry limit/);
  const bounded = path.join(f.temp, 'bounded.json'); await fs.writeFile(bounded, '{"a":1}');
  assert.deepEqual(await safety.readBoundedJson(bounded, 7), { a: 1 });
  await assert.rejects(safety.readBoundedJson(bounded, 6), /size limit/);
});
async function fixture(extra = {}) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'comfy-node-fixture-')); fixtures.push(temp);
  const root = path.join(temp, '环境 with spaces'), nodes = path.join(root, 'ComfyUI/custom_nodes'), managed = path.join(temp, 'managed');
  await fs.mkdir(nodes, { recursive: true });
  const calls = [];
  const deps = { environmentId: 'fixture-only', environmentRoot: root, customNodesDir: nodes, managedDir: managed, withExclusive: work => work(), assertStopped: async () => {}, confirm: async () => true, ...extra };
  return { temp, root, nodes, managed, calls, deps, service: createNodeManagementService(deps) };
}
async function add(f, name = 'Demo') { const p = path.join(f.nodes, name); await fs.mkdir(p, { recursive: true }); await fs.writeFile(path.join(p, '__init__.py'), 'original'); return p; }
async function action(f, action, name = 'Demo', rest = {}) { const p = await f.service.preview({ action, name, ...rest }); return f.service.apply(p.id); }
test.after(async () => { for (const dir of fixtures) await fs.rm(dir, { recursive: true, force: true }); await fs.rm(build, { recursive: true, force: true }); });
test('local inventory does not execute commands; file and directory disable/restore', async () => {
  const f = await fixture({ execute: async () => { throw Error('must not execute'); } }); await add(f); await fs.writeFile(path.join(f.nodes, 'single.py'), 'single');
  assert.equal((await f.service.list()).items.length, 2);
  for (const name of ['Demo', 'single.py']) {
    const r = await action(f, 'disable', name); assert.equal((await f.service.list()).items.find(n => n.name === name).enabled, false);
    assert.equal(await fs.stat(path.join(f.managed, 'disabled', name)).then(() => true), true);
    await f.service.restore(r.id); assert.equal((await f.service.list()).items.find(n => n.name === name).enabled, true);
  }
});
test('uninstall snapshot restores bytes and preserves later user changes', async () => {
  const f = await fixture(); await add(f); const r = await action(f, 'uninstall');
  await assert.rejects(fs.stat(path.join(f.nodes, 'Demo')));
  await add(f); await fs.writeFile(path.join(f.nodes, 'Demo/user.txt'), 'KEEP');
  await f.service.restore(r.id);
  assert.equal(await fs.readFile(path.join(f.nodes, 'Demo/__init__.py'), 'utf8'), 'original');
  const displaced = path.join(f.managed, 'operations', r.id, 'displaced');
  const dirs = await fs.readdir(displaced); assert.equal(await fs.readFile(path.join(displaced, dirs[0], 'user.txt'), 'utf8'), 'KEEP');
});
test('unsafe names, hardlinks, junction trees and outside storage rejected', async () => {
  const f = await fixture(); await add(f);
  for (const name of ['../x', 'CON', 'x:ads', 'a/b']) await assert.rejects(f.service.preview({ action: 'disable', name }));
  assert.throws(() => createNodeManagementService({ ...f.deps, managedDir: path.join(f.root, 'store') }));
  await fs.link(path.join(f.nodes, 'Demo/__init__.py'), path.join(f.nodes, 'linked.py'));
  const list = await f.service.list(); assert.equal(list.items.length, 0); assert.ok(list.warnings.length >= 2);
  const outside = path.join(f.temp, 'outside'); await fs.mkdir(outside); await fs.writeFile(path.join(outside, 'sentinel'), 'KEEP');
  await fs.symlink(outside, path.join(f.nodes, 'junction'), 'junction');
  assert.ok((await f.service.list()).warnings.some(w => w.includes('junction')));
  assert.equal(await fs.readFile(path.join(outside, 'sentinel'), 'utf8'), 'KEEP');
});
test('confirmation, stopped guard, changed previews, storage identity', async () => {
  const f = await fixture({ confirm: async () => false }); await add(f); await assert.rejects(action(f, 'disable'), /cancelled/);
  f.service = createNodeManagementService({ ...f.deps, confirm: async () => true });
  const p = await f.service.preview({ action: 'disable', name: 'Demo' }); await fs.writeFile(path.join(f.nodes, 'Demo/new'), 'edit');
  await assert.rejects(f.service.apply(p.id), /changed/);
  await assert.rejects(createNodeManagementService({ ...f.deps, environmentId: 'other' }).list(), /different environment/);
  f.service = createNodeManagementService({ ...f.deps, assertStopped: async () => { throw Error('running'); } }); await assert.rejects(action(f, 'disable'), /running/);
});
function fakeExecutor(f, { dirty = false, pipFail = false } = {}) { return async command => {
  f.calls.push(command);
  if (command.tool === 'python') { if (pipFail) throw Error('pip injected failure'); return { stdout: '' }; }
  if (command.args.includes('status')) return { stdout: dirty ? ' M local.py' : '' };
  if (command.args.includes('init')) { await fs.mkdir(path.join(command.args.at(-1), '.git')); return { stdout: '' }; }
  if (command.args.includes('checkout')) { await fs.writeFile(path.join(command.cwd, '__init__.py'), 'new'); await fs.writeFile(path.join(command.cwd, 'requirements.txt'), 'fixture-only'); }
  return { stdout: '' };
}; }
test('install only injected commands with exact commit and HTTPS source', async () => {
  const f = await fixture(); f.service = createNodeManagementService({ ...f.deps, execute: fakeExecutor(f) });
  for (const source of ['file:///tmp/source', 'https://user:pass@example.test/repo', '--evil']) await assert.rejects(f.service.preview({ action: 'install', name: 'X', source, revision: 'a'.repeat(40) }));
  const r = await action(f, 'install', 'X', { source: 'https://example.test/repo', revision: 'a'.repeat(40) }); assert.equal(r.stage, 'done');
  assert.ok(f.calls.some(c => c.args.includes('fetch'))); assert.ok(!f.calls.some(c => c.tool === 'python'));
  await f.service.restore(r.id); await assert.rejects(fs.stat(path.join(f.nodes, 'X')));
});
test('failed dependency recovery retains pending, restart retries without deleting displaced code', async () => {
  const f = await fixture(); let fail = true, restored = 0;
  const deps = { ...f.deps, execute: fakeExecutor(f, { pipFail: true }), python: { snapshot: async () => 'old==1', restore: async text => { assert.equal(text, 'old==1'); restored++; if (fail) throw Error('restore failed'); } } };
  f.service = createNodeManagementService(deps);
  await assert.rejects(action(f, 'install', 'X', { source: 'https://example.test/repo', revision: 'b'.repeat(40), dependencies: true }), /Python failed/);
  assert.equal((await f.service.pending()).length, 1);
  fail = false; f.service = createNodeManagementService(deps); const r = (await f.service.pending())[0];
  const recovered = await f.service.restore(r.id); assert.equal(recovered.python, 'best-effort'); assert.equal((await f.service.pending()).length, 0); assert.equal(restored, 2);
});
test('dirty update refuses replacing local files and snapshots verify integrity', async () => {
  const f = await fixture(); const p = await add(f); await fs.mkdir(path.join(p, '.git')); await fs.writeFile(path.join(p, '.git/config'), '[remote "origin"]\n url = https://example.test/repo\n'); await fs.writeFile(path.join(p, '.git/HEAD'), 'c'.repeat(40));
  f.service = createNodeManagementService({ ...f.deps, execute: fakeExecutor(f, { dirty: true }) });
  await assert.rejects(action(f, 'update', 'Demo', { revision: 'd'.repeat(40) }), /Local modifications/);
  assert.equal(await fs.readFile(path.join(p, '__init__.py'), 'utf8'), 'original');
  const r = await action(f, 'uninstall'); await fs.writeFile(path.join(f.managed, 'operations', r.id, 'before/__init__.py'), 'corrupt');
  await assert.rejects(f.service.restore(r.id), /corrupt/);
  assert.equal((await f.service.jointMetadata()).restorable, false);
});
test('offline UI/API analysis, ambiguous mappings, unknown and missing distinction', async () => {
  const cache = { schema: 1, source: 'fixture catalog', updatedAt: '2020-01-01T00:00:00Z', entries: [{ repoUrl: 'https://example.test/a', title: 'A', nodeTypes: ['Mapped'] }, { repoUrl: 'https://example.test/b', title: 'B', nodeTypes: ['Mapped'] }] };
  const text = JSON.stringify({ nodes: [{ type: 'Mapped' }, { type: 'Unknown' }, { type: 'Reroute' }] });
  const result = analyzeWorkflow(text, { cache }); assert.equal(result.nodeTypes.length, 2); assert.deepEqual(result.missingNodes, []); assert.equal(result.unverifiedNodes.length, 2); assert.deepEqual(result.unknownNodes, ['Unknown']); assert.ok(result.groups.every(g => g.ambiguous)); assert.equal(result.cache.stale, true); assert.equal(result.runnable, 'unverified');
  const api = analyzeWorkflow(JSON.stringify({ '1': { class_type: 'Mapped', inputs: { ckpt_name: 'literal.safetensors' } } }), { registeredNodeTypes: ['Mapped'] }); assert.equal(api.missingNodes.length, 0); assert.equal(api.modelReferences[0].value, 'literal.safetensors');
  let saved; const service = createWorkflowService({ loadCache: async () => saved || null, saveCache: async c => { saved = c; } }); await service.importCache(cache); assert.equal((await service.analyze(text)).groups.length, 2);
  await assert.rejects(service.importCache({ ...cache, schema: 99 })); assert.throws(() => analyzeWorkflow('{"nodes":[{}]}'));
});
