import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const repo = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const parent = tmpdir();
const root = mkdtempSync(join(parent, 'comfyup-acceptance-'));
const token = randomUUID();
for (const name of ['userData', 'sessionData', 'cache', 'temp', 'logs', 'crashDumps', 'home', 'appData', 'localAppData', 'fixture/ComfyUI', 'dist-main', 'dist-renderer']) mkdirSync(join(root, name), { recursive: true });
writeFileSync(join(root, 'owner.json'), JSON.stringify({ token, parentPid: process.pid, createdAt: new Date().toISOString() }));
writeFileSync(join(root, 'logs/ready.log'), '');
writeFileSync(join(root, 'fixture/ComfyUI/main.py'), '# Inert acceptance fixture. No interpreter or executable is provided.\n');
for (const folder of ['fixture/ComfyUI/custom_nodes','fixture/ComfyUI/models','fixture/python_embeded','workspace-two/ComfyUI/custom_nodes','workspace-two/ComfyUI/models','workspace-two/python_embeded','userData/beta-integration']) mkdirSync(join(root,folder),{recursive:true});
writeFileSync(join(root,'fixture/python_embeded/python.exe'),'INERT FIXTURE NOT EXECUTABLE');
writeFileSync(join(root,'workspace-two/python_embeded/python.exe'),'INERT FIXTURE NOT EXECUTABLE');
writeFileSync(join(root,'workspace-two/ComfyUI/main.py'),'# inert fixture');
writeFileSync(join(root,'fixture/ComfyUI/custom_nodes/fixture_node.py'),'# inert node fixture');
writeFileSync(join(root,'fixture/ComfyUI/models/fixture.safetensors'),'inert model bytes');
mkdirSync(join(root,'legacy/bk_123'),{recursive:true});mkdirSync(join(root,'historical-root'));
writeFileSync(join(root,'legacy/manifest.json'),JSON.stringify([{id:'bk_123',type:'git-only',createdAt:'2026-01-01T00:00:00.000Z',sizeBytes:0,comfyuiTag:'fixture',comfyuiCommit:'a'.repeat(40),torchVersion:'fixture',pipSnapshotPath:''}]));
const catalogSource='https://raw.githubusercontent.com/Comfy-Org/ComfyUI-Manager/main/custom-node-list.json';
writeFileSync(join(root,'userData/beta-integration/extensions.json'),JSON.stringify({schemaVersion:1,originalSource:catalogSource,actualSource:catalogSource,fetchedAt:'2026-01-01T00:00:00.000Z',payload:JSON.stringify({custom_nodes:[{title:'Fixture Catalog Node',author:'Fixture',description:'Offline searchable fixture',reference:'https://github.com/fixture/node',files:['https://github.com/fixture/node'],install_type:'git-clone'}]})}));
const mapSource='https://raw.githubusercontent.com/Comfy-Org/ComfyUI-Manager/main/extension-node-map.json';
writeFileSync(join(root,'userData/beta-integration/node-map.json'),JSON.stringify({schemaVersion:1,originalSource:mapSource,actualSource:mapSource,updatedAt:'2026-01-01T00:00:00.000Z',payload:JSON.stringify({'https://github.com/fixture/node':[['FixtureKnown'],{title_aux:'Fixture Catalog Node'}]})}));
writeFileSync(join(root, 'fixture/snapshot.json'), JSON.stringify({
  detect: { valid: false, hasPython: false, pythonVersion: 'fixture (not executed)', hasGitRepo: false, hasUpdateScripts: false, torchVersion: 'fixture (not installed)', currentTag: 'isolated-fixture', currentCommit: 'not-a-repository', issues: ['隔离验收 fixture：不含 Python/Git，不执行真实环境操作'], comfyuiRunning: false },
  status: { currentTag: 'isolated-fixture', currentCommit: 'not-a-repository', torchVersion: 'not installed', pythonVersion: 'not executed', backupCount: 0 },
  system: { cpuModel: '隔离 fixture（未探测硬件）', cpuTempC: null, gpus: [], gpuModel: 'not probed', gpuTempC: null, memoryTotalGB: 0, memoryUsedGB: 0, memoryUsagePercent: 0, timestamp: new Date().toISOString() }
}));
writeFileSync(join(root, 'userData/settings.json'), JSON.stringify({ rootDir: join(root, 'fixture'), proxyHost: '', proxyPort: '', windowWidth: 1200, windowHeight: 850 }));
writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'comfyupdater-isolated', type: 'module', main: 'dist-main/main/index.js' }));
const env = { ...process.env, COMFYUP_ACCEPTANCE_ROOT: root, COMFYUP_ACCEPTANCE_PARENT: parent, COMFYUP_ACCEPTANCE_TOKEN: token,
  TMP: join(root, 'temp'), TEMP: join(root, 'temp'), TMPDIR: join(root, 'temp'), HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), APPDATA: join(root, 'appData'), LOCALAPPDATA: join(root, 'localAppData'), ELECTRON_CACHE: join(root, 'cache'), ELECTRON_BUILDER_CACHE: join(root, 'cache'), ELECTRON_LOG_FILE: join(root, 'logs/electron.log') };
for (const key of Object.keys(env)) if (/proxy/i.test(key) || /^(NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL)$/i.test(key)) delete env[key];
console.log(`ISOLATED_ROOT=${root}`);
async function run(file, args, cwd = repo) {
  return new Promise((ok, fail) => {
    const child = spawn(file, args, { cwd, env, stdio: 'inherit', windowsHide: false });
    child.once('error', fail);
    child.once('exit', code => code === 0 ? ok() : fail(new Error(`${file} exited ${code}`)));
  });
}
try {
  // Compile directly into this run. Never clean/reuse the repository's dist outputs.
  const tsc = require.resolve('typescript/bin/tsc');
  // Preload type imports can emit transitive CommonJS dependencies. Compile it
  // first, preserve the CJS entry, then let main restore ESM dependencies.
  await run(process.execPath, [tsc, '-p', resolve(repo, 'tsconfig.preload.json'), '--outDir', join(root, 'dist-main')]);
  copyFileSync(join(root, 'dist-main/main/preload.js'), join(root, 'dist-main/main/preload.cjs'));
  await run(process.execPath, [tsc, '-p', resolve(repo, 'tsconfig.node.json'), '--outDir', join(root, 'dist-main')]);
  await run(process.execPath, [resolve(repo, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', join(root, 'dist-renderer'), '--emptyOutDir']);
  await run(require('electron'), [root, '--isolated-acceptance', `--user-data-dir=${join(root, 'userData')}`, `--disk-cache-dir=${join(root, 'cache')}`, ...(process.argv.includes('--smoke') ? ['--acceptance-smoke'] : [])], root);
  if (process.argv.includes('--smoke') && !readFileSync(join(root, 'logs/ready.log'), 'utf8').includes('ISOLATED_SMOKE_OK')) throw new Error('Renderer IPC smoke did not pass');
  console.log(`ISOLATED_EXIT_OK retained=${root}`);
} catch (error) { console.error(error); process.exitCode = 1; }
// Intentionally retained for inspection. No global process enumeration, kill, or cleanup.
