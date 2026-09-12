import { app, ipcMain } from 'electron';
import { join } from 'node:path';
import { LaunchProfiles } from '../core/launchProfiles.js';
import { ManagedRuntime } from '../core/managedRuntime.js';
import { productionRuntimeAdapter } from '../core/runtimeAdapter.js';
export const managedRuntime = new ManagedRuntime(productionRuntimeAdapter());
export function registerRuntimeHandlers(root: () => string, guard: () => Promise<void>, exclusive: <T>(work: () => Promise<T>) => Promise<T>, launchArgs: (root: string) => Promise<string[]>) {
  const profiles = new LaunchProfiles(join(app.getPath('userData'), 'launch-profiles'));
  ipcMain.handle('getLaunchProfiles', () => profiles.list(root()));
  ipcMain.handle('changeLaunchProfile', (_e, action, value) => exclusive(async () => profiles.change(root(), action, value)));
  ipcMain.handle('launchProfile', (_e, id) => exclusive(async () => {
    const path = root();
    const p = profiles.list(path).profiles.find(x => x.id === id);
    if (!p) throw new Error('启动配置不存在');
    return managedRuntime.launch(path, { ...p, managedArgs: await launchArgs(path) });
  }));
  ipcMain.handle('runtimeState', () => managedRuntime.state(root()));
  ipcMain.handle('runtimeStop', () => managedRuntime.stop(root()));
  ipcMain.handle('healthReport', () => exclusive(async () => managedRuntime.diagnose(root())));
}
