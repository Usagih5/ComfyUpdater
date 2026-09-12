import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertInside, createIsolatedApi } from '../src/main/core/isolation.ts';

test('allowlist and IPC fail closed, never mutate an outside sentinel', () => {
  const owner = mkdtempSync(join(tmpdir(), 'comfyup-boundary-test-'));
  try {
    const root = join(owner, 'run');
    mkdirSync(join(root, 'fixture'), { recursive: true });
    mkdirSync(join(root, 'userData'));
    const outside = join(owner, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'sentinel'), 'untouched');
    writeFileSync(join(root, 'fixture/snapshot.json'), JSON.stringify({ detect: {}, status: {}, system: {} }));
    const settings = { rootDir: join(root, 'fixture'), proxyHost: '', proxyPort: '' };
    writeFileSync(join(root, 'userData/settings.json'), JSON.stringify(settings));
    const api = createIsolatedApi(root);
    assert.deepEqual(api('searchComfyUIPaths'), [settings.rootDir]);
    for (const path of [outside, join(root, '..', 'outside'), root + '-sibling', 'relative', '\\\\server\\share', 'O:\\ComfyUI_cu126']) {
      assert.throws(() => api('setSettings', { ...settings, rootDir: path }), /ISOLATED/);
    }
    symlinkSync(outside, join(root, 'escape'), 'junction');
    assert.throws(() => assertInside(root, join(root, 'escape')), /ISOLATED/);
    assert.throws(() => api('setSettings', { ...settings, proxyHost: 'localhost' }), /ISOLATED/);
    for (const channel of ['update', 'restoreBackup', 'deleteBackup', 'createManualBackup', 'cleanOrphanBackups', 'launch', 'stopComfyUI', 'initGitRepo', 'cancelBackup', 'recoverPendingUpdate', 'abandonPendingUpdate', 'futureDangerousChannel']) {
      assert.throws(() => api(channel, outside), /operation denied/);
    }
    assert.throws(() => api('getVersions', true), /network/);
    assert.deepEqual(api('getVersions', false), []);
    assert.equal(api('setSettings', { ...settings, windowWidth: 1300 }), true);
    assert.equal(JSON.parse(readFileSync(join(root, 'userData/settings.json'))).windowWidth, 1300);
    assert.equal(readFileSync(join(outside, 'sentinel'), 'utf8'), 'untouched');
  } finally { rmSync(owner, { recursive: true, force: true }); }
});

test('startup dynamically excludes production graph, isolated module has no execution/network imports', () => {
  const index = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  assert.ok(index.indexOf('configureIsolation()') < index.indexOf('await import("./ipc/handlers.js")'));
  assert.match(index, /const production = isolation \? null : await import/);
  assert.doesNotMatch(index, /import \{.*\} from "\.\/ipc\/handlers/);
  const isolated = readFileSync(new URL('../src/main/isolated.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(isolated, /from ["'].*(?:child_process|finder|settings|system|env|git|pip|backup|launcher)/);
  assert.match(isolated, /cancel: !allowed/);
  assert.match(isolated, /action: "deny"/);
  assert.match(isolated, /ownership mismatch/);
});
