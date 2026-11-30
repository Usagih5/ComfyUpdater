import { app, ipcMain, BrowserWindow, session } from "electron";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { readFileSync, appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { DirectoryTransaction } from "./core/directoryTransaction.js";
import { fileURLToPath } from "node:url";
import { assertInside, createIsolatedApi } from "./core/isolation.js";

export function configureIsolation() {
  const root = process.env.COMFYUP_ACCEPTANCE_ROOT;
  if (!root || !process.argv.includes("--isolated-acceptance")) throw new Error("ISOLATED: launcher required");
  // Parent tmpdir is recorded before the launcher redirects TMP/TEMP.
  const parent = process.env.COMFYUP_ACCEPTANCE_PARENT;
  if (!parent || dirname(root) !== parent || !root.startsWith(join(parent, "comfyup-acceptance-"))) throw new Error("ISOLATED: invalid temporary root");
  assertInside(parent, root);
  const marker = JSON.parse(readFileSync(assertInside(root, join(root, "owner.json")), "utf8"));
  if (!process.env.COMFYUP_ACCEPTANCE_TOKEN || marker.token !== process.env.COMFYUP_ACCEPTANCE_TOKEN) throw new Error("ISOLATED: ownership mismatch");
  assertInside(root, fileURLToPath(import.meta.url));
  for (const name of ["userData", "sessionData", "cache", "temp", "crashDumps"] as const) app.setPath(name, assertInside(root, join(root, name)));
  app.setAppLogsPath(assertInside(root, join(root, "logs")));
  app.setPath('home', assertInside(root, join(root, 'home')));
  app.setPath('appData', assertInside(root, join(root, 'appData')));
  for (const name of ['home','appData','userData','sessionData','temp','crashDumps','logs'] as const) assertInside(root, app.getPath(name));
  if (tmpdir() !== join(root, "temp")) throw new Error("ISOLATED: temp not redirected");
  app.commandLine.appendSwitch("disk-cache-dir", join(root, "cache"));
  app.commandLine.appendSwitch("disable-background-networking");
  app.commandLine.appendSwitch("disable-component-update");
  app.commandLine.appendSwitch("disable-sync");
  app.commandLine.appendSwitch("host-resolver-rules", "MAP * ~NOTFOUND");
  app.disableHardwareAcceleration();
  const api = createIsolatedApi(root);
  // Smoke-only IPC fixture: no interpreter, pip, migration or user code is run.
  let repairFixture: any = null, repairTask: any = null, repairPreviewCount = 0, repairExecuteCount = 0;
  let finishRepair: ((value: any) => void) | null = null;
  let migrationFixture: any = null, migrationFixturePlan: any = null, migrationRecoverCount = 0;
  let cleanupPreviewCount = 0, cleanupExecuteCount = 0;
  let cleanupMockState: any = null, oldCleanupId = '';
  async function cleanupMockProgress(kind: 'preview' | 'execute', operationId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(operationId)) throw Error('Cleanup UUID missing');
    const send = (value: any) => { for (const window of BrowserWindow.getAllWindows()) window.webContents.send('progress:cleanup', value); };
    cleanupMockState = { operationId, kind, phase: kind === 'preview' ? 'scan' : 'confirm', status: 'running', filesScanned: 63144, directoriesScanned: 321, bytesObserved: 4509715660, elapsedMs: 100 };
    await new Promise(resolve => setTimeout(resolve, 80)); send(cleanupMockState);
    if (oldCleanupId) send({ ...cleanupMockState, operationId: oldCleanupId, filesScanned: 999999, elapsedMs: 90000 });
    send({ ...cleanupMockState, operationId: undefined, filesScanned: 888888 });
    oldCleanupId = operationId;
    await new Promise(resolve => setTimeout(resolve, 400));
    if (kind === 'execute') { cleanupMockState = { ...cleanupMockState, phase: 'trash', elapsedMs: 500 }; send(cleanupMockState); await new Promise(resolve => setTimeout(resolve, 300)); }
  }
  let finishMigration: (() => void) | null = null;
  async function smokeApi(channel: string, ...args: any[]) {
    if (process.argv.includes('--acceptance-smoke') && channel === 'beta' && args[0] === 'migrate' && migrationFixturePlan) {
      const method = args[1];
      if (method === 'state') return structuredClone(migrationFixture);
      if (method === 'cleanupState') return structuredClone(cleanupMockState);
      if (method === 'previewCleanup') { await cleanupMockProgress('preview', args[2]?.[0]); const allowed = ++cleanupPreviewCount > 1; return { token: 'cleanup-pure-fixture', targetRoot: migrationFixture.targetRoot, allowed, blocked: allowed ? [] : ['fixture cleanup ownership blocked'], files: 3, bytes: 4096, warnings: ['fixture recovery point and manual content included'] }; }
      if (method === 'executeCleanup') {
        if (args[2]?.[0] !== 'cleanup-pure-fixture' || cleanupPreviewCount < 2) throw Error('Unexpected cleanup fixture authorization');
        await cleanupMockProgress('execute', args[2]?.[1]);
        ++cleanupExecuteCount;
        if (cleanupExecuteCount === 1) return { cleaned: false, recordCleared: false, status: 'cancel', detail: 'fixture user cancelled' };
        if (cleanupExecuteCount === 2) throw Error('fixture trash failed; target preserved');
        if (cleanupExecuteCount === 3) return { cleaned: true, recordCleared: false, detail: 'fixture record clear failed' };
        migrationFixture = null; return { cleaned: true, recordCleared: true };
      }
      if (method === 'updatePlan') {
        const [token, options] = args[2];
        if (token !== migrationFixture.token) throw Error('scope fixture token changed');
        migrationFixture = { ...migrationFixture, conflicts: undefined, conflictsStatus: 'pending', items: [...migrationFixture.items.filter((i: any) => i.kind !== 'extraDir'), ...options.extraDirs.map((label: string) => ({ kind: 'extraDir', label, source: join(migrationFixture.sourceRoot,label), strategy: 'copy', bytes: 1, entries: 1 }))] };
        return structuredClone(migrationFixture);
      }
      if (method === 'plan') { migrationFixture = structuredClone(migrationFixturePlan); return structuredClone(migrationFixturePlan); }
      if (method === 'recoverPreview') { const allowed = ++migrationRecoverCount > 1; return { token: 'migration-recover-fixture', targetRoot: migrationFixture.targetRoot, allowed, blocked: allowed ? [] : ['fixture ownership check blocked'], verifiedFiles: allowed ? 2 : 0 }; }
      if (method === 'recoverExecute') { if (args[2]?.[0] !== 'migration-recover-fixture') throw Error('Unexpected recovery fixture token'); migrationFixture = { ...migrationFixturePlan, stage: 'copied', ownership: undefined }; return structuredClone(migrationFixture); }
      if (method === 'execute') {
        // Deliberately emit no progress event: the renderer must immediately show preparation.
        await new Promise<void>(resolve => { finishMigration = resolve; });
        migrationFixture = { ...migrationFixturePlan, ownership: { id: 'fixture-owned' }, phase: 'copy', error: 'fixture migration failure; target preserved' };
        throw Error('fixture migration failure; target preserved');
      }
    }
    if (process.argv.includes('--acceptance-smoke') && channel === 'beta' && args[0] === 'migrate' && repairFixture) {
      const method = args[1], input = args[2] ?? [];
      if (method === 'state') return structuredClone(repairFixture);
      if (method === 'repairPreview') return { token: 'repair-fixture-token', workspaceId: repairFixture.workspaceId, targetRoot: repairFixture.targetRoot, requirements: [{ node: 'fixture-wheel', text: 'fixture-wheel==1.0' }], blocked: ++repairPreviewCount === 1 ? ['fixture-script: install.py is forbidden'] : [], notice: 'Controlled fixture; no pip or Python execution' };
      if (method === 'repairState') return structuredClone(repairTask);
      if (method === 'repairExecute') {
        if (input[0] !== 'repair-fixture-token') throw Error('Unexpected repair fixture token');
        repairTask = { id: 'repair-fixture-task', workspaceId: repairFixture.workspaceId, targetRoot: repairFixture.targetRoot, status: 'running', phase: 'fixture-wheel', results: [], recoveryPath: join(root!, 'temp', 'fixture-recovery'), reportPath: join(root!, 'temp', 'fixture-repair-report'), cleanup: { ok: true, detail: 'fixture temporary files removed' } };
        if (++repairExecuteCount === 1) { repairTask.status = 'failed'; repairTask.phase = 'partial'; repairTask.results = [{ step: 'importfail', status: 'failed', detail: 'fixture import failure' }, { step: 'stopfail', status: 'failed', detail: 'fixture stop failure' }]; return structuredClone(repairTask); }
        return new Promise(resolve => { finishRepair = resolve; });
      }
      if (method === 'repairCancel') { if (input[0] !== repairTask?.id) throw Error('Unexpected cancel id'); repairTask.status = 'cancelled'; repairTask.phase = 'cleanup'; repairTask.results.push({ step: 'cancel', status: 'cancelled', detail: 'fixture cancellation acknowledged' }); finishRepair?.(structuredClone(repairTask)); finishRepair = null; return structuredClone(repairTask); }
    }
    return api(channel, ...args);
  }
  const log = (text: string) => { console.log(text); appendFileSync(assertInside(root, join(root, "logs", "ready.log")), text + "\n"); };
  return {
    settings: api("getSettings"),
    register() {
      session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        let allowed = false;
        try { if (details.url.startsWith("file:")) { assertInside(join(root, "dist-renderer"), fileURLToPath(details.url)); allowed = true; } } catch { /* deny */ }
        callback({ cancel: !allowed });
      });
      session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      session.defaultSession.setPermissionCheckHandler(() => false);
      session.defaultSession.on("will-download", event => event.preventDefault());
      const channels = ['beta', "getAcceptanceMode", "getSettings", "setSettings", "detect", "getStatus", "getSystemInfo", "getVersions", "listBackups", "listOrphanBackups", "getPendingUpdate", "getLaunchState", "checkProtection", "searchComfyUIPaths", "update", "restoreBackup", "deleteBackup", "createManualBackup", "cleanOrphanBackups", "launch", "abandonPendingUpdate", "stopComfyUI", "initGitRepo", "cancelBackup", "recoverPendingUpdate"];
      channels.push('getLaunchProfiles','changeLaunchProfile','launchProfile','runtimeState','runtimeStop','healthReport');
      for (const channel of channels) ipcMain.handle(channel, (_event, ...args) => smokeApi(channel, ...args));
      ipcMain.handle("windowControl", (event, action) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (!win) return false;
        if (action === "close") win.close();
        else if (action === "minimize") win.minimize();
        else if (action === "maximize") { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
        return !win.isDestroyed() && win.isMaximized();
      });
      ipcMain.handle("applyWindowSize", (event, w, h) => {
        if (!Number.isFinite(w) || !Number.isFinite(h)) throw new Error("Invalid size");
        BrowserWindow.fromWebContents(event.sender)?.setSize(Math.min(16384, Math.max(960, Math.floor(w))), Math.min(16384, Math.max(640, Math.floor(h))));
        return true;
      });
      log(`ISOLATED_READY pid=${process.pid} root=${root} userData=${app.getPath("userData")} temp=${app.getPath("temp")}`);
    },
    window(win: BrowserWindow) {
      win.webContents.on('console-message', (_e, level, message) => { if (level >= 2) log('RENDERER_CONSOLE '+message); });
      win.setTitle("ComfyUpdater — 隔离验收 / TEST MODE");
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", event => event.preventDefault());
      win.webContents.on("will-attach-webview", event => event.preventDefault());
      win.webContents.once("did-finish-load", () => {
        log(`ISOLATED_RENDERER_LOADED pid=${process.pid}`);
        if (process.argv.includes("--acceptance-smoke")) setTimeout(async () => {
          try {
            const area = join(root, "temp", "transaction-smoke");
            mkdirSync(area);
            const source = join(area, "original"), target = join(area, "moved"), journal = join(area, "journal.json");
            writeFileSync(source, "protected-fixture");
            DirectoryTransaction.create(root, journal).move(source, target);
            DirectoryTransaction.open(root, journal).rollback();
            DirectoryTransaction.open(root, journal).rollback();
            if (readFileSync(source, "utf8") !== "protected-fixture") throw new Error("transaction smoke mismatch");
            log("ISOLATED_TRANSACTION_OK shared-core rollback/retry");
            const { createUpdateInventoryRecorder } = await import('./core/updateInventory.js');
            const inventoryRecord = await createUpdateInventoryRecorder(() => api('beta','nodes','jointMetadata',[]))(api('getSettings').rootDir);
            const inventoryResult = await inventoryRecord.finish('isolated-observer-only');
            if(inventoryResult.changes!==0)throw Error('unchanged node inventory diff mismatch');
            log('ISOLATED_UPDATE_INVENTORY_OK before/after/diff shared recorder; no real update');
            // Seed only the isolated userData with a real persisted legacy plan.
            for (const folder of ['input', 'output', 'user']) mkdirSync(join(api('getSettings').rootDir, 'ComfyUI', folder), { recursive: true });
            const legacyPackage = join(root, 'temp', 'legacy-package');
            mkdirSync(join(legacyPackage, 'ComfyUI'), { recursive: true });
            mkdirSync(join(legacyPackage, 'python_embeded'), { recursive: true });
            writeFileSync(join(legacyPackage, 'ComfyUI', 'main.py'), '# inert fixture');
            writeFileSync(join(legacyPackage, 'python_embeded', 'python.exe'), 'inert');
            const legacy = await api('beta', 'migrate', 'plan', [legacyPackage, join(root, 'temp', 'legacy-target'), { models: 'skip' }]);
            legacy.preflight.nodes.push({ name: 'legacy-node', hasRequirements: false, hasInstallScript: false, usesRembg: false, gitDeps: [] });
            delete legacy.preflight.dbMigrations.losses;
            writeFileSync(join(root, 'userData', 'beta-integration', 'migration.json'), JSON.stringify(legacy));
            const result = await win.webContents.executeJavaScript(`(async () => {
              const wait = async (predicate) => { for(let i=0;i<80;i++){if(predicate())return;await new Promise(r=>setTimeout(r,50));}throw Error('M1 page wait timeout: '+document.body.innerText.slice(-5000)); };
              const element = name => document.querySelector('[data-testid="'+name+'"]');
              
              document.querySelector('[data-tab-id="management"]').click();
              await wait(()=>element('manage-environments')?.getAttribute('aria-selected')==='true');
              await wait(()=>document.querySelector('[aria-label="迁移安装包路径"]'));
              element('manage-runtime').click();
              await wait(()=>element('profile-name')?.value);
              element('profile-copy').click();
              const input = (name,value) => { const e=element(name);e.value=value;e.dispatchEvent(new Event('input',{bubbles:true})); };
              input('profile-name','Electron saved profile'); input('profile-port','8299');
              element('profile-save').click();
              await wait(()=>element('profile-select').textContent.includes('Electron saved profile'));
              element('profile-select').click();await wait(()=>document.querySelector('[role=listbox]'));
              if(!Array.from(document.querySelectorAll('[role=option]')).some(o=>o.textContent.includes('Electron saved profile')))throw Error('saved dropdown option missing');
              const saved = await window.api.getLaunchProfiles();
              if(saved.profiles.find(p=>p.name==='Electron saved profile')?.port!==8299)throw Error('M1 persistence failed');
              document.querySelector('[role=option][data-value=cpu]').click();
              await wait(()=>element('profile-select').getAttribute('aria-expanded')==='false');
              await wait(()=>element('profile-name').value==='默认 CPU');
              input('profile-args','--port 9000');element('profile-save').click();
              await wait(()=>element('runtime-message').textContent.includes('不支持'));
              element('health-run').click();await wait(()=>element('health-report')?.textContent.includes('fixture'));
              const clickText = (text, scope=document) => { const button=Array.from(scope.querySelectorAll('button')).find(e=>e.textContent.trim()===text&&!e.disabled);if(!button)throw Error('Missing button '+text);button.click(); };
              const enter = (selector,value) => { const e=document.querySelector(selector);if(!e)throw Error('Missing input '+selector);e.value=value;e.dispatchEvent(new Event('input',{bubbles:true})); };
              const indicator=element('management-tab-indicator');const oldLeft=indicator.style.left;
              
              element('manage-nodes').click();await wait(()=>indicator.style.left!==oldLeft&&indicator.querySelector('.is-stretching'));
              if(!getComputedStyle(indicator).transitionTimingFunction.includes('1.56'))throw Error('tab easing mismatch');
              await wait(()=>document.body.innerText.includes('fixture_node.py')&&!document.querySelector('tbody button')?.disabled);
              clickText('禁用');await wait(()=>document.querySelector('.preview button')&&!document.querySelector('.preview button').disabled);clickText('继续至主进程确认');
              await wait(()=>document.querySelector('tbody')?.innerText.includes('禁用（环境外）')&&!document.querySelector('tbody button')?.disabled);
              clickText('启用');await wait(()=>document.querySelector('.preview button')&&!document.querySelector('.preview button').disabled);clickText('继续至主进程确认');
              await wait(()=>document.querySelector('tbody')?.innerText.includes('启用')&&!document.querySelector('.preview')&&!document.querySelector('tbody button')?.disabled);
              clickText('快照卸载');await wait(()=>document.querySelector('.preview button')&&!document.querySelector('.preview button').disabled);clickText('继续至主进程确认');
              await wait(()=>!document.querySelector('tbody')?.innerText.includes('fixture_node.py')&&document.querySelector('.record button')&&!document.querySelector('.record button').disabled);
              clickText('预览确认恢复');await wait(()=>document.querySelector('tbody')?.innerText.includes('fixture_node.py'));
              await wait(()=>!document.querySelector('tbody button')?.disabled);enter('[aria-label="节点备注"]','Electron node note');await new Promise(r=>setTimeout(r,50));clickText('保存下方节点备注');await new Promise(r=>setTimeout(r,100));if(!Object.values(await window.api.nodes.notes()).includes('Electron node note'))throw Error('node note not persisted');clickText('确认打开节点目录');await new Promise(r=>setTimeout(r,100));clickText('联合升级只读预检');await wait(()=>element('joint-preflight')?.textContent.includes('inventory-only'));
              
              element('manage-workflow').click();await wait(()=>document.querySelector('[aria-label="工作流 JSON"]'));
              enter('[aria-label="工作流 JSON"]',JSON.stringify({nodes:[{type:'FixtureUnknown'},{type:'FixtureKnown'}]}));await wait(()=>!document.querySelector('.workflow-page button')?.disabled);clickText('离线分析');
              await wait(()=>document.body.innerText.includes('未知来源')&&document.body.innerText.includes('FixtureUnknown')&&document.body.innerText.includes('Fixture Catalog Node'));
              const batchButton=Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='主进程确认逐项安装所选候选');if(!batchButton?.disabled)throw Error('batch button must be disabled without selected candidates');
              const selection=document.querySelector('[aria-label="选择候选安装"]');selection.click();await wait(()=>selection.checked&&selection.parentElement.querySelector('.check-visual svg'));enter('[aria-label="候选完整 commit"]','a'.repeat(40));await new Promise(r=>setTimeout(r,50));clickText('主进程确认逐项安装所选候选');await wait(()=>element('workflow-batch-result')?.textContent.includes('failed'));if(!(await window.api.workflows.batchState()).results[0].error.includes('fake executor'))throw Error('batch must use fake executor');
              const mode = await window.api.getAcceptanceMode();
              const settings = await window.api.getSettings();
              
              element('manage-models').click();await wait(()=>document.querySelector('[aria-label="模型目录"]'));
              enter('[aria-label="模型目录"]',settings.rootDir+'/ComfyUI/models');await wait(()=>Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='只读扫描'&&!b.disabled));clickText('只读扫描');
              await wait(()=>document.body.innerText.includes('fixture.safetensors')&&!document.querySelector('.management-content fieldset')?.disabled);
              clickText('fixture.safetensors');await wait(()=>document.querySelector('[aria-label="本地备注"]')&&!document.querySelector('.management-content fieldset')?.disabled);
              enter('[aria-label="本地备注"]','Electron fixture note');await new Promise(r=>setTimeout(r,50));clickText('保存独立备注');await new Promise(r=>setTimeout(r,50));
              await wait(()=>!document.querySelector('.management-content fieldset')?.disabled);
              if(!Object.values(await window.api.models.notes()).includes('Electron fixture note'))throw Error('model note not persisted');
              clickText('验证并预览配置');await wait(()=>document.querySelector('.management-content pre')?.textContent!==undefined&&!document.querySelector('.management-content fieldset')?.disabled);
              enter('[aria-label="独立 YAML 路径"]',mode.root+'/temp/fixture-shared.yaml');await new Promise(r=>setTimeout(r,50));clickText('确认导出（拒绝覆盖）');
              await wait(()=>document.body.innerText.includes('启动参数数组')&&!document.querySelector('.management-content fieldset')?.disabled);
              clickText('确认用于当前环境启动');await wait(()=>document.body.innerText.includes('已保存受管启动参数'));
              clickText('主进程确认打开模型目录');await new Promise(r=>setTimeout(r,100));
              clickText('预览移入回收站');await new Promise(r=>setTimeout(r,100));await wait(()=>document.body.innerText.includes('再次确认移入回收站')&&!document.querySelector('.management-content fieldset')?.disabled);clickText('确认移入回收站');await wait(()=>document.body.innerText.includes('模型 0 字节')||!document.body.innerText.includes('fixture.safetensors'));
              
              element('manage-resources').click();await wait(()=>document.body.innerText.includes('Fixture Catalog Node'));
              enter('[aria-label="搜索资源"]','no-match-fixture');await new Promise(r=>setTimeout(r,50));clickText('离线搜索');await wait(()=>document.body.innerText.includes('暂无匹配的离线条目'));
              enter('[aria-label="搜索资源"]','Fixture');await new Promise(r=>setTimeout(r,50));clickText('离线搜索');await wait(()=>document.body.innerText.includes('Fixture Catalog Node'));
              clickText('确认来源并刷新');await new Promise(r=>setTimeout(r,100));await wait(()=>!Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='确认来源并刷新')?.disabled);
              if(!element('catalog-status').textContent.includes('缓存过期')||!element('component-unavailable').textContent.includes('无可用兼容项'))throw Error('offline catalog status mismatch');
              document.querySelector('[aria-label="启用元数据镜像"]').click();enter('[aria-label="镜像 HTTPS 前缀"]','https://mirror.example.com/proxy');await new Promise(r=>setTimeout(r,50));clickText('预览来源并确认保存');await wait(()=>element('catalog-status')?.textContent.includes('不可用'));if(!(await window.api.resources.getMirror()).config.enabled)throw Error('mirror not persisted');
              document.querySelector('[aria-label="启用元数据镜像"]').click();await new Promise(r=>setTimeout(r,50));clickText('预览来源并确认保存');await wait(()=>document.body.innerText.includes('Fixture Catalog Node'));
              
              element('manage-snapshots').click();await wait(()=>document.body.innerText.includes('联合快照 / 历史副本导入')&&!document.querySelector('.management-content fieldset')?.disabled);clickText('主进程确认创建联合快照');await wait(()=>document.body.innerText.includes('校验所有组件')&&!document.querySelector('.management-content fieldset')?.disabled);clickText('校验所有组件');await new Promise(r=>setTimeout(r,200));await wait(()=>!document.querySelector('.management-content fieldset')?.disabled);clickText('确认跨组件恢复');await wait(()=>element('snapshot-result')?.textContent.includes('committed')&&!document.querySelector('.management-content fieldset')?.disabled);
              enter('[aria-label="导入历史环境根"]',mode.root+'/historical-root');enter('[aria-label="导入备份目录"]',mode.root+'/legacy/bk_123');enter('[aria-label="导入manifest路径"]',mode.root+'/legacy/manifest.json');enter('[aria-label="导入备份ID"]','bk_123');await new Promise(r=>setTimeout(r,50));clickText('确认来源并导入保真副本');await wait(()=>element('snapshot-result')?.textContent.includes('git-reference-only')&&!document.querySelector('.management-content fieldset')?.disabled);if(!element('snapshot-result').textContent.includes('"restorable": false'))throw Error('import must remain non-restorable');
              
              element('manage-environments').click();await wait(()=>document.querySelector('[aria-label="便携环境绝对路径"]'));
              await wait(()=>document.body.innerText.includes('重新核对计划'));clickText('重新核对计划');
              await wait(()=>document.body.innerText.includes('请重新生成迁移计划'));
              if(document.querySelector('.plan-panel')||!document.querySelector('[aria-label="迁移安装包路径"]').value.includes('legacy-package')||!document.querySelector('[aria-label="迁移目标路径"]').value.includes('legacy-target'))throw Error('legacy migration recovery lost inputs or entered unsafe preview');
              let rejected=false;try{const old=await window.api.migrate.state();await window.api.migrate.execute(old.token,'must-not-run','experimental');}catch(e){rejected=String(e).includes('重新生成');}if(!rejected)throw Error('legacy execute was not rejected');
              clickText('重新生成迁移计划');await wait(()=>document.querySelector('.plan-panel'));
              if(!document.body.innerText.includes('可以执行迁移'))throw Error('regenerated preview missing');
              if(Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='校验安装包'))throw Error('duplicate standalone package validation action');
              await wait(()=>!document.querySelector('.migrate-progress'));
              enter('[aria-label="迁移目标路径"]',mode.root+'/changed-target');await new Promise(r=>setTimeout(r,50));
              if(!Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='一键迁移到新环境')?.disabled)throw Error('dirty plan executable');
              clickText('校验安装包并生成计划');await wait(()=>document.body.innerText.includes('可以执行迁移')&&!document.querySelector('.migrate-progress'));
              enter('[aria-label="迁移安装包路径"]',mode.root+'/missing-package');await new Promise(r=>setTimeout(r,50));clickText('校验安装包并生成计划');
              await wait(()=>document.body.innerText.includes('旧预览 · 生成失败，不可执行'));
              if(!Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='一键迁移到新环境')?.disabled||document.querySelector('.migrate-progress'))throw Error('failed generation retained executable plan or progress');
              await wait(()=>Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='删除计划'&&!b.disabled));clickText('删除计划');await wait(()=>!document.querySelector('.plan-panel'));
              enter('[aria-label="便携环境绝对路径"]',mode.root+'/workspace-two');enter('[aria-label="环境名称"]','Electron workspace fixture');
              await new Promise(r=>setTimeout(r,50));document.querySelector('.management-content form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
              await wait(()=>document.querySelector('[aria-label="切换到 Electron workspace fixture"]')&&!document.querySelector('.management-content fieldset')?.disabled);
              document.querySelector('[aria-label="切换到 Electron workspace fixture"]').click();
              await wait(()=>Array.from(document.querySelectorAll('.management-content aside button')).some(b=>b.textContent.trim()==='确认切换'&&!b.disabled));
              Array.from(document.querySelectorAll('.management-content aside button')).find(b=>b.textContent.trim()==='确认切换').click();
              await wait(()=>document.querySelector('[aria-label="切换到 Electron workspace fixture"]')?.disabled&&!document.querySelector('.management-content fieldset')?.disabled);
              const switched=await window.api.getSettings();if(!switched.rootDir.replaceAll('\\\\','/').endsWith('/workspace-two'))throw Error('workspace settings not synchronized');
              
              const guidance={runtime:'保存不同启动方式',nodes:'不卸载 Python 依赖',workflow:'不保证工作流可运行',environments:'不会自动安装 ComfyUI',models:'不搬动模型文件',resources:'不是全能安装市场',snapshots:'不能还原环境'};
              for(const [id,text] of Object.entries(guidance)){element('manage-'+id).click();await wait(()=>document.querySelector('.management-content')?.textContent.includes(text));if(document.querySelector('.management-content select'))throw Error('native select remains');}
              
              element('manage-runtime').click();await wait(()=>element('profile-select'));
              const dropdown=element('profile-select');dropdown.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));await wait(()=>document.querySelector('[role=listbox]'));
              document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await wait(()=>dropdown.getAttribute('aria-expanded')==='false');
              dropdown.click();await wait(()=>document.querySelector('[role=listbox]'));document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await wait(()=>dropdown.getAttribute('aria-expanded')==='false');
              dropdown.click();await wait(()=>document.querySelector('[role=listbox]'));document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));await wait(()=>dropdown.getAttribute('aria-expanded')==='false');
              // Two-option regression: exercise both viewport edges without touching user data.
              await new Promise(r=>setTimeout(r,250));
              const modeTrigger=Array.from(document.querySelectorAll('.version-select-trigger')).find(b=>b.closest('.management-select')?.querySelector('label')?.textContent==='运行方式');
              const originalStyle=modeTrigger.getAttribute('style');
              for(const side of ['below','above']) {
                modeTrigger.style.cssText='position:fixed;left:80px;width:280px;z-index:1001;top:'+(side==='below'?100:innerHeight-64)+'px';
                modeTrigger.click();await wait(()=>modeTrigger.getAttribute('aria-expanded')==='true');
                await wait(()=>{const el=document.getElementById(modeTrigger.getAttribute('aria-controls'));return el&&!el.classList.contains('dropdown-enter-active')&&!el.classList.contains('dropdown-enter-from');});
                const list=document.getElementById(modeTrigger.getAttribute('aria-controls'));
                if(list.querySelectorAll('[role=option]').length!==2)throw Error('position regression requires two options');
                const t=modeTrigger.getBoundingClientRect(),p=list.getBoundingClientRect();
                const gap=side==='below'?p.top-t.bottom:t.top-p.bottom;
                if(gap<0||gap>12||p.left<0||p.top<0||p.right>innerWidth||p.bottom>innerHeight)throw Error('dropdown bounds '+JSON.stringify({side,gap,trigger:t.toJSON(),popup:p.toJSON()}));
                document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));await wait(()=>modeTrigger.getAttribute('aria-expanded')==='false');await new Promise(r=>setTimeout(r,250));
              }
              if(originalStyle===null)modeTrigger.removeAttribute('style');else modeTrigger.setAttribute('style',originalStyle);
              
              const paths = await window.api.searchComfyUIPaths();
              let denied = 0;
              for (const operation of [() => window.api.setSettings({...settings, rootDir: 'O:\\\\ComfyUI_cu126'}), () => window.api.stopComfyUI(), () => window.api.launch('gpu'), () => window.api.getVersions(true), () => window.api.initGitRepo()]) {
                try { await operation(); } catch { denied++; }
              }
              const blocked = ['update','restoreBackup','deleteBackup','createManualBackup','cleanOrphanBackups','recoverPendingUpdate','abandonPendingUpdate','launchProfile','runtimeStop'];
              for(const name of blocked){try{await window.api[name]('fixture-only');}catch{denied++;}}
              return { mode: mode.enabled, paths: paths.length, denied, uiControls:true, guidance:true, m1Page:true, nodesPage:true, workflowPage:true, modelsPage:true, catalogPage:true, workspacePage:true, snapshotsPage:true, importPage:true, banner: document.body.innerText.includes('隔离验收 / TEST MODE') };
            })()`);
            if (!result.mode || result.paths !== 1 || result.denied !== 14 || !result.banner) throw new Error(JSON.stringify(result));
            repairFixture = { ...legacy, stage: 'copied', workspaceId: 'repair-fixture-workspace', targetRoot: join(root, 'temp', 'repair-copied-fixture'), installScripts: [], referencedCategories: [] };
            mkdirSync(join(repairFixture.targetRoot, 'ComfyUI'), { recursive: true });
            await win.webContents.executeJavaScript(`(async () => {
              const wait=async p=>{for(let i=0;i<100;i++){if(p())return;await new Promise(r=>setTimeout(r,50));}throw Error('repair UI timeout: '+document.body.innerText.slice(-6000));};
              const click=t=>{const b=Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===t&&!b.disabled);if(!b)throw Error('repair button missing '+t);b.click();};
              document.querySelector('[data-testid="manage-environments"]').click();
              await wait(()=>document.querySelector('[aria-label="在新环境中修复并验证"]'));
              const section=()=>document.querySelector('[aria-label="在新环境中修复并验证"]');
              click('预览修复与验证');await wait(()=>section().textContent.includes('install.py is forbidden'));
              const confirm=()=>Array.from(section().querySelectorAll('button')).find(b=>b.textContent.trim()==='确认在新环境中修复并验证');
              if(!confirm().disabled)throw Error('blocked preview executable');
              click('预览修复与验证');await wait(()=>section().textContent.includes('fixture-wheel==1.0')&&!section().textContent.includes('install.py is forbidden'));
              const authorize=()=>Array.from(section().querySelectorAll('input[type=checkbox]')).find(e=>e.closest('label').textContent.includes('我已核对'));
              authorize().click();await wait(()=>!confirm().disabled);confirm().click();
              await wait(()=>section().textContent.includes('fixture import failure')&&section().textContent.includes('fixture stop failure'));
              if(!section().textContent.includes('目标恢复点')||!section().textContent.includes('fixture-repair-report')||!section().textContent.includes('清理：完成'))throw Error('repair artifacts/cleanup missing');
              click('预览修复与验证');await wait(()=>authorize());authorize().click();await wait(()=>!confirm().disabled);confirm().click();
              await wait(()=>Array.from(section().querySelectorAll('button')).some(b=>b.textContent.trim()==='请求取消修复'&&!b.disabled));click('请求取消修复');
              await wait(()=>section().textContent.includes('fixture cancellation acknowledged')&&!section().textContent.includes('修复任务进行中'));
              if(!section().textContent.includes('cancelled'))throw Error('cancel result missing');
            })()`);
            log('ISOLATED_REPAIR_UI_OK preview/blocked/partial/importfail/stopfail/cleanup/cancel; mock IPC only, no pip');
            migrationFixturePlan = { ...legacy, stage: 'planned', token: 'migration-ui-fixture', packageKind: 'archive', preparedArchive: true, phase: 'prepared', error: undefined, ownership: { id: 'fixture-owned', targetRoot: legacy.targetRoot, sourceRoot: legacy.sourceRoot, token: 'migration-ui-fixture', dev: 1, ino: 1 }, journal: { packageReady: true, groups: [], files: { 'ComfyUI/main.py': { sha256: 'a'.repeat(64), source: '' } } }, preflight: { ...legacy.preflight, nodes: legacy.preflight.nodes.map((n: any) => ({ ...n, pinConflicts: n.pinConflicts ?? [] })), dbMigrations: { ...legacy.preflight.dbMigrations, losses: [] } }, conflicts: [{ path: 'input/same.txt', sourceSha256: 'a'.repeat(64), packageSha256: 'a'.repeat(64), action: 'skip-identical' }, { path: 'user/different.txt', sourceSha256: 'b'.repeat(64), packageSha256: 'c'.repeat(64), action: 'source-preserve-package' }] };
            migrationFixturePlan.extraCandidates = ['advanced','dataset_pic','datasets','workFlowPic'];
            migrationFixture = null;
            await win.webContents.executeJavaScript(`(async () => {
              const wait=async p=>{for(let i=0;i<100;i++){if(p())return;await new Promise(r=>setTimeout(r,25));}throw Error('migration fixture timeout: '+document.body.innerText.slice(-4000));};
              const click=t=>{const b=Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===t&&!b.disabled);if(!b)throw Error('migration button missing '+t);b.click();};
              document.querySelector('[data-testid="manage-runtime"]').click();await new Promise(r=>setTimeout(r,50));document.querySelector('[data-testid="manage-environments"]').click();
              await wait(()=>document.querySelector('[aria-label="迁移安装包路径"]'));
              for(const label of ['迁移安装包路径','迁移目标路径']){const e=document.querySelector('[aria-label="'+label+'"]');e.value='fixture-only';e.dispatchEvent(new Event('input',{bubbles:true}));}
              await new Promise(r=>setTimeout(r,50));click('校验安装包并生成计划');await wait(()=>document.querySelector('.plan-panel'));
              if(!document.querySelector('[aria-label="同名文件默认自动处理摘要"]').textContent.includes('相同自动跳过 1 项'))throw Error('automatic conflict summary missing');
              await wait(()=>!Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='一键迁移到新环境')?.disabled);
              if(document.querySelector('[aria-label="未完成迁移现场"]'))throw Error('fresh prepared archive incorrectly locked');
              const beforeScope=await window.api.migrate.state();
              for(const name of ['advanced','dataset_pic','datasets','workFlowPic']) document.querySelector('[aria-label="迁移目录 '+name+'"]').click();
              await wait(()=>Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='更新迁移范围'));click('更新迁移范围');
              await wait(()=>!document.querySelector('.plan-badge.is-dirty'));
              const afterScope=await window.api.migrate.state();
              if(afterScope.token!==beforeScope.token||JSON.stringify(afterScope.ownership)!==JSON.stringify(beforeScope.ownership)||JSON.stringify(afterScope.journal)!==JSON.stringify(beforeScope.journal)||afterScope.items.filter(i=>i.kind==='extraDir').length!==4||afterScope.conflictsStatus!=='pending')throw Error('prepared scope update lost evidence');
              document.querySelector('[data-testid="manage-runtime"]').click();await new Promise(r=>setTimeout(r,50));document.querySelector('[data-testid="manage-environments"]').click();
              await wait(()=>Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='重新核对计划'));click('重新核对计划');
              await wait(()=>document.querySelector('.plan-panel'));
              click('一键迁移到新环境');await wait(()=>document.querySelector('.migrate-progress')?.textContent.includes('正在准备迁移'));
              if(document.querySelector('.plan-badge.is-ok'))throw Error('executing badge green');
            })()`);
            finishMigration?.();
            await win.webContents.executeJavaScript(`(async () => {
              const wait=async p=>{for(let i=0;i<100;i++){if(p())return;await new Promise(r=>setTimeout(r,25));}throw Error('recovery fixture timeout');};
              const button=t=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===t);
              await wait(()=>document.querySelector('[aria-label="未完成迁移现场"]'));
              const alert=document.querySelector('[aria-label="未完成迁移现场"]');
              if(alert.getAttribute('role')!=='alert'||!alert.querySelector('svg[aria-hidden="true"]')||!alert.textContent.includes('迁移未完成，现场已保留')||!alert.textContent.includes('禁止直接重试'))throw Error('recovery alert missing accessible warning');
              if(!Array.from(alert.querySelectorAll('p')).some(p=>p.textContent.startsWith('目标：'))||!Array.from(alert.querySelectorAll('p')).some(p=>p.textContent.startsWith('恢复点：')))throw Error('recovery paths not separated');
              if(document.querySelector('.plan-badge.is-ok')||!button('一键迁移到新环境')?.disabled)throw Error('failed migration executable or green');
              document.querySelector('[data-testid="manage-runtime"]').click();await new Promise(r=>setTimeout(r,50));document.querySelector('[data-testid="manage-environments"]').click();
              await wait(()=>Array.from(document.querySelectorAll('h2')).some(h=>h.textContent==='迁移未完成·待核对恢复'));
              if(Array.from(document.querySelectorAll('h2')).some(h=>h.textContent.includes('计划已生成')))throw Error('recovery record still shown as planned');
              button('核对并恢复未完成迁移').click();await wait(()=>document.body.innerText.includes('fixture ownership check blocked'));
              if(!button('确认恢复未完成迁移').disabled)throw Error('blocked recovery executable');
              button('核对并恢复未完成迁移').click();await wait(()=>!button('确认恢复未完成迁移').disabled);button('确认恢复未完成迁移').click();
              await wait(()=>!document.querySelector('[aria-label="未完成迁移现场"]')&&!document.querySelector('.plan-panel'));
            })()`);
            migrationFixture = { ...migrationFixturePlan, phase: 'copy', error: 'cleanup fixture failed migration' };
            await win.webContents.executeJavaScript(`(async () => {
              const wait=async p=>{for(let i=0;i<100;i++){if(p())return;await new Promise(r=>setTimeout(r,25));}throw Error('cleanup fixture timeout');};
              const button=t=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===t);
              const click=t=>{const b=button(t);if(!b||b.disabled)throw Error('cleanup button unavailable '+t);b.click();};
              document.querySelector('[data-testid="manage-runtime"]').click();await new Promise(r=>setTimeout(r,50));document.querySelector('[data-testid="manage-environments"]').click();
              await wait(()=>button('放弃并清理失败目标'));
              click('核对并恢复未完成迁移');await wait(()=>document.querySelector('[aria-label="恢复核对结果"]'));
              const box=document.querySelector('[aria-label="恢复核对结果"]'), footer=box.querySelector('footer');
              const style=getComputedStyle(footer);if(footer.parentElement!==box||parseFloat(style.marginTop)<12||parseFloat(style.paddingTop)<12||parseFloat(style.borderTopWidth)<1)throw Error('recovery footer spacing missing');
              const actions=document.querySelector('[aria-label="未完成迁移操作"]'), cleanup=button('放弃并清理失败目标');
              if(!actions||!actions.contains(cleanup)||!actions.contains(button('核对并恢复未完成迁移'))||document.querySelector('.migration-danger-zone'))throw Error('migration actions not grouped');
              const icon=cleanup.querySelector('svg'), label=cleanup.querySelector('span'), cleanupStyle=getComputedStyle(cleanup);
              if(!icon||!label||!['flex','inline-flex'].includes(cleanupStyle.display)||cleanupStyle.alignItems!=='center'||Math.abs(icon.getBoundingClientRect().top+icon.getBoundingClientRect().height/2-label.getBoundingClientRect().top-label.getBoundingClientRect().height/2)>2)throw Error('cleanup icon and label not aligned');
              click('放弃并清理失败目标');await Promise.resolve();
              const activity=document.querySelector('[aria-label="失败目标清理活动"]');if(!activity||!activity.querySelector('svg')||!activity.querySelector('progress')||activity.querySelector('progress').hasAttribute('value'))throw Error('cleanup immediate indeterminate feedback missing');
              await wait(()=>activity.textContent.includes('63144 个文件'));
              if(!activity.textContent.includes('321 个目录')||!activity.textContent.includes('GB')||activity.textContent.includes('999999')||activity.textContent.includes('888888')||!activity.textContent.includes('统计文件与目录'))throw Error('cleanup counts or stale event isolation broken');
              await wait(()=>document.body.innerText.includes('fixture cleanup ownership blocked'));
              if(document.querySelector('[aria-label="恢复核对结果"]')||!button('确认清理失败目标').disabled)throw Error('cleanup blocked or mutual exclusion broken');
              const preview=document.querySelector('[aria-label="失败目标清理预览"]');if(!['恢复点','手动','回收站','3 个文件','4.0 KB'].every(t=>preview.textContent.includes(t)))throw Error('cleanup scope missing');
              await wait(()=>{const b=button('放弃并清理失败目标');return b&&!b.disabled;});
              click('放弃并清理失败目标');await wait(()=>{const b=button('确认清理失败目标');return b&&!b.disabled;});click('确认清理失败目标');
              await wait(()=>document.querySelector('[aria-label="失败目标清理活动"]')?.textContent.includes('等待原生确认'));
              await wait(()=>document.querySelector('[aria-label="失败目标清理活动"]')?.textContent.includes('系统正在移入回收站'));
              await wait(()=>document.body.innerText.includes('已取消清理'));
              await new Promise(r=>setTimeout(r,350));
              if(document.querySelector('[aria-label="失败目标清理结果"]')?.textContent.includes('失败')||!document.querySelector('[aria-label="未完成迁移现场"]'))throw Error('cancel rendered as failure');
              click('确认清理失败目标');await wait(()=>document.body.innerText.includes('fixture trash failed'));
              await new Promise(r=>setTimeout(r,350));
              if(!document.querySelector('[aria-label="失败目标清理结果"]')?.textContent.includes('清理失败')||!document.querySelector('[aria-label="未完成迁移现场"]')||!document.querySelector('[aria-label="失败目标清理预览"]'))throw Error('failed cleanup lost scene or durable result');
              click('确认清理失败目标');await wait(()=>document.body.innerText.includes('fixture record clear failed'));
              if(!document.querySelector('[aria-label="未完成迁移现场"]'))throw Error('partial cleanup falsely unlocked');
              await new Promise(r=>setTimeout(r,350));
              const partialNotice=document.querySelector('[aria-label="失败目标清理结果"]');if(!partialNotice?.textContent.includes('目标已移入回收站')||!partialNotice.textContent.includes('迁移记录未清除'))throw Error('partial cleanup misleading target state');
              click('确认清理失败目标');await wait(()=>!document.querySelector('[aria-label="未完成迁移现场"]'));
              if(document.querySelector('.plan-panel')||document.querySelector('[aria-label="恢复核对结果"]')||document.querySelector('[aria-label="失败目标清理预览"]'))throw Error('successful cleanup retained stale UI');
              await new Promise(r=>setTimeout(r,450));
              if(!document.querySelector('[aria-label="失败目标清理结果"]')?.textContent.includes('清理成功'))throw Error('cleanup success disappeared after record cleared');
              const pkg=document.querySelector('[aria-label="迁移安装包路径"]'),target=document.querySelector('[aria-label="迁移目标路径"]');for(const e of [pkg,target]){e.value='fixture-only';e.dispatchEvent(new Event('input',{bubbles:true}));}
              await wait(()=>!button('校验安装包并生成计划').disabled);
            })()`);
            if (cleanupExecuteCount !== 4) throw Error('Blocked cleanup executed or fixture count wrong');
            log('ISOLATED_CLEANUP_UI_OK blocked/failure-preserved/partial-locked/success-unlocked/action-spacing; pure mock only, no trash');
            migrationFixturePlan = null;
            log('ISOLATED_MIGRATION_UI_OK conflict-summary/immediate-progress/failure-no-green/recovery-blocked/recovery-success; mock IPC only');
            log(`ISOLATED_SMOKE_OK ${JSON.stringify(result)}`);
            app.quit();
          } catch (error) { log(`ISOLATED_SMOKE_FAILED ${String(error)}`); app.exit(3); }
        }, 2000);
      });
      win.webContents.on("did-fail-load", (_e, code, description) => { log(`ISOLATED_LOAD_FAILED ${code} ${description}`); app.exit(1); });
      if (process.argv.includes("--acceptance-smoke")) setTimeout(() => { log('ISOLATED_SMOKE_TIMEOUT after 120 seconds'); app.exit(2); }, 120000).unref();
    },
  };
}
