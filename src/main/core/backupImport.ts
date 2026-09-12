import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { environmentId } from './environment.js';
import { safePath, contained, exists, atomicJson, readBoundedJson, boundedEntries } from './nodeSafety.js';
import { snapshotDigest, flushSnapshotTree } from './jointSnapshot.js';

export interface LegacyImportRequest {
  sourceDirectory: string; sourceManifest: string; backupId: string;
  /** User-selected historical environment root; never inferred from sibling directories. */
  sourceRoot: string;
}
export interface LegacyImportDependencies {
  root: string; store: string;
  withExclusive<T>(work: () => Promise<T>): Promise<T>;
  assertStopped(): Promise<void>;
  assertNoPending(): Promise<void>;
  /** Main-process path authorization for every user-selected source (including historical root). */
  authorizeSource(path: string): Promise<string>;
  confirmSource(detail: unknown): Promise<boolean>;
  /** Required trusted archive adapter: test CRC, validate every entry/root, reject traversal, links,
   * ADS, protected payloads and missing main.py/python.exe. Never extract into the environment. */
  validateArchive(file: string, expectedRoot: 'ComfyUI' | 'python_embeded'): Promise<void>;
}
export interface LegacyImportReceipt {
  schema: 1; id: string; state: 'complete'; environmentId: string; targetRoot: string;
  source: LegacyImportRequest; confirmedAt: string; userConfirmed: true;
  sourceManifestSha256: string; contentHash: string; files: Record<string, string>;
  originalManifest: Record<string, any>;
  guarantee: 'verified-archive-copy' | 'git-reference-only';
  degraded: string[]; restorable: false;
}
const sha = async (file: string) => { const h = createHash('sha256'); for await (const c of createReadStream(file)) h.update(c); return h.digest('hex'); };
const key = (p: string) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
export function createBackupImportService(d: LegacyImportDependencies) {
  const root = path.resolve(d.root), store = path.resolve(d.store), identity = environmentId(root);
  if (contained(root, store) || contained(store, root)) throw Error('Import storage must be disjoint from environment');
  const validId = (id: string) => { if (!/^bk_[0-9]+(?:_[a-zA-Z0-9_-]+)?$/.test(id)) throw Error('Invalid legacy backup ID'); };
  async function inspect(input: LegacyImportRequest) {
    const request = structuredClone(input); validId(request.backupId);
    for (const field of ['sourceDirectory', 'sourceManifest', 'sourceRoot'] as const) {
      if (typeof request[field] !== 'string' || !path.isAbsolute(request[field])) throw Error('Explicit absolute source paths required');
      const authorized = await d.authorizeSource(request[field]);
      if (key(authorized) !== key(request[field])) throw Error('Source authorization changed path');
      request[field] = path.resolve(authorized); await safePath(request[field]);
    }
    if (key(path.dirname(request.sourceDirectory)) !== key(path.dirname(request.sourceManifest)) || path.basename(request.sourceDirectory) !== request.backupId || path.basename(request.sourceManifest) !== 'manifest.json') throw Error('Backup and manifest cross-path mismatch');
    for (const p of [request.sourceDirectory, request.sourceManifest]) if (contained(store, p) || contained(p, store) || contained(root, p) || contained(p, root)) throw Error('Source overlaps target environment/storage');
    if (contained(request.sourceDirectory, request.sourceRoot) || contained(request.sourceRoot, request.sourceDirectory)) throw Error('Source backup overlaps historical environment');
    const list = await readBoundedJson(request.sourceManifest, 16 * 1024 * 1024);
    if (!Array.isArray(list) || list.length > 10000) throw Error('Invalid source manifest');
    const ids = new Set<string>();
    for (const m of list) {
      if (!m || typeof m !== 'object') throw Error('Corrupt manifest entry'); validId(m.id);
      if (ids.has(m.id.toLowerCase())) throw Error('Ambiguous source manifest'); ids.add(m.id.toLowerCase());
    }
    const m = list.find(m => m.id === request.backupId);
    if (!m || ![undefined, 2].includes(m.formatVersion) || ![undefined, 'full', 'git-only'].includes(m.type) || typeof m.createdAt !== 'string' || !Number.isFinite(Date.parse(m.createdAt)) || !Number.isFinite(m.sizeBytes) || m.sizeBytes < 0 || !['comfyuiTag','comfyuiCommit','torchVersion','pipSnapshotPath'].every(k => typeof m[k] === 'string')) throw Error('Corrupt legacy manifest');
    if (m.pipSnapshotPath && m.pipSnapshotPath !== 'pip_freeze.txt') throw Error('Legacy pip snapshot cross-path reference');
    if (m.sourceRoot !== undefined && (typeof m.sourceRoot !== 'string' || key(m.sourceRoot) !== key(request.sourceRoot))) throw Error('Declared source root mismatch');
    if (m.environmentId !== undefined && m.environmentId !== environmentId(request.sourceRoot)) throw Error('Declared source identity mismatch');
    if (m.formatVersion === 2 && (!m.environmentId || m.components?.code !== true || m.components.python !== (m.type === 'full'))) throw Error('Invalid versioned source identity/components');
    if (m.type === 'git-only' && !/^[a-f0-9]{40}$/i.test(m.comfyuiCommit)) throw Error('Invalid Git recovery reference');
    if (!(await fs.lstat(request.sourceDirectory)).isDirectory()) throw Error('Source backup must be a directory');
    const names = (await boundedEntries(request.sourceDirectory, 20)).sort();
    if (names.some(n => !['ComfyUI.7z','python_embeded.7z','pip_freeze.txt'].includes(n))) throw Error('Unexpected legacy payload; manual review required');
    const files: Record<string, string> = {};
    for (const n of names) {
      const p = path.join(request.sourceDirectory, n); await safePath(p); const st = await fs.lstat(p);
      if (!st.isFile() || st.nlink !== 1) throw Error('Unsafe legacy payload'); files[n] = await sha(p);
      if (m.checksums?.[n] !== undefined && m.checksums[n] !== files[n]) throw Error('Legacy checksum mismatch');
    }
    if (m.type !== 'git-only') for (const name of ['ComfyUI', 'python_embeded'] as const) {
      const n = name + '.7z'; if (!files[n]) throw Error('Required legacy archive missing');
      if (m.formatVersion === 2 && !/^[a-f0-9]{64}$/.test(m.checksums?.[n])) throw Error('Missing versioned checksum');
      await d.validateArchive(path.join(request.sourceDirectory, n), name);
    }
    return { request, manifest: m, files, sourceManifestSha256: await sha(request.sourceManifest), digest: await snapshotDigest(request.sourceDirectory) };
  }
  let busy = false;
  async function importBackup(input: LegacyImportRequest): Promise<LegacyImportReceipt> {
    if (busy) throw Error('Import busy'); busy = true;
    try { return await d.withExclusive(async () => {
      await d.assertStopped(); await d.assertNoPending(); await safePath(store);
      const original = await inspect(input);
      if (!await d.confirmSource({ operation: 'copy-legacy-backup', source: original.request, targetRoot: root, environmentId: identity, originalManifest: original.manifest, checksums: original.files,
        warning: 'Confirm historical source ownership explicitly. This copies to a NEW ID; does not prove historical identity or modify/delete originals. Legacy missing components remain unavailable.' })) throw Error('Explicit source confirmation required');
      const confirmedAt = new Date().toISOString(); await d.assertStopped();
      const checked = await inspect(input);
      if (JSON.stringify(original) !== JSON.stringify(checked)) throw Error('Source changed since confirmation');
      await fs.mkdir(store, { recursive: true });
      const disk = await fs.statfs(store); if (disk.bavail * disk.bsize < checked.digest.bytes + 16 * 1024 * 1024) throw Error('Insufficient import disk space');
      const id = 'import_' + randomUUID(), dir = path.join(store, id); await fs.mkdir(dir);
      await atomicJson(path.join(dir, 'progress.json'), { schema: 1, id, state: 'pending', source: checked.request, confirmedAt, userConfirmed: true, environmentId: identity });
      const payload = path.join(dir, 'payload');
      await fs.cp(checked.request.sourceDirectory, payload, { recursive: true, dereference: false, force: false, errorOnExist: true, preserveTimestamps: true });
      if ((await snapshotDigest(payload)).hash !== checked.digest.hash || (await snapshotDigest(checked.request.sourceDirectory)).hash !== checked.digest.hash || await sha(checked.request.sourceManifest) !== checked.sourceManifestSha256) throw Error('Source changed or imported copy corrupt; incomplete copy retained');
      // Preserve the source manifest bytes, never rewrite/rebind its ID or environment identity.
      await fs.copyFile(checked.request.sourceManifest, path.join(dir, 'original-manifest.json'), fs.constants.COPYFILE_EXCL);
      if (await sha(path.join(dir, 'original-manifest.json')) !== checked.sourceManifestSha256) throw Error('Source manifest changed during copy');
      await flushSnapshotTree(payload); await flushSnapshotTree(path.join(dir, 'original-manifest.json'));
      const m = checked.manifest;
      const receipt: LegacyImportReceipt = { schema: 1, id, state: 'complete', environmentId: identity, targetRoot: root, source: checked.request, confirmedAt, userConfirmed: true,
        sourceManifestSha256: checked.sourceManifestSha256, contentHash: checked.digest.hash, files: checked.files, originalManifest: m,
        guarantee: m.type === 'git-only' ? 'git-reference-only' : 'verified-archive-copy',
        degraded: ['Historical ownership is user-attested, not independently proven', 'No joint component transaction', 'Nodes, launch configuration and managed model-path metadata unavailable', ...(m.formatVersion !== 2 ? ['Legacy source lacks versioned component guarantees'] : []), ...(m.type === 'git-only' ? ['No code payload or Python payload; depends on historical Git objects'] : [])],
        // Separate import receipt, intentionally NOT registered in old manifest or directly restorable.
        restorable: false };
      await atomicJson(path.join(dir, 'receipt.json'), receipt); return receipt;
    }); } finally { busy = false; }
  }
  async function list() {
    await safePath(store); if (!await exists(store)) return [];
    const result: { id: string; state: 'complete' | 'pending'; receipt?: LegacyImportReceipt; error?: string }[] = [];
    for (const id of await boundedEntries(store, 10000)) {
      if (!/^import_[a-f0-9-]{36}$/.test(id)) throw Error('Unexpected import storage entry');
      try {
        const dir = path.join(store, id), r = await readBoundedJson(path.join(dir, 'receipt.json'), 16 * 1024 * 1024) as LegacyImportReceipt;
        if (r.schema !== 1 || r.id !== id || r.state !== 'complete' || r.environmentId !== identity || r.targetRoot !== root || r.userConfirmed !== true || r.restorable !== false || !/^[a-f0-9]{64}$/.test(r.contentHash) || (await snapshotDigest(path.join(dir, 'payload'))).hash !== r.contentHash || await sha(path.join(dir, 'original-manifest.json')) !== r.sourceManifestSha256) throw Error('Imported receipt/content corrupt or foreign');
        result.push({ id, state: 'complete', receipt: r });
      } catch (e) { result.push({ id, state: 'pending', error: String(e) }); }
    }
    return result;
  }
  return { importBackup, list };
}
