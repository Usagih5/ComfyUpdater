import { open, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { safePath } from './nodeSafety.js';
import { createExtensionCatalogService, MANAGER_CATALOG_URL } from './extensionCatalog.js';
import type { CatalogCache } from './extensionCatalog.js';
import { createExtensionNodeCatalogService, NODE_MAP_URL } from './extensionNodeCatalog.js';
import { createWorkflowService } from './workflows.js';
import { resourceSource } from './resourcePolicy.js';
import type { MetadataTransport, MirrorConfig } from './resourcePolicy.js';

// Construction performs no I/O. The composition root owns/creates the storage directory.
export function createPersistentCatalogCache(file: string, maxBytes = 17 * 1024 * 1024): CatalogCache {
  if (!isAbsolute(file)) throw new Error('Catalog cache requires an absolute main-process path');
  let writing = false;
  return {
    async read() {
      await safePath(file);
      let handle;
      try { handle = await open(file, 'r'); }
      catch (error: any) { if (error.code === 'ENOENT') return null; throw error; }
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error('Unsafe or oversized catalog cache');
        const buffer = Buffer.alloc(Math.min(stat.size + 1, maxBytes + 1));
        let size = 0;
        while (size < buffer.length) {
          const result = await handle.read(buffer, size, buffer.length - size, null);
          if (!result.bytesRead) break;
          size += result.bytesRead;
        }
        if (size > stat.size || size > maxBytes) throw new Error('Catalog cache changed during read');
        return buffer.subarray(0, size).toString('utf8');
      } finally { await handle.close(); }
    },
    async write(text) {
      if (typeof text !== 'string' || Buffer.byteLength(text) > maxBytes) throw new Error('Oversized catalog cache');
      if (writing) throw new Error('Catalog cache write already running');
      writing = true;
      const temporary = join(dirname(file), `.catalog-${randomUUID()}.tmp`);
      let created = false;
      try {
        await safePath(file); await safePath(temporary);
        const handle = await open(temporary, 'wx', 0o600); created = true;
        try { await handle.writeFile(text, 'utf8'); await handle.sync(); } finally { await handle.close(); }
        await safePath(file); await rename(temporary, file); created = false;
      } finally { if (created) await unlink(temporary).catch(() => {}); writing = false; }
    },
  };
}

export interface ResourceIntegrationOptions {
  mode: 'production' | 'isolated';
  cacheDirectory: string;
  confirmRefresh(sources: readonly string[]): Promise<boolean>;
  transport?: MetadataTransport;
  installedRepoUrls?(): Promise<string[]>;
}

export function createResourceIntegration(options: ResourceIntegrationOptions) {
  // Explicit override is mandatory even when callers accidentally omit the fixture transport.
  const transport: MetadataTransport | undefined = options.mode === 'isolated'
    ? options.transport ?? (async () => { throw new Error('ISOLATED: metadata network denied'); })
    : options.transport;
  const mirrorCache = createPersistentCatalogCache(join(options.cacheDirectory, 'mirror.json'), 16384);
  async function mirror(): Promise<MirrorConfig | undefined> { const text = await mirrorCache.read(); if (!text) return undefined; const value = JSON.parse(text); resourceSource(MANAGER_CATALOG_URL, value); return value; }
  async function services() { const selected = await mirror(); const suffix = selected?.enabled ? '-mirror' : ''; return { extensions: createExtensionCatalogService({ cache: createPersistentCatalogCache(join(options.cacheDirectory, 'extensions'+suffix+'.json')), transport, mirror: selected }), mapping: createExtensionNodeCatalogService({ cache: createPersistentCatalogCache(join(options.cacheDirectory, 'node-map'+suffix+'.json')), transport, mirror: selected }) }; }
  const workflows = createWorkflowService({
    async loadCache() {
      const { catalog } = await (await services()).mapping.load(false);
      return catalog ? { schema: 1, source: catalog.source.actualSource, updatedAt: catalog.updatedAt, entries: catalog.entries } : null;
    },
    async saveCache() { throw new Error('Workflow mappings are owned by the reviewed catalog source'); },
    installedRepoUrls: options.installedRepoUrls,
  });
  let refreshing = false;
  return {
    async getMirror() { const config = await mirror(); return { config: config ?? { enabled: false, userConfirmed: false, prefix: '', originalHosts: ['raw.githubusercontent.com'] }, sources: [resourceSource(MANAGER_CATALOG_URL, config), resourceSource(NODE_MAP_URL, config)] }; },
    async saveMirror(input: { enabled: boolean; prefix: string }) {
      if (refreshing || !input || typeof input.enabled !== 'boolean' || typeof input.prefix !== 'string') throw new Error('镜像配置无效或刷新进行中');
      const config: MirrorConfig = { enabled: input.enabled, prefix: input.prefix, userConfirmed: true, originalHosts: ['raw.githubusercontent.com'] };
      const sources = [resourceSource(MANAGER_CATALOG_URL, config), resourceSource(NODE_MAP_URL, config)];
      if (!await options.confirmRefresh(sources.map(s => `${s.originalSource} → ${s.actualSource}`))) throw new Error('镜像配置已取消');
      if (refreshing) throw new Error('刷新进行中'); await mirrorCache.write(JSON.stringify(config)); return { config, sources };
    },
    async load() { const { extensions, mapping } = await services(); return { extensions: await extensions.load(false), mapping: await mapping.load(false) }; },
    async search(query = '', category = '') {
      if (typeof query !== 'string' || query.length > 2048 || !['', 'git-plugin', 'metadata-only'].includes(category)) throw new Error('Invalid catalog search');
      const { extensions } = await services();
      const result = await extensions.load(false);
      return { ...result, items: result.catalog ? extensions.search(result.catalog, query, category, await options.installedRepoUrls?.() ?? []) : [] };
    },
    async refresh() {
      if (refreshing) throw new Error('Catalog refresh already running');
      refreshing = true;
      try {
        const selected = await mirror(); const { extensions, mapping } = await services();
        if (!await options.confirmRefresh([MANAGER_CATALOG_URL, NODE_MAP_URL].map(url => { const s = resourceSource(url, selected); return `${s.originalSource} → ${s.actualSource}`; }))) throw new Error('Catalog refresh cancelled');
        return { extensions: await extensions.load(true), mapping: await mapping.load(true) };
      } finally { refreshing = false; }
    },
    analyze: workflows.analyze,
  };
}
