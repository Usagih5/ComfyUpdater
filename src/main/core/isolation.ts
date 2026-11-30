import { createBetaIntegration } from './betaIntegration.js';
import { environmentBackupRoot } from './environment.js';
import { safePath } from './nodeSafety.js';
import { lstatSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { LaunchProfiles } from './launchProfiles.js';
import { ManagedRuntime } from './managedRuntime.js';
import { isAbsolute, relative, resolve, sep, join } from "node:path";

// No Electron/production imports: this policy is also exercised directly by Node tests.
export function assertInside(root: string, candidate: string): string {
  if (!isAbsolute(candidate) || candidate.includes("\0")) throw new Error("ISOLATED: absolute allowlisted path required");
  const base = realpathSync(root);
  const target = resolve(candidate);
  const rel = relative(base, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("ISOLATED: path outside allowlist");
  let cursor = base;
  for (const part of rel.split(sep).filter(Boolean)) {
    cursor = join(cursor, part);
    // All accepted paths must exist; reject symlinks and Windows junctions.
    if (lstatSync(cursor).isSymbolicLink()) throw new Error("ISOLATED: links forbidden");
    const real = relative(base, realpathSync(cursor));
    if (real === ".." || real.startsWith(`..${sep}`) || isAbsolute(real)) throw new Error("ISOLATED: resolved escape");
  }
  return target;
}

export function createIsolatedApi(root: string) {
  const fixture = assertInside(root, join(root, "fixture"));
  const authorizeFixture = async (candidate: string) => { const rel = relative(root, resolve(candidate)); if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('ISOLATED: path outside fixture'); await safePath(candidate); return resolve(candidate); };
  const settingsFile = assertInside(root, join(root, "userData", "settings.json"));
  const fixtureFile = assertInside(root, join(fixture, "snapshot.json"));
  const snapshot = JSON.parse(readFileSync(fixtureFile, "utf8"));
  let settings = JSON.parse(readFileSync(settingsFile, "utf8"));
  const validate = (s: any) => {
    if (!s || assertInside(root, s.rootDir) !== fixture) throw new Error("ISOLATED: only this run's fixture root is allowed");
    if (s.proxyHost || s.proxyPort) throw new Error("ISOLATED: network/proxy disabled");
    return { rootDir: fixture, proxyHost: "", proxyPort: "", windowWidth: Math.min(16384, Math.max(960, Number(s.windowWidth) || 1200)), windowHeight: Math.min(16384, Math.max(640, Number(s.windowHeight) || 850)) };
  };
  settings = validate(settings);
  const profiles = new LaunchProfiles(join(root, 'userData', 'launch-profiles'));
  const runtime = new ManagedRuntime({
    check: async () => { throw new Error('ISOLATED: real launch disabled'); },
    spawn: () => { throw new Error('ISOLATED: spawn denied'); },
    probe: async () => false,
    diagnose: async () => [{name:'Python',status:'unchecked',detail:'fixture：未执行真实解释器'}, {name:'Torch/CUDA',status:'warning',detail:'fixture：模拟 CUDA 不可用'}, {name:'pip check',status:'failed',detail:'fixture：模拟依赖冲突；未运行 pip'}],
  });
  let betaBusy = false;
  const beta = createBetaIntegration({ mode: 'isolated', directory: join(root, 'userData', 'beta-integration'), root: () => settings.rootDir,
    nodeStorage: environmentRoot => join(environmentBackupRoot(environmentRoot), 'node-management'),
    setRoot: async next => { assertInside(root, next); settings = { ...settings, rootDir: next }; writeFileSync(settingsFile, JSON.stringify(settings)); },
    exclusive: async work => { if (betaBusy || runtime.hasRunning()) throw new Error('ISOLATED: environment busy'); betaBusy = true; try { return await work(); } finally { betaBusy = false; } },
    assertStopped: async () => { if (runtime.hasRunning()) throw new Error('ISOLATED: runtime active'); },
    authorizePath: authorizeFixture,
    confirm: async () => true,
    trash: async file => { await authorizeFixture(file); const fs = await import('node:fs/promises'); const destination = join(root, 'temp', 'fake-trash'); await authorizeFixture(destination); await fs.mkdir(destination, { recursive: true }); await fs.rename(file, join(destination, Date.now()+'-'+(await import('node:path')).basename(file))); },
    openDirectory: async directory => { await authorizeFixture(directory); /* no Explorer process in isolation */ },
    transport: async () => { throw new Error('ISOLATED: offline metadata fixture, no real network'); },
    executor: () => ({ execute: async () => { throw new Error('ISOLATED: fake executor denies installation'); } }),
  });
  const rawBetaInvoke = beta.invoke.bind(beta);
  beta.invoke = (namespace: string, method: string, args: unknown[]) => {
    console.log('[BETA-CALL]', namespace, method);
    const result = rawBetaInvoke(namespace, method, args);
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      (result as Promise<unknown>).then(() => console.log('[BETA-DONE]', namespace, method), e => console.log('[BETA-REJECT]', namespace, method, String(e).slice(0, 160)));
    }
    return result;
  };
  return (channel: string, ...args: any[]): any => {
    // Revalidate before every call, including after potential external fixture changes.
    assertInside(root, fixture);
    switch (channel) {
      case 'beta': return beta.invoke(args[0], args[1], args[2]);
      case "getAcceptanceMode": return { enabled: true, root };
      case "getSettings": return settings;
      case 'getLaunchProfiles': return profiles.list(fixture);
      case 'changeLaunchProfile': return profiles.change(fixture,args[0],args[1]);
      case 'runtimeState': return runtime.state(fixture);
      case 'healthReport': return runtime.diagnose(fixture);
      case "setSettings": {
        const next = validate(args[0]);
        assertInside(root, settingsFile);
        writeFileSync(settingsFile, JSON.stringify(next, null, 2));
        settings = next;
        return true;
      }
      case "searchComfyUIPaths": return [fixture];
      case "detect": return { ...snapshot.detect, rootDir: fixture, pythonPath: "" };
      case "getStatus": return { ...snapshot.status, rootDir: fixture };
      case "getSystemInfo": return snapshot.system;
      case "getVersions": if (args[0]) throw new Error("ISOLATED: network fetch disabled"); return [];
      case "listBackups": case "listOrphanBackups": return [];
      case "getPendingUpdate": return null;
      case "getLaunchState": return { running: false, ready: false, portOccupied: false };
      case "checkProtection": return { ok: false, risky: [], error: "隔离验收：不执行 git / Python / 磁盘探测" };
      default: throw new Error(`ISOLATED: operation denied: ${channel}`);
    }
  };
}
