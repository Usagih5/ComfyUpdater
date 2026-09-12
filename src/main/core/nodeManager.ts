import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { safeName, safePath, contained, exists, treeDigest, copyTree, atomicJson, assertSameVolume, readBoundedJson, boundedEntries } from './nodeSafety.js';

export interface NodeInfo { name: string; path: string; enabled: boolean; kind: 'directory' | 'file'; source: string; version: string; hasRequirements: boolean; hasInstallScript: boolean; bytes: number; fingerprint: string }
export type NodeAction = 'enable' | 'disable' | 'uninstall' | 'install' | 'update';
export interface NodeRequest { action: NodeAction; name: string; source?: string; revision?: string; dependencies?: boolean }
export interface NodePreview { id: string; request: NodeRequest; node?: NodeInfo; environmentId: string; warnings: string[]; commands: string[] }
export interface NodeRecord { schema: 1; id: string; environmentId: string; root: string; request: NodeRequest; beforeEnabled: boolean; beforeHash?: string; afterHash?: string; stage: 'prepared' | 'mutating' | 'dependencies' | 'done' | 'restoring' | 'restored'; python: 'untouched' | 'pending' | 'best-effort' | 'failed'; error?: string; createdAt: string }
export interface NodeCommand { tool: 'git' | 'python'; args: string[]; cwd: string }
export interface NodeDependencies {
  environmentId: string; environmentRoot: string; customNodesDir: string; managedDir: string;
  // Must acquire the SAME lock as launch/update/restore, and recheck that ComfyUI is stopped.
  withExclusive<T>(work: () => Promise<T>): Promise<T>;
  assertStopped(): Promise<void>;
  confirm(preview: NodePreview): Promise<boolean>;
  execute?(command: NodeCommand): Promise<{ stdout: string }>;
  python?: { snapshot(): Promise<string>; restore(snapshot: string): Promise<void> };
}
function sourceUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !url.hostname || /[\s\x00-\x1f]/.test(value)) throw new Error('Only credential-free HTTPS repository URLs are supported');
  return url.href;
}
function revision(value: string): string {
  if (!/^[0-9a-f]{40}$/i.test(value)) throw new Error('An explicit 40-character commit is required');
  return value;
}

export function createNodeManagementService(d: NodeDependencies) {
  const root = path.resolve(d.environmentRoot), nodes = path.resolve(d.customNodesDir), store = path.resolve(d.managedDir);
  if (!d.environmentId || !contained(root, nodes) || nodes === root || contained(root, store) || contained(store, root)) throw new Error('Managed node storage must be outside and disjoint from the environment');
  const disabled = path.join(store, 'disabled'), operations = path.join(store, 'operations');
  let busy = false;
  const previews = new Map<string, NodePreview>();
  async function init() {
    for (const p of [root, nodes, store, disabled, operations]) await safePath(p);
    if (!(await fs.lstat(nodes)).isDirectory()) throw new Error('custom_nodes must already exist');
    await assertSameVolume([nodes, store, disabled, operations]);
    await fs.mkdir(operations, { recursive: true }); await fs.mkdir(disabled, { recursive: true });
    await assertSameVolume([nodes, store, disabled, operations]);
    const identity = path.join(store, 'identity.json'); await safePath(identity);
    if (await exists(identity)) {
      const value = await readBoundedJson(identity, 16 * 1024);
      if (value.environmentId !== d.environmentId || value.root !== root || value.nodes !== nodes) throw new Error('Node storage belongs to a different environment');
    } else await fs.writeFile(identity, JSON.stringify({ environmentId: d.environmentId, root, nodes }), { flag: 'wx' });
  }
  async function exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (busy) throw new Error('A node operation is already running'); busy = true;
    try { return await d.withExclusive(async () => { await init(); await d.assertStopped(); return work(); }); } finally { busy = false; }
  }
  const location = (name: string, enabled: boolean) => path.join(enabled ? nodes : disabled, safeName(name));
  async function inspect(name: string, enabled: boolean): Promise<NodeInfo> {
    const p = location(name, enabled), digest = await treeDigest(p), st = await fs.lstat(p);
    let source = '', version = '';
    const git = path.join(p, '.git');
    if (st.isDirectory() && await exists(git) && (await fs.lstat(git)).isDirectory()) {
      const config = path.join(git, 'config'), head = path.join(git, 'HEAD');
      if (await exists(config)) {
        const text = await fs.readFile(config, 'utf8');
        const origin = text.match(/\[remote "origin"\]([^\[]*)/);
        source = origin?.[1].match(/^\s*url\s*=\s*(.+)$/m)?.[1]?.trim() || '';
      }
      if (await exists(head)) {
        const text = (await fs.readFile(head, 'utf8')).trim();
        if (/^[0-9a-f]{40}$/i.test(text)) version = text;
        else if (/^ref: refs\/[\w./-]+$/.test(text)) {
          const ref = path.resolve(git, text.slice(5));
          if (contained(git, ref) && await exists(ref)) version = (await fs.readFile(ref, 'utf8')).trim();
          else if (await exists(path.join(git, 'packed-refs'))) version = (await fs.readFile(path.join(git, 'packed-refs'), 'utf8')).split('\n').find(l => l.endsWith(' ' + text.slice(5)))?.split(' ')[0] || '';
        }
      }
    }
    return { name, path: p, enabled, kind: st.isDirectory() ? 'directory' : 'file', source, version, hasRequirements: st.isDirectory() && await exists(path.join(p, 'requirements.txt')), hasInstallScript: st.isDirectory() && await exists(path.join(p, 'install.py')), bytes: digest.bytes, fingerprint: digest.hash };
  }
  async function list() {
    await init(); const items: NodeInfo[] = [], warnings: string[] = [];
    for (const [base, enabled] of [[nodes, true], [disabled, false]] as const) {
      for (const name of (await fs.readdir(base)).sort()) {
        if (name.startsWith('.') || name === '__pycache__') continue;
        try {
          const st = await fs.lstat(path.join(base, name));
          if (st.isSymbolicLink()) throw new Error('Links are not supported');
          if (!st.isDirectory() && !name.endsWith('.py')) continue;
          items.push(await inspect(name, enabled));
        } catch (e) { warnings.push(name + ': ' + String(e)); }
      }
    }
    return { items, warnings };
  }
  async function records(): Promise<NodeRecord[]> {
    await init(); const result: NodeRecord[] = [];
    for (const id of await boundedEntries(operations, 1000)) {
      if (!/^[0-9a-f-]{36}$/.test(id)) continue;
      const file = path.join(operations, id, 'record.json'); await safePath(file);
      if (!await exists(file)) continue;
      const r = await readBoundedJson(file, 64 * 1024) as NodeRecord;
      if (r.schema !== 1 || r.id !== id || r.environmentId !== d.environmentId || r.root !== root || !['enable','disable','uninstall','install','update'].includes(r.request?.action) || !['prepared','mutating','dependencies','done','restoring','restored'].includes(r.stage)) throw new Error('Invalid operation record');
      if (typeof r.beforeEnabled !== 'boolean' || !['untouched','pending','best-effort','failed'].includes(r.python) || (r.beforeHash !== undefined && !/^[0-9a-f]{64}$/.test(r.beforeHash))) throw new Error('Invalid recovery metadata');
      safeName(r.request.name); result.push(r);
    }
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  const recordDir = (r: NodeRecord) => path.join(operations, r.id);
  const save = (r: NodeRecord) => atomicJson(path.join(recordDir(r), 'record.json'), r);
  async function pending() { return (await records()).filter(r => !['done', 'restored'].includes(r.stage)); }
  async function preview(input: NodeRequest): Promise<NodePreview> {
    await init(); const request = { ...input }; safeName(request.name);
    if (!['enable','disable','uninstall','install','update'].includes(request.action)) throw new Error('Unsupported action');
    const all = await list(), matches = all.items.filter(n => n.name.toLowerCase() === request.name.toLowerCase());
    let node: NodeInfo | undefined;
    if (request.action === 'install') {
      if (matches.length || await exists(location(request.name, true)) || await exists(location(request.name, false))) throw new Error('Node already exists');
      request.source = sourceUrl(request.source || ''); request.revision = revision(request.revision || '');
    } else {
      if (matches.length !== 1) throw new Error('Node missing, unsafe, or ambiguous'); node = matches[0]; request.name = node.name;
      if ((request.action === 'enable' && node.enabled) || (request.action === 'disable' && !node.enabled)) throw new Error('Node already has requested state');
      if (request.action === 'update') { if (node.kind !== 'directory' || !node.source) throw new Error('Only HTTPS Git directory updates are supported'); request.source = sourceUrl(node.source); request.revision = revision(request.revision || ''); }
    }
    if (request.dependencies && (!d.python || !d.execute)) throw new Error('Python snapshot/restore adapter unavailable');
    const p: NodePreview = { id: randomUUID(), request, node, environmentId: d.environmentId, warnings: ['All mutations require ComfyUI stopped.', 'Disable moves code outside the environment; Python dependencies remain shared.', 'Recovery preserves displaced current files in operation storage; snapshots do not include models or Python.', ...(request.dependencies ? ['Third-party requirements may execute arbitrary build code. pip restore is best-effort and does not remove added packages.'] : []), 'install.py is never executed.'], commands: ['install','update'].includes(request.action) ? [`git: fetch HTTPS repository and checkout exact commit ${request.revision}`, ...(request.dependencies ? ['python -m pip install -r requirements.txt (if present)'] : [])] : [`${request.action}: local snapshot and rename`] };
    if (previews.size >= 50) previews.clear(); previews.set(p.id, structuredClone(p)); return p;
  }
  async function command(tool: NodeCommand['tool'], args: string[], cwd: string) {
    if (!d.execute) throw new Error('Command executor not configured'); await safePath(cwd); return d.execute({ tool, args, cwd });
  }
  async function restoreInternal(r: NodeRecord) {
    const op = recordDir(r), before = path.join(op, 'before'), displaced = path.join(op, 'displaced');
    if (r.beforeHash && (!await exists(before) || (await treeDigest(before)).hash !== r.beforeHash)) throw new Error('Snapshot missing or corrupt');
    r.stage = 'restoring'; await save(r);
    const original = location(r.request.name, r.beforeEnabled), other = location(r.request.name, !r.beforeEnabled);
    // Never delete current user content. Move it aside, including partial installs.
    for (const [index, current] of [original, other].entries()) if (await exists(current)) {
      await treeDigest(current);
      if (r.beforeHash && (await treeDigest(current)).hash === r.beforeHash && current === original) continue;
      await fs.mkdir(displaced, { recursive: true });
      await fs.rename(current, path.join(displaced, `${index}-${randomUUID()}-${r.request.name}`));
    }
    if (r.beforeHash && !await exists(original)) {
      const staging = path.join(op, 'restore-' + randomUUID()); await copyTree(before, staging); await fs.rename(staging, original);
    }
    if (r.python !== 'untouched') {
      if (!d.python) { r.python = 'failed'; await save(r); throw new Error('Python restore adapter unavailable'); }
      const freeze = path.join(op, 'pip-freeze.txt'); await safePath(freeze);
      try { await d.python.restore(await fs.readFile(freeze, 'utf8')); r.python = 'best-effort'; }
      catch (e) { r.python = 'failed'; r.error = String(e); await save(r); throw e; }
    }
    r.stage = 'restored'; await save(r); return r;
  }
  async function apply(id: string): Promise<NodeRecord> {
    return exclusive(async () => {
      const p = previews.get(id); previews.delete(id); if (!p) throw new Error('Preview expired');
      if ((await pending()).length) throw new Error('Recover pending operation first');
      if (!await d.confirm(structuredClone(p))) throw new Error('Operation cancelled');
      await d.assertStopped();
      const req = p.request, target = location(req.name, p.node?.enabled ?? true);
      if (p.node) { if ((await treeDigest(target)).hash !== p.node.fingerprint) throw new Error('Node changed since preview'); }
      else if (await exists(target) || await exists(location(req.name, false))) throw new Error('Install target appeared');
      if (await exists(location(req.name, !(p.node?.enabled ?? true)))) throw new Error('Conflicting enabled/disabled node');
      const r: NodeRecord = { schema: 1, id: randomUUID(), environmentId: d.environmentId, root, request: req, beforeEnabled: p.node?.enabled ?? true, stage: 'prepared', python: 'untouched', createdAt: new Date().toISOString() };
      await fs.mkdir(recordDir(r));
      if (p.node) r.beforeHash = await copyTree(target, path.join(recordDir(r), 'before'));
      await save(r);
      try {
        if (req.dependencies) await fs.writeFile(path.join(recordDir(r), 'pip-freeze.txt'), await d.python!.snapshot(), { flag: 'wx' });
        r.stage = 'mutating'; await save(r);
        if (req.action === 'disable' || req.action === 'enable') await fs.rename(target, location(req.name, req.action === 'enable'));
        else if (req.action === 'uninstall') await fs.rename(target, path.join(recordDir(r), 'removed'));
        else {
          const stage = path.join(recordDir(r), 'candidate');
          if (req.action === 'update') {
            const configPath = path.join(target, '.git', 'config');
            await safePath(configPath);
            const config = await fs.readFile(configPath, 'utf8');
            if (/^\s*\[\s*(include|includeIf|filter|credential|submodule|extensions)\b/im.test(config) || /^\s*(worktree|fsmonitor|sshCommand)\s*=/im.test(config) || await exists(path.join(target, '.git', 'objects', 'info', 'alternates')) || await exists(path.join(target, '.git', 'commondir'))) throw new Error('Repository configuration requires manual review');
            await copyTree(target, stage);
            const status = await command('git', ['--no-optional-locks','-c','core.hooksPath=','-c','core.fsmonitor=false','status','--porcelain=v1','--untracked-files=all','--ignored'], stage);
            if (status.stdout.trim()) throw new Error('Local modifications present; update refused');
            // Fetching into a fresh clone avoids existing repository hooks/config/includes/filters.
            await fs.rename(stage, path.join(recordDir(r), 'checked-copy'));
          }
          await fs.mkdir(stage);
          await command('git', ['init', '--template=', stage], recordDir(r));
          await command('git', ['-c','core.hooksPath=','-c','protocol.file.allow=never','fetch','--no-tags','--',req.source!,req.revision!], stage);
          await command('git', ['-c','core.hooksPath=','checkout','--detach',req.revision!], stage);
          await command('git', ['remote','add','origin',req.source!], stage);
          await treeDigest(stage);
          if (req.action === 'update') {
            revision(p.node!.version);
            await command('git', ['merge-base','--is-ancestor',p.node!.version,req.revision!], stage);
            if ((await treeDigest(target)).hash !== r.beforeHash) throw new Error('Node changed during fetch');
            await fs.rename(target, path.join(recordDir(r), 'removed'));
          }
          await fs.rename(stage, target); r.afterHash = (await treeDigest(target)).hash; await save(r);
          const requirements = path.join(target, 'requirements.txt');
          if (req.dependencies && await exists(requirements)) {
            await treeDigest(target); r.stage = 'dependencies'; r.python = 'pending'; await save(r);
            await command('python', ['-m','pip','install','-r',requirements], target);
          }
        }
        const final = req.action === 'enable' || req.action === 'disable' ? location(req.name, req.action === 'enable') : target;
        if (await exists(final)) r.afterHash = (await treeDigest(final)).hash;
        r.stage = 'done'; await save(r); return r;
      } catch (e) {
        r.error = String(e); await save(r);
        try { await restoreInternal(r); } catch (recovery) { r.error += '; recovery: ' + String(recovery); await save(r); }
        throw new Error(`Node operation failed (${r.stage}; Python ${r.python}): ${r.error}`);
      }
    });
  }
  async function restore(id: string) {
    return exclusive(async () => {
      const r = (await records()).find(r => r.id === id); if (!r) throw new Error('Unknown recovery record');
      if (r.stage === 'restored') return r;
      if (!await d.confirm({ id, request: r.request, environmentId: d.environmentId, commands: ['Restore node snapshot; preserve displaced files in managed storage'], warnings: ['Python restore is only best-effort; added packages are not removed.', 'Current node files are moved aside, never overwritten.'] })) throw new Error('Recovery cancelled');
      return restoreInternal(r);
    });
  }
  async function jointMetadata() {
    const inventory = await list();
    return { schema: 1, environmentId: d.environmentId, root, createdAt: new Date().toISOString(), nodes: inventory.items, warnings: inventory.warnings, scope: 'inventory-only', restorable: false, excludes: ['node file contents', 'Python', 'models', 'inputs', 'outputs'] };
  }
  return { list, preview, apply, records, pending, restore, jointMetadata };
}
