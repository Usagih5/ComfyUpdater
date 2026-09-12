import { boundedJson, record, field, isoDate, resourceSource, publicHttps, fetchPublicMetadata } from './resourcePolicy.js';
import type { MetadataTransport, MirrorConfig, ResourceSource } from './resourcePolicy.js';
import { normalizeRepo } from './extensionCatalog.js';
import type { CatalogCache } from './extensionCatalog.js';
export const NODE_MAP_URL = 'https://raw.githubusercontent.com/Comfy-Org/ComfyUI-Manager/main/extension-node-map.json';
const MAX_BYTES = 8 * 1024 * 1024;
export interface ExtensionNodeEntry { repoUrl: string; title: string; nodeTypes: string[] }
export interface ExtensionNodeCatalog { entries: ExtensionNodeEntry[]; source: ResourceSource; updatedAt: string; skippedSources: number; license: null }
export function parseExtensionNodeMap(text: string): { entries: ExtensionNodeEntry[]; skippedSources: number } {
  const root = record(boundedJson(text, MAX_BYTES));
  if (Object.keys(root).length > 20000) throw new Error('Node map entry limit');
  const entries: ExtensionNodeEntry[] = []; let skippedSources = 0, total = 0;
  for (const [source, value] of Object.entries(root)) {
    publicHttps(source);
    if (!Array.isArray(value) || value.length !== 2 || !Array.isArray(value[0]) || value[0].length > 20000) throw new Error('Invalid node map tuple');
    const meta = record(value[1]);
    const title = field(meta.title_aux ?? meta.title, 512);
    const nodeTypes = [...new Set<string>(value[0].map((v: unknown) => field(v, 512)))];
    total += nodeTypes.length; if (total > 200000) throw new Error('Node count limit');
    let repoUrl: string;
    try { repoUrl = normalizeRepo(source); } catch { skippedSources++; continue; }
    entries.push({ repoUrl, title, nodeTypes });
  }
  return { entries, skippedSources };
}
export function createExtensionNodeCatalogService(options: { cache: CatalogCache; transport?: MetadataTransport; mirror?: MirrorConfig; now?: () => Date }) {
  const source = resourceSource(NODE_MAP_URL, options.mirror), now = options.now ?? (() => new Date());
  return {
    async load(refresh = false): Promise<{ catalog: ExtensionNodeCatalog | null; status: 'fresh' | 'stale' | 'unavailable'; warnings: string[] }> {
      const warnings: string[] = []; let catalog: ExtensionNodeCatalog | null = null;
      try {
        const text = await options.cache.read();
        if (text) {
          const c = record(boundedJson(text, MAX_BYTES * 2 + 16384));
          if (c.schemaVersion !== 1 || c.originalSource !== source.originalSource || c.actualSource !== source.actualSource) throw new Error('Cache source/schema mismatch');
          const updatedAt = isoDate(c.updatedAt);
          if (Date.parse(updatedAt) > now().getTime()) throw new Error('Future cache');
          catalog = { ...parseExtensionNodeMap(c.payload), source: { ...source }, updatedAt, license: null };
        }
      } catch { warnings.push('Node map cache invalid or unreadable'); }
      if (refresh) try {
        const response = await (options.transport ?? fetchPublicMetadata)(source.actualSource, MAX_BYTES);
        if (publicHttps(response.actualSource) !== source.actualSource) throw new Error('Unexpected source');
        const parsed = parseExtensionNodeMap(response.text), updatedAt = now().toISOString();
        catalog = { ...parsed, source: { ...source }, updatedAt, license: null };
        try { await options.cache.write(JSON.stringify({ schemaVersion: 1, originalSource: source.originalSource, actualSource: source.actualSource, updatedAt, payload: response.text })); } catch { warnings.push('Node map cache write failed'); }
        return { catalog, status: 'fresh', warnings };
      } catch { warnings.push('Node map refresh failed'); }
      return { catalog, status: catalog ? 'stale' : 'unavailable', warnings };
    }
  };
}
