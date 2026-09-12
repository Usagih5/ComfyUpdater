import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { environmentId } from './environment.js';
import { safePath, exists, contained, atomicJson, readBoundedJson, boundedEntries, assertSameVolume } from './nodeSafety.js';

const excluded = ['custom_nodes', 'models', 'input', 'output', 'user'];
const groups = ['code', 'python', 'nodes', 'disabledNodes', 'config'] as const;
export type JointComponent = typeof groups[number];
export interface JointLayout {
  root: string; store: string; disabledNodes: string;
  /** Trusted main-process allowlist, never renderer-supplied. Include profiles, activation registry and managed YAML files. */
  configFiles: string[];
}
export interface JointDependencies extends JointLayout {
  /** SAME environment lock as update/node/launch/settings; recovery must bypass only its own pending guard. */
  withExclusive<T>(work: () => Promise<T>): Promise<T>;
  assertStopped(): Promise<void>;
  assertNoOtherPending(): Promise<void>;
  confirm(detail: unknown): Promise<boolean>;
  /** Metadata only: model payloads are NEVER read/copied/restored. Must be read while the lock is held. */
  metadata(): Promise<{ nodes: unknown; launch: unknown; managedModelPaths: unknown }>;
  /** Fault-injection/telemetry hook. No commands are executed by this service. */
  checkpoint?(phase: string): Promise<void>;
}
interface Item { component: JointComponent; target: string; hash: string | null; bytes: number }
export interface JointManifest {
  schema: 1; id: string; environmentId: string; root: string; createdAt: string;
  state: 'complete'; restorable: true; atomic: false; scope: string;
  layout: { disabledNodes: string; configFiles: string[] }; items: Item[];
  metadata: { nodes: unknown; launch: unknown; managedModelPaths: unknown };
}
interface Move { from: string; to: string; hash: string; reversed?: boolean }
export interface JointRestoreRecord {
  schema: 1; id: string; snapshotId: string; environmentId: string; root: string;
  state: 'preparing' | 'pending' | 'partial' | 'committed' | 'rolled-back';
  success: boolean; atomic: false; components: Partial<Record<JointComponent, 'pending' | 'committed' | 'rolled-back'>>;
  items: Item[]; moves: Move[]; error?: string;
}
const uuid = (id: string) => { if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw Error('Invalid snapshot/transaction ID'); return id; };
const key = (p: string) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
const same = (a: string, b: string) => key(a) === key(b);
function entryName(n: string) { if (!n || /[\\/:<>"|?*\x00-\x1f]/.test(n) || /[. ]$/.test(n) || n === '.' || n === '..' || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(n)) throw Error('Unsafe entry name'); }
/** Streaming digest permits whole Python runtimes; bounds entries/depth, rejects links, hashes empty dirs and mode. */
export async function snapshotDigest(p: string): Promise<{ hash: string; bytes: number }> {
  await safePath(p); const hash = createHash('sha256'); let bytes = 0, entries = 0;
  async function walk(file: string, rel: string, depth: number) {
    if (++entries > 1000000 || depth > 100) throw Error('Snapshot tree limit exceeded');
    const st = await fs.lstat(file);
    if (st.isSymbolicLink() || (!st.isDirectory() && (!st.isFile() || st.nlink !== 1))) throw Error('Snapshot rejects linked/special files');
    hash.update(JSON.stringify([rel, st.isDirectory() ? 'directory' : 'file', st.mode, st.isFile() ? st.size : 0]));
    if (st.isDirectory()) {
      const names = (await boundedEntries(file, 100000)).sort(); const seen = new Set<string>();
      for (const n of names) { entryName(n); if (seen.has(n.toLowerCase())) throw Error('Ambiguous case-colliding entries'); seen.add(n.toLowerCase()); await walk(path.join(file, n), rel + '/' + n, depth + 1); }
    } else { bytes += st.size; for await (const chunk of createReadStream(file)) hash.update(chunk); }
  }
  await walk(p, '', 0); return { hash: hash.digest('hex'), bytes };
}
async function digestOrNull(p: string) { await safePath(p); return await exists(p) ? snapshotDigest(p) : { hash: null, bytes: 0 }; }
export async function flushSnapshotTree(p: string): Promise<void> {
  await safePath(p); const st = await fs.lstat(p);
  if (st.isDirectory()) { for (const n of await boundedEntries(p, 100000)) await flushSnapshotTree(path.join(p, n)); }
  else {
    if (!st.isFile() || st.nlink !== 1) throw Error('Unsafe snapshot flush target');
    const handle = await fs.open(p, 'r+'); try { await handle.sync(); } finally { await handle.close(); }
  }
  // Directory fsync is not portable on Windows; do not claim power-loss atomicity.
}
async function copyChecked(src: string, dst: string, expected: string) {
  await safePath(src); await safePath(dst); if (await exists(dst)) throw Error('Snapshot destination exists');
  await fs.cp(src, dst, { recursive: true, dereference: false, force: false, errorOnExist: true, preserveTimestamps: true });
  if ((await snapshotDigest(src)).hash !== expected || (await snapshotDigest(dst)).hash !== expected) throw Error('Snapshot content changed or corrupt');
  await flushSnapshotTree(dst);
}

export function createJointSnapshotService(d: JointDependencies) {
  const root = path.resolve(d.root), store = path.resolve(d.store), repo = path.join(root, 'ComfyUI');
  const disabledNodes = path.resolve(d.disabledNodes), configFiles = d.configFiles.map(p => path.resolve(p));
  const fixed = [path.join(root, 'python_embeded'), path.join(repo, 'custom_nodes'), disabledNodes, ...configFiles];
  if (contained(root, store) || contained(store, root) || contained(root, disabledNodes) || contained(disabledNodes, root)) throw Error('Joint storage and disabled nodes must be outside environment');
  const all = [store, ...fixed];
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if (contained(all[i], all[j]) || contained(all[j], all[i])) throw Error('Joint layout paths overlap');
  for (const p of configFiles) if (contained(root, p) || contained(p, root)) throw Error('Config allowlist must be disjoint from environment; in-repo YAML is covered by code');
  const snapshots = path.join(store, 'snapshots'), operations = path.join(store, 'operations');
  const identity = environmentId(root);
  async function init() {
    for (const p of [root, repo, store, ...fixed]) await safePath(p);
    if (!(await fs.lstat(repo)).isDirectory()) throw Error('ComfyUI directory missing');
    await assertSameVolume([root, store, ...fixed]);
    await fs.mkdir(snapshots, { recursive: true }); await fs.mkdir(operations, { recursive: true });
    const file = path.join(store, 'identity.json');
    const wanted = { schema: 1, environmentId: identity, root, disabledNodes, configFiles };
    if (await exists(file)) { if (JSON.stringify(await readBoundedJson(file, 1024 * 1024)) !== JSON.stringify(wanted)) throw Error('Joint storage identity/layout mismatch'); }
    else await atomicJson(file, wanted);
  }
  let busy = false;
  async function exclusive<T>(work: () => Promise<T>) {
    if (busy) throw Error('Joint operation busy'); busy = true;
    try { return await d.withExclusive(async () => { await init(); await d.assertStopped(); return work(); }); } finally { busy = false; }
  }
  function validateItem(i: Item) {
    if (!i || !groups.includes(i.component) || typeof i.target !== 'string' || !(i.hash === null || /^[a-f0-9]{64}$/.test(i.hash)) || !Number.isSafeInteger(i.bytes) || i.bytes < 0) throw Error('Invalid component manifest');
    const code = i.component === 'code' && same(path.dirname(i.target), repo) && !excluded.includes(path.basename(i.target).toLowerCase());
    if (code) entryName(path.basename(i.target));
    const allowed = code || i.component === 'python' && same(i.target, fixed[0]) || i.component === 'nodes' && same(i.target, fixed[1]) || i.component === 'disabledNodes' && same(i.target, disabledNodes) || i.component === 'config' && configFiles.some(p => same(p, i.target));
    if (!allowed) throw Error('Component target outside trusted scope');
  }
  function validateItems(items: Item[]) {
    if (!Array.isArray(items) || items.length > 100000) throw Error('Invalid component list');
    const seen = new Set<string>(); for (const i of items) { validateItem(i); if (seen.has(key(i.target))) throw Error('Duplicate component'); seen.add(key(i.target)); }
    for (const p of fixed) if (!seen.has(key(p))) throw Error('Incomplete joint component scope');
    if (!items.some(i => i.component === 'code' && path.basename(i.target).toLowerCase() === 'main.py' && i.hash)) throw Error('Code entry point missing');
    if (!items.find(i => i.component === 'python')?.hash || !items.find(i => i.component === 'nodes')?.hash) throw Error('Required runtime/node snapshot missing');
  }
  async function inventory(): Promise<Item[]> {
    const names = (await boundedEntries(repo, 100000)).sort().filter(n => !excluded.includes(n.toLowerCase()));
    const targets: { component: JointComponent; target: string }[] = [
      ...names.map(n => { entryName(n); return { component: 'code' as const, target: path.join(repo, n) }; }),
      { component: 'python', target: fixed[0] }, { component: 'nodes', target: fixed[1] }, { component: 'disabledNodes', target: disabledNodes },
      ...configFiles.map(target => ({ component: 'config' as const, target })),
    ];
    const items: Item[] = []; for (const t of targets) items.push({ ...t, ...await digestOrNull(t.target) });
    validateItems(items);
    const executable = path.join(fixed[0], 'python.exe'); await safePath(executable);
    if (!(await fs.lstat(executable)).isFile()) throw Error('Python entry point missing');
    return items;
  }
  async function space(bytes: number) { const st = await fs.statfs(store); if (st.bavail * st.bsize < bytes + 16 * 1024 * 1024) throw Error('Insufficient snapshot disk space'); }
  const snapDir = (id: string) => path.join(snapshots, uuid(id));
  const opDir = (id: string) => path.join(operations, uuid(id));
  const save = (r: JointRestoreRecord) => atomicJson(path.join(opDir(r.id), 'record.json'), r);
  async function load(id: string): Promise<JointManifest> {
    const m = await readBoundedJson(path.join(snapDir(id), 'manifest.json'), 16 * 1024 * 1024) as JointManifest;
    if (m.schema !== 1 || m.id !== id || m.environmentId !== identity || m.root !== root || m.state !== 'complete' || m.restorable !== true || m.atomic !== false || JSON.stringify(m.layout) !== JSON.stringify({ disabledNodes, configFiles })) throw Error('Snapshot identity/layout mismatch');
    validateItems(m.items);
    for (const [n, i] of m.items.entries()) if ((await digestOrNull(path.join(snapDir(id), 'payload', String(n)))).hash !== i.hash) throw Error('Snapshot component missing or corrupt');
    return m;
  }
  async function records(): Promise<JointRestoreRecord[]> {
    await safePath(operations); if (!await exists(operations)) return [];
    const result: JointRestoreRecord[] = [];
    for (const id of await boundedEntries(operations, 10000)) {
      uuid(id); const file = path.join(opDir(id), 'record.json');
      if (!await exists(file)) throw Error('Untracked joint operation; manual inspection required: ' + opDir(id));
      const r = await readBoundedJson(file, 32 * 1024 * 1024) as JointRestoreRecord;
      if (r.schema !== 1 || r.id !== id || r.environmentId !== identity || r.root !== root || !['preparing','pending','partial','committed','rolled-back'].includes(r.state) || !Array.isArray(r.moves)) throw Error('Invalid joint recovery record');
      uuid(r.snapshotId); validateItems(r.items);
      // Recovery paths are derived from trusted layout + item index, not accepted from disk.
      const allowed = new Set<string>();
      for (const [n, i] of r.items.entries()) {
        const previous = path.join(opDir(id), 'previous', String(n)), candidate = path.join(opDir(id), 'candidate', String(n));
        allowed.add(JSON.stringify([key(i.target), key(previous)])); allowed.add(JSON.stringify([key(candidate), key(i.target)]));
      }
      const seen = new Set<string>();
      for (const move of r.moves) {
        if (!move || typeof move.from !== 'string' || typeof move.to !== 'string' || !/^[a-f0-9]{64}$/.test(move.hash) || (move.reversed !== undefined && typeof move.reversed !== 'boolean')) throw Error('Invalid recovery move');
        const pair = JSON.stringify([key(move.from), key(move.to)]);
        if (!allowed.has(pair) || seen.has(pair)) throw Error('Recovery move outside scope or duplicated'); seen.add(pair);
      }
      result.push(r);
    }
    return result;
  }
  async function pending() { return (await records()).filter(r => !['committed', 'rolled-back'].includes(r.state)); }
  async function guard() { await d.assertNoOtherPending(); if ((await pending()).length) throw Error('Recover pending joint transaction first'); }
  async function create() {
    return exclusive(async () => {
      await guard(); if (!await d.confirm({ operation: 'joint-snapshot', root, disabledNodes, configFiles, excluded, atomic: false })) throw Error('Snapshot cancelled');
      await d.assertStopped();
      const items = await inventory(), metadata = structuredClone(await d.metadata()); await space(items.reduce((n, i) => n + i.bytes, 0));
      const id = randomUUID(), dir = snapDir(id); await fs.mkdir(dir); await fs.mkdir(path.join(dir, 'payload'));
      await atomicJson(path.join(dir, 'progress.json'), { state: 'pending', items, metadata });
      for (const [n, i] of items.entries()) {
        if (i.hash) await copyChecked(i.target, path.join(dir, 'payload', String(n)), i.hash);
        await atomicJson(path.join(dir, 'progress.json'), { state: 'pending', completed: n + 1, items, metadata });
        await d.checkpoint?.('snapshot:' + n);
      }
      // Re-freeze the complete scope after the last copy; do not accept a mixed-time inventory.
      if (JSON.stringify(await inventory()) !== JSON.stringify(items) || JSON.stringify(await d.metadata()) !== JSON.stringify(metadata)) throw Error('Environment changed during joint snapshot');
      const m: JointManifest = { schema: 1, id, environmentId: identity, root, createdAt: new Date().toISOString(), state: 'complete', restorable: true, atomic: false,
        scope: 'Byte-verified code (including Git), whole Python, enabled/disabled nodes, allowlisted launch config; model paths metadata only; no model/input/output/user payloads', layout: { disabledNodes, configFiles }, items, metadata };
      await atomicJson(path.join(dir, 'manifest.json'), m); return m;
    });
  }
  async function rollback(r: JointRestoreRecord) {
    r.state = 'partial'; r.success = false; await save(r);
    try {
      for (const move of [...r.moves].reverse()) {
        if (move.reversed) continue;
        await safePath(move.from); await safePath(move.to);
        const from = await exists(move.from), to = await exists(move.to);
        if (from === to) throw Error('Ambiguous recovery locations; preserve all files');
        const present = to ? move.to : move.from;
        if ((await snapshotDigest(present)).hash !== move.hash) throw Error('Recovery content changed; manual inspection required');
        if (to) { await d.checkpoint?.('rollback'); await fs.rename(move.to, move.from); }
        move.reversed = true; await save(r);
      }
      for (const group of groups) r.components[group] = 'rolled-back';
      r.state = 'rolled-back'; await save(r);
    } catch (e) { r.state = 'partial'; r.error = (r.error || '') + '; rollback: ' + String(e); await save(r); }
    return r;
  }
  async function restore(id: string) {
    return exclusive(async () => {
      await guard(); const m = await load(id); // Verify EVERY component before changing any target.
      if (!await d.confirm({ operation: 'joint-restore', snapshot: m, atomic: false, preserves: 'Displaced content retained; failure rolls back, partial blocks launch' })) throw Error('Restore cancelled');
      await d.assertStopped(); await load(id);
      const current = await inventory(), items = structuredClone(m.items);
      for (const i of current) if (!items.some(t => same(t.target, i.target))) items.push({ ...i, hash: null, bytes: 0 });
      await space(items.reduce((n, i) => n + i.bytes, 0));
      const r: JointRestoreRecord = { schema: 1, id: randomUUID(), snapshotId: id, environmentId: identity, root, state: 'preparing', success: false, atomic: false, components: {}, items, moves: [] };
      await fs.mkdir(opDir(r.id)); await save(r);
      try {
        await fs.mkdir(path.join(opDir(r.id), 'candidate')); await fs.mkdir(path.join(opDir(r.id), 'previous'));
        for (const [n, i] of m.items.entries()) if (i.hash) await copyChecked(path.join(snapDir(id), 'payload', String(n)), path.join(opDir(r.id), 'candidate', String(n)), i.hash);
        if (JSON.stringify(await inventory()) !== JSON.stringify(current)) throw Error('Environment changed during restore staging');
        r.state = 'pending'; await save(r);
        async function move(from: string, to: string, hash: string) {
          await safePath(from); await safePath(to); if (await exists(to) || (await snapshotDigest(from)).hash !== hash) throw Error('Restore target conflict or changed content');
          r.moves.push({ from, to, hash }); await save(r); await fs.rename(from, to); await d.checkpoint?.('move');
        }
        for (const group of groups) {
          r.components[group] = 'pending'; await save(r);
          for (const [n, i] of items.entries()) if (i.component === group) {
            const before = await digestOrNull(i.target);
            if (before.hash) await move(i.target, path.join(opDir(r.id), 'previous', String(n)), before.hash);
            if (i.hash) await move(path.join(opDir(r.id), 'candidate', String(n)), i.target, i.hash);
          }
          r.components[group] = 'committed'; await save(r); await d.checkpoint?.('component:' + group);
        }
        for (const i of items) if ((await digestOrNull(i.target)).hash !== i.hash) throw Error('Post-restore verification failed');
        r.state = 'committed'; r.success = true; await save(r); return r;
      } catch (e) { r.error = String(e); return rollback(r); }
    });
  }
  async function recover(id: string) {
    return exclusive(async () => {
      const r = (await records()).find(r => r.id === id); if (!r) throw Error('Unknown joint recovery');
      if (r.state === 'committed' || r.state === 'rolled-back') return r;
      if (!await d.confirm({ operation: 'rollback-interrupted-joint-restore', record: r })) throw Error('Recovery cancelled');
      await d.assertStopped(); return rollback(r);
    });
  }
  async function list() {
    await safePath(snapshots); if (!await exists(snapshots)) return [];
    const result: { id: string; state: 'complete' | 'pending'; manifest?: JointManifest; error?: string }[] = [];
    for (const id of await boundedEntries(snapshots, 10000)) {
      uuid(id); try { result.push({ id, state: 'complete', manifest: await load(id) }); }
      catch (e) { result.push({ id, state: 'pending', error: String(e) }); }
    }
    return result;
  }
  return { create, restore, recover, list, records, pending, verify: load };
}
