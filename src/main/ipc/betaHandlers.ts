import { app, dialog, ipcMain, BrowserWindow, shell } from 'electron';
import { join } from 'node:path';
import { execFile } from 'node:child_process';

// Read-only OS process inventory, not merely this application's owned children.
async function cleanupTargetStopped(root: string): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  const text = await new Promise<string>((ok,fail)=>execFile('pwsh',['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process | Select-Object Name,ExecutablePath,CommandLine) | ConvertTo-Json -Compress"],{windowsHide:true,timeout:15000,maxBuffer:8*1024*1024},(e,out)=>e?fail(e):ok(out)));
  const rows = JSON.parse(text); if (!Array.isArray(rows) || !rows.length) return false;
  const target = root.replace(/\//g,'\\').toLowerCase();
  for (const row of rows) {
    if (typeof row.Name !== 'string') return false;
    if (/python|comfy|uv\.exe/i.test(row.Name) && (!row.ExecutablePath || !row.CommandLine)) return false;
    for (const value of [row.ExecutablePath,row.CommandLine]) if (typeof value === 'string' && value.replace(/\//g,'\\').toLowerCase().includes(target)) return false;
  }
  return true;
}
import { createBetaIntegration } from '../core/betaIntegration.js';
import { createProductionNodeExecutor } from '../core/nodeExecutor.js';
import { safePath } from '../core/nodeSafety.js';
import { createUpdateInventoryRecorder } from '../core/updateInventory.js';
import { validateArchive } from '../core/backupSafety.js';
import { findSevenZip } from '../core/backup.js';
import { environmentBackupRoot } from '../core/environment.js';
import { createMigrationExecutor, createJsonProbe } from '../core/environmentMigrate.js';
import { createControlledRepairRuntime } from '../core/migrationRepairRuntime.js';
import { ManagedRuntime } from '../core/managedRuntime.js';
import { productionRuntimeAdapter } from '../core/runtimeAdapter.js';
import * as handlers from './handlers.js';

export async function registerBetaHandlers() {
  const migrationRuntime = new ManagedRuntime(productionRuntimeAdapter());
  // 探测一次 7z（PATH / Program Files / LocalAppData）；找不到时迁移向导会给出可操作提示
  const sevenZipPath = await findSevenZip();
  const service = createBetaIntegration({ mode: 'production', directory: join(app.getPath('userData'), 'beta-integration'),
    root: handlers.runtimeRoot, nodeStorage: root => join(environmentBackupRoot(root), 'node-management'), setRoot: handlers.setIntegrationRoot,
    exclusive: handlers.withEnvironmentExclusive, assertStopped: handlers.integrationStopped,
    authorizePath: async path => { await safePath(path); return path; },
    confirm: async (title, detail) => {
      const answer = await dialog.showMessageBox({ type: 'warning', title, message: title, detail: detail.slice(0, 24000), buttons: ['取消', '明确确认'], defaultId: 0, cancelId: 0 });
      return answer.response === 1;
    }, executor: createProductionNodeExecutor,
    sevenZip: sevenZipPath ?? undefined,
    migrationExecutor: (root, indexUrl) => createMigrationExecutor(root, indexUrl),
    cleanupTargetStopped,
    cleanupProgress: progress => {
      const win = (globalThis as any).__mainWindow as BrowserWindow | undefined;
      win?.webContents.send('progress:cleanup', progress);
    },
    repairRuntime: createControlledRepairRuntime(undefined, undefined, true),
    migrationRuntime: {
      launch: (root, profile) => migrationRuntime.launch(root, { ...profile, id: 'migration-verify', environmentId: root }),
      state: root => migrationRuntime.state(root),
      stop: async root => migrationRuntime.stop(root),
    },
    fetchJson: createJsonProbe(),
    migrationProgress: (progress) => {
      const win = (globalThis as any).__mainWindow as BrowserWindow | undefined;
      win?.webContents.send('progress:migrate', progress);
    },
    validateArchive: (file,root) => validateArchive(join(process.env.ProgramFiles || 'C:\\Program Files','7-Zip','7z.exe'),file,root),
    trash: file => shell.trashItem(file),
    openDirectory: async directory => { const error = await shell.openPath(directory); if (error) throw new Error(error); },
  });
  handlers.setIntegrationPending(async () => (await service.pending()).length > 0);
  handlers.setUpdateInventoryRecorder(createUpdateInventoryRecorder(()=>service.api.nodes.jointMetadata()));
  ipcMain.handle('beta', (event, namespace, method, args) => {
    const win = (globalThis as any).__mainWindow as BrowserWindow | undefined;
    if (!win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted IPC sender');
    return service.invoke(namespace, method, args);
  });
  // 原生文件/目录选择器：仅返回用户在对话框里挑选的路径，不做任何读写。
  ipcMain.handle('pickPath', (event, mode: unknown, options: unknown) => {
    const win = (globalThis as any).__mainWindow as BrowserWindow | undefined;
    if (!win || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted IPC sender');
    if (mode !== 'file' && mode !== 'directory') throw new Error('Invalid pick mode');
    const opt = (options ?? {}) as { title?: string; defaultPath?: string; filters?: { name: string; extensions: string[] }[] };
    const filters = mode === 'file' && Array.isArray(opt.filters) && opt.filters.length ? opt.filters : undefined;
    return dialog.showOpenDialog(win, {
      title: typeof opt.title === 'string' && opt.title.trim() ? opt.title.slice(0, 120) : undefined,
      defaultPath: typeof opt.defaultPath === 'string' && opt.defaultPath ? opt.defaultPath : undefined,
      ...(filters ? { filters } : {}),
      properties: mode === 'file' ? ['openFile', 'dontAddToRecent'] : ['openDirectory', 'createDirectory', 'dontAddToRecent'],
    }).then(result => result.canceled || !result.filePaths.length ? null : result.filePaths[0]);
  });
  return service;
}
