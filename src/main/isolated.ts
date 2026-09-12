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
      for (const channel of channels) ipcMain.handle(channel, (_event, ...args) => api(channel, ...args));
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
            const result = await win.webContents.executeJavaScript(`(async () => {
              const wait = async (predicate) => { for(let i=0;i<80;i++){if(predicate())return;await new Promise(r=>setTimeout(r,50));}throw Error('M1 page wait timeout: '+document.body.innerText.slice(-5000)); };
              const element = name => document.querySelector('[data-testid="'+name+'"]');
              document.querySelector('[data-tab-id="management"]').click();
              await wait(()=>element('manage-runtime'));element('manage-runtime').click();
              await wait(()=>element('profile-name')?.value);
              element('profile-copy').click();
              const input = (name,value) => { const e=element(name);e.value=value;e.dispatchEvent(new Event('input',{bubbles:true})); };
              input('profile-name','Electron saved profile'); input('profile-port','8299');
              element('profile-save').click();
              await wait(()=>Array.from(element('profile-select').options).some(o=>o.text==='Electron saved profile'));
              const saved = await window.api.getLaunchProfiles();
              if(saved.profiles.find(p=>p.name==='Electron saved profile')?.port!==8299)throw Error('M1 persistence failed');
              element('profile-select').value='cpu';element('profile-select').dispatchEvent(new Event('change',{bubbles:true}));
              await wait(()=>element('profile-name').value==='默认 CPU');
              input('profile-args','--port 9000');element('profile-save').click();
              await wait(()=>element('runtime-message').textContent.includes('不支持'));
              element('health-run').click();await wait(()=>element('health-report')?.textContent.includes('fixture'));
              const clickText = (text, scope=document) => { const button=Array.from(scope.querySelectorAll('button')).find(e=>e.textContent.trim()===text&&!e.disabled);if(!button)throw Error('Missing button '+text);button.click(); };
              const enter = (selector,value) => { const e=document.querySelector(selector);if(!e)throw Error('Missing input '+selector);e.value=value;e.dispatchEvent(new Event('input',{bubbles:true})); };
              element('manage-nodes').click();await wait(()=>document.body.innerText.includes('fixture_node.py')&&!document.querySelector('tbody button')?.disabled);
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
              const selection=document.querySelector('[aria-label="选择候选安装"]');selection.click();enter('[aria-label="候选完整 commit"]','a'.repeat(40));await new Promise(r=>setTimeout(r,50));clickText('主进程确认逐项安装所选候选');await wait(()=>element('workflow-batch-result')?.textContent.includes('failed'));if(!(await window.api.workflows.batchState()).results[0].error.includes('fake executor'))throw Error('batch must use fake executor');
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
              if(!element('catalog-status').textContent.includes('stale')||!element('component-unavailable').textContent.includes('无可用兼容项'))throw Error('offline catalog status mismatch');
              document.querySelector('[aria-label="启用元数据镜像"]').click();enter('[aria-label="镜像 HTTPS 前缀"]','https://mirror.example.com/proxy');await new Promise(r=>setTimeout(r,50));clickText('预览来源并主进程确认保存');await wait(()=>element('catalog-status')?.textContent.includes('unavailable'));if(!(await window.api.resources.getMirror()).config.enabled)throw Error('mirror not persisted');
              document.querySelector('[aria-label="启用元数据镜像"]').click();await new Promise(r=>setTimeout(r,50));clickText('预览来源并主进程确认保存');await wait(()=>document.body.innerText.includes('Fixture Catalog Node'));
              element('manage-snapshots').click();await wait(()=>document.body.innerText.includes('联合快照 / 历史副本导入')&&!document.querySelector('.management-content fieldset')?.disabled);clickText('主进程确认创建联合快照');await wait(()=>document.body.innerText.includes('校验所有组件')&&!document.querySelector('.management-content fieldset')?.disabled);clickText('校验所有组件');await new Promise(r=>setTimeout(r,200));await wait(()=>!document.querySelector('.management-content fieldset')?.disabled);clickText('确认跨组件恢复');await wait(()=>element('snapshot-result')?.textContent.includes('committed')&&!document.querySelector('.management-content fieldset')?.disabled);
              enter('[aria-label="导入历史环境根"]',mode.root+'/historical-root');enter('[aria-label="导入备份目录"]',mode.root+'/legacy/bk_123');enter('[aria-label="导入manifest路径"]',mode.root+'/legacy/manifest.json');enter('[aria-label="导入备份ID"]','bk_123');await new Promise(r=>setTimeout(r,50));clickText('确认来源并导入保真副本');await wait(()=>element('snapshot-result')?.textContent.includes('git-reference-only')&&!document.querySelector('.management-content fieldset')?.disabled);if(!element('snapshot-result').textContent.includes('"restorable": false'))throw Error('import must remain non-restorable');
              element('manage-environments').click();await wait(()=>document.querySelector('[aria-label="便携环境绝对路径"]'));
              enter('[aria-label="便携环境绝对路径"]',mode.root+'/workspace-two');enter('[aria-label="环境名称"]','Electron workspace fixture');
              await new Promise(r=>setTimeout(r,50));document.querySelector('.management-content form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
              await wait(()=>document.querySelector('.management-content article')?.textContent.includes('Electron workspace fixture')&&!document.querySelector('.management-content fieldset')?.disabled);
              clickText('预览切换');await wait(()=>document.querySelector('.management-content aside')&&!document.querySelector('.management-content fieldset')?.disabled);clickText('确认切换');
              await wait(()=>document.querySelector('.management-content article')?.textContent.includes('（当前）')&&!document.querySelector('.management-content fieldset')?.disabled);
              const switched=await window.api.getSettings();if(!switched.rootDir.replaceAll('\\\\','/').endsWith('/workspace-two'))throw Error('workspace settings not synchronized');
              const paths = await window.api.searchComfyUIPaths();
              let denied = 0;
              for (const operation of [() => window.api.setSettings({...settings, rootDir: 'O:\\\\ComfyUI_cu126'}), () => window.api.stopComfyUI(), () => window.api.launch('gpu'), () => window.api.getVersions(true), () => window.api.initGitRepo()]) {
                try { await operation(); } catch { denied++; }
              }
              const blocked = ['update','restoreBackup','deleteBackup','createManualBackup','cleanOrphanBackups','recoverPendingUpdate','abandonPendingUpdate','launchProfile','runtimeStop'];
              for(const name of blocked){try{await window.api[name]('fixture-only');}catch{denied++;}}
              return { mode: mode.enabled, paths: paths.length, denied, m1Page:true, nodesPage:true, workflowPage:true, modelsPage:true, catalogPage:true, workspacePage:true, snapshotsPage:true, importPage:true, banner: document.body.innerText.includes('隔离验收 / TEST MODE') };
            })()`);
            if (!result.mode || result.paths !== 1 || result.denied !== 14 || !result.banner) throw new Error(JSON.stringify(result));
            log(`ISOLATED_SMOKE_OK ${JSON.stringify(result)}`);
            app.quit();
          } catch (error) { log(`ISOLATED_SMOKE_FAILED ${String(error)}`); app.exit(3); }
        }, 2000);
      });
      win.webContents.on("did-fail-load", (_e, code, description) => { log(`ISOLATED_LOAD_FAILED ${code} ${description}`); app.exit(1); });
      if (process.argv.includes("--acceptance-smoke")) setTimeout(() => app.exit(2), 30000).unref();
    },
  };
}
