import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'comfy-m0-'));
let count = 0;
async function check(name, fn) { await fn(); count++; console.log('PASS', name); }
try {
  const dist = path.join(temp, 'dist');
  execFileSync(process.execPath, [path.join(project, 'node_modules/typescript/bin/tsc'), '-p', path.join(project, 'tsconfig.node.json'), '--outDir', dist], { stdio: 'pipe' });
  fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
  const load = n => import(pathToFileURL(path.join(dist, 'main/core', n + '.js')));
  const state = await load('updateState'), backup = await load('backup'), { recoverOperation } = await load('recovery');
  const root = path.join(temp, '环境 A'), sibling = path.join(temp, '环境 B');
  fs.mkdirSync(root); fs.mkdirSync(sibling);
  const s = { rootDir: root, proxyHost: '', proxyPort: '' };
  const pending = { phase: 'deps', beforeTag: 'v1', beforeCommit: 'a'.repeat(40), backupId: 'bk_123', target: 'v2', startedAt: new Date().toISOString() };
  await check('sibling environments have isolated backups and pending', () => {
    assert.notEqual(backup.backupRoot(root), backup.backupRoot(sibling));
    state.writePendingUpdate(root, pending);
    assert.equal(state.readPendingUpdate(sibling), null);
    assert.equal(state.readPendingUpdate(root).backupId, pending.backupId);
  });
  await check('backup records are scoped and foreign manifest cannot restore', async () => {
    const id = backup.createGitOnlyBackup(s, 'v1', pending.beforeCommit, '');
    assert.equal(backup.listCurrentBackups(root).length, 1);
    assert.equal(backup.listCurrentBackups(sibling).length, 0);
    const foreignRoot = backup.backupRoot(sibling);
    fs.mkdirSync(foreignRoot, { recursive: true });
    fs.copyFileSync(backup.manifestPath(root), backup.manifestPath(sibling));
    fs.mkdirSync(path.join(foreignRoot, id));
    assert.equal(backup.listCurrentBackups(sibling).length, 0);
    await assert.rejects(backup.restoreBackup({ ...s, rootDir: sibling }, id, () => {}), /其他环境/);
  });
  const snap = path.join(backup.backupRoot(root), pending.backupId, 'pip_freeze.txt');
  fs.mkdirSync(path.dirname(snap)); fs.writeFileSync(snap, 'fixture==1');
  const ok = { code: 'ok', python: 'skipped', plugins: 'skipped', config: 'skipped', success: true, message: '', errors: [] };
  let installs = 0;
  const deps = { restore: async () => ({ ...ok, errors: [] }), install: async () => { installs++; }, popStash: async () => 0, write: state.writePendingUpdate, clear: state.clearPendingUpdate };
  await check('real recovery service does not mistake code-only for Python recovery', async () => {
    const result = await recoverOperation(s, pending, () => {}, deps);
    assert.equal(installs, 1); assert.equal(result.python, 'best-effort'); assert.equal(result.success, true); assert.equal(state.readPendingUpdate(root), null);
  });
  await check('dependency failure persists component results across reads', async () => {
    const result = await recoverOperation(s, pending, () => {}, { ...deps, install: async () => { throw Error('injected pip failure'); } });
    assert.equal(result.success, false); assert.equal(result.code, 'ok'); assert.equal(result.python, 'failed');
    assert.equal(state.readPendingUpdate(root).result.python, 'failed');
  });
  await check('retry clears only after required steps succeed', async () => {
    assert.equal((await recoverOperation(s, state.readPendingUpdate(root), () => {}, deps)).success, true);
    assert.equal(state.readPendingUpdate(root), null);
  });
  await check('full archive Python result skips pip', async () => {
    const before = installs;
    const result = await recoverOperation(s, pending, () => {}, { ...deps, restore: async () => ({ ...ok, python: 'ok', errors: [] }) });
    assert.equal(result.success, true); assert.equal(installs, before);
  });
  await check('missing task snapshot never falls back to global freeze', async () => {
    fs.unlinkSync(snap); fs.writeFileSync(path.join(backup.backupRoot(root), '_last_freeze.txt'), 'wrong');
    const result = await recoverOperation(s, pending, () => {}, deps);
    assert.equal(result.python, 'failed'); assert(state.readPendingUpdate(root));
  });
  await check('clear failure is not reported as recovered', async () => {
    const result = await recoverOperation(s, { ...pending, phase: 'switch' }, () => {}, { ...deps, clear: () => { throw Error('locked pending'); } });
    assert.equal(result.success, false); assert.equal(state.readPendingUpdate(root).status, 'failed');
  });
  await check('manual restore retries preserve unrelated updater stashes', async () => {
    const result = await recoverOperation(s, { ...pending, operation: 'restore', phase: 'switch', withDeps: false }, () => {}, { ...deps, popStash: async () => { throw Error('must not pop'); } });
    assert.equal(result.success, true);
    assert.equal(state.readPendingUpdate(root), null);
  });
  await check('interrupted directory transaction cannot be abandoned or deleted', () => {
    state.writePendingUpdate(root, pending);
    const stage = path.join(root, '.comfyup-restore-fixture');
    fs.mkdirSync(stage); fs.writeFileSync(path.join(stage, 'transaction-active'), 'preserve');
    assert.throws(() => state.abandonPendingUpdate(root), /不能解除阻断/);
    assert(state.readPendingUpdate(root));
    assert.equal(fs.readFileSync(path.join(stage, 'transaction-active'), 'utf8'), 'preserve');
    fs.rmSync(stage, {recursive:true});
  });
  await check('abandon archives exact pending bytes without deleting backups', () => {
    state.writePendingUpdate(root, pending);
    const bytes = fs.readFileSync(state.updateStatePath(root), 'utf8');
    const record = state.abandonPendingUpdate(root);
    assert.equal(fs.readFileSync(record, 'utf8'), bytes);
    assert.equal(state.readPendingUpdate(root), null);
    assert(fs.existsSync(backup.manifestPath(root)));
  });
  await check('corrupt pending is visible and cannot be overwritten', () => {
    fs.writeFileSync(state.updateStatePath(root), '{broken');
    assert.equal(state.readPendingUpdate(root).status, 'corrupt');
    assert.throws(() => state.writePendingUpdate(root, pending));
    assert.throws(() => state.abandonPendingUpdate(root));
    assert.equal(fs.readFileSync(state.updateStatePath(root), 'utf8'), '{broken');
  });
  await check('foreign state is not executed', () => {
    state.clearPendingUpdate(root); state.writePendingUpdate(root, pending);
    fs.mkdirSync(backup.backupRoot(sibling), { recursive: true });
    fs.copyFileSync(state.updateStatePath(root), state.updateStatePath(sibling));
    assert.equal(state.readPendingUpdate(sibling).status, 'corrupt');
  });
  await check('legacy shared records remain untouched and require confirmation', () => {
    state.clearPendingUpdate(root);
    const legacy = path.join(root, '..', '_comfyup_backups', '_update_state.json');
    fs.writeFileSync(legacy, JSON.stringify(pending));
    assert.equal(state.readPendingUpdate(root).status, 'corrupt');
    assert.equal(fs.readFileSync(legacy, 'utf8'), JSON.stringify(pending));
  });
  console.log(`M0 RECOVERY: ${count} passed`);
} finally {
  assert.equal(path.dirname(temp), path.resolve(os.tmpdir()));
  fs.rmSync(temp, { recursive: true, force: true });
}
