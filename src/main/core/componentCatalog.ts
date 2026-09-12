import { createHash } from 'node:crypto';
import { boundedJson, record, field, isoDate, publicHttps, resourceSource } from './resourcePolicy.js';
import type { MirrorConfig, ResourceSource } from './resourcePolicy.js';
export interface ComponentEnvironment { python: string; torch: string; cuda: string; platform: string; arch: string; gpuArch: string }
export interface ComponentWheel { id: string; component: string; version: string; wheelUrl: string; sha256: string; sourceUrl: string; verifiedAt: string; license: string; licenseSource: string; compatibility: ComponentEnvironment[] }
export interface ReviewedManifest { schemaVersion: 1; wheels: ComponentWheel[] }
export const BUILTIN_COMPONENTS: readonly ComponentWheel[] = Object.freeze([]);
const dimensions = ['python', 'torch', 'cuda', 'platform', 'arch', 'gpuArch'] as const;
function environment(raw: unknown): ComponentEnvironment {
  const r = record(raw); const result = {} as ComponentEnvironment;
  for (const k of dimensions) {
    const v = field(r[k], 128);
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(v) || /^(unknown|any|latest)$/i.test(v)) throw new Error(`Unknown or non-exact compatibility: ${k}`);
    result[k] = v;
  }
  return result;
}
export function importReviewedManifest(text: string, approval: { userReviewed: boolean; now?: Date }): ReviewedManifest {
  if (approval.userReviewed !== true) throw new Error('Local manifest requires explicit review');
  const root = record(boundedJson(text, 1024 * 1024));
  if (root.schemaVersion !== 1 || !Array.isArray(root.wheels) || root.wheels.length > 1000) throw new Error('Invalid component manifest');
  const ids = new Set<string>();
  const wheels = root.wheels.map((raw: unknown): ComponentWheel => {
    const r = record(raw); const id = field(r.id, 128), component = field(r.component, 128), version = field(r.version, 128);
    if (![id, component, version].every(s => /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(s)) || ids.has(id)) throw new Error('Invalid or duplicate component identity');
    ids.add(id);
    const wheelUrl = publicHttps(field(r.wheelUrl));
    if (!new URL(wheelUrl).pathname.endsWith('.whl')) throw new Error('Only wheels may be previewed');
    const sha256 = field(r.sha256, 64).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Wheel SHA256 required');
    const verifiedAt = isoDate(r.verifiedAt);
    if (Date.parse(verifiedAt) > (approval.now ?? new Date()).getTime()) throw new Error('Future verification date');
    if (!Array.isArray(r.compatibility) || !r.compatibility.length || r.compatibility.length > 1000) throw new Error('Explicit compatibility matrix required');
    return { id, component, version, wheelUrl, sha256, verifiedAt, sourceUrl: publicHttps(field(r.sourceUrl)), license: field(r.license, 256), licenseSource: publicHttps(field(r.licenseSource)), compatibility: r.compatibility.map(environment) };
  });
  return { schemaVersion: 1, wheels };
}
export interface ComponentPreview { wheel: ComponentWheel; environment: ComponentEnvironment; source: ResourceSource; requiredSnapshot: 'python-directory'; requiresConfirmation: true; noDependencies: true; warnings: string[] }
export interface SnapshotReceipt { id: string; environmentId: string; scope: 'python-directory'; verified: true; durable: true }
export interface ComponentTransaction {
  snapshot(scope: 'python-directory'): Promise<SnapshotReceipt>;
  installWheel(plan: ComponentPreview, receipt: SnapshotReceipt): Promise<void>;
}
/** Adapter owns locking, stopped-process checks, durable pending, rollback and crash recovery. */
export interface SafeComponentExecutor {
  run<T>(request: { environmentId: string; requiredSnapshot: 'python-directory'; operation: 'env-component' }, body: (transaction: ComponentTransaction) => Promise<T>): Promise<T>;
}
export function verifyWheelHash(bytes: Uint8Array, expected: string): boolean {
  return /^[a-f0-9]{64}$/i.test(expected) && createHash('sha256').update(bytes).digest('hex') === expected.toLowerCase();
}
export function createComponentCatalogService(manifestText: string, approval: { userReviewed: boolean; now?: Date }, executor?: SafeComponentExecutor) {
  // Private validated copy; callers cannot modify the approved manifest through a preview.
  const catalog = importReviewedManifest(manifestText, approval);
  const issued = new WeakSet<object>();
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v));
  function preview(id: string, current: ComponentEnvironment, mirror?: MirrorConfig): ComponentPreview {
    const env = environment(current);
    const wheel = catalog.wheels.find(w => w.id === id);
    if (!wheel || !wheel.compatibility.some(row => dimensions.every(k => row[k] === env[k]))) throw new Error('No reviewed exact compatibility match');
    const plan: ComponentPreview = { wheel: copy(wheel), environment: env, source: resourceSource(wheel.wheelUrl, mirror), requiredSnapshot: 'python-directory', requiresConfirmation: true, noDependencies: true, warnings: ['Locally reviewed data is not an upstream trust guarantee', 'Executor must verify wheel hash and package/version/tags before mutation; no dependency resolution', ...(wheel.component.toLowerCase() === 'torch' ? ['Torch replaces the runtime: full Python directory snapshot is mandatory'] : [])] };
    function freeze(obj: any): void { Object.values(obj).forEach(v => { if (v && typeof v === 'object') freeze(v); }); Object.freeze(obj); }
    freeze(plan); issued.add(plan); return plan;
  }
  return {
    list: () => copy(catalog.wheels), preview,
    async install(plan: ComponentPreview, confirmation: { confirmed: boolean; environmentId: string; current: ComponentEnvironment }): Promise<void> {
      if (!executor || !issued.has(plan) || confirmation.confirmed !== true) throw new Error('Executor and issued explicit preview confirmation required');
      const environmentId = field(confirmation.environmentId, 256), current = environment(confirmation.current);
      if (!dimensions.every(k => current[k] === plan.environment[k])) throw new Error('Environment changed since preview');
      issued.delete(plan); // single-use, including failed attempts
      await executor.run({ environmentId, requiredSnapshot: 'python-directory', operation: 'env-component' }, async tx => {
        const receipt = await tx.snapshot('python-directory');
        if (!receipt || !receipt.id || receipt.environmentId !== environmentId || receipt.scope !== 'python-directory' || receipt.verified !== true || receipt.durable !== true) throw new Error('Verified durable snapshot required before mutation');
        await tx.installWheel(plan, Object.freeze({ ...receipt }));
      });
    }
  };
}
