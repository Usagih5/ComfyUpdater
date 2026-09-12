import { app, dialog, ipcMain, BrowserWindow, shell } from 'electron';
import { join } from 'node:path';
import { createBetaIntegration } from '../core/betaIntegration.js';
import { createProductionNodeExecutor } from '../core/nodeExecutor.js';
import { safePath } from '../core/nodeSafety.js';
import { createUpdateInventoryRecorder } from '../core/updateInventory.js';
import { validateArchive } from '../core/backupSafety.js';
import { environmentBackupRoot } from '../core/environment.js';
import * as handlers from './handlers.js';

export function registerBetaHandlers() {
  const service = createBetaIntegration({ mode: 'production', directory: join(app.getPath('userData'), 'beta-integration'),
    root: handlers.runtimeRoot, nodeStorage: root => join(environmentBackupRoot(root), 'node-management'), setRoot: handlers.setIntegrationRoot,
    exclusive: handlers.withEnvironmentExclusive, assertStopped: handlers.integrationStopped,
    authorizePath: async path => { await safePath(path); return path; },
    confirm: async (title, detail) => {
      const answer = await dialog.showMessageBox({ type: 'warning', title, message: title, detail: detail.slice(0, 24000), buttons: ['取消', '明确确认'], defaultId: 0, cancelId: 0 });
      return answer.response === 1;
    }, executor: createProductionNodeExecutor,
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
  return service;
}
