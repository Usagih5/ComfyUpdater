import { boundedJson, record, field, isoDate, publicHttps, resourceSource, fetchPublicMetadata } from './resourcePolicy.js';
import type { MirrorConfig, MetadataTransport, ResourceSource } from './resourcePolicy.js';
export const MANAGER_CATALOG_URL = 'https://raw.githubusercontent.com/Comfy-Org/ComfyUI-Manager/main/custom-node-list.json';
export const CATALOG_MAX_BYTES = 8 * 1024 * 1024;
export interface ExtensionEntry { title: string; author: string; description: string; reference: string; repoUrl: string | null; category: string; installType: string; license: string | null; licenseSource: string | null }
export interface ExtensionCatalog { entries: ExtensionEntry[]; source: ResourceSource; fetchedAt: string; license: null; licenseSource: null }
export function normalizeRepo(value: string): string {
  // SSH spelling is accepted for installed-origin identity only, never for network fetch.
  const input = value.replace(/^git@github\.com:/i, 'https://github.com/').replace(/^ssh:\/\/git@github\.com\//i, 'https://github.com/');
  const u = new URL(publicHttps(input));
  if (u.hostname !== 'github.com' || !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(u.pathname)) throw new Error('Unsupported repository identity');
  const path = u.pathname.replace(/\/$/, '').replace(/\.git$/i, '');
  if (path.split('/').some(p => p === '.' || p === '..') || path.endsWith('/')) throw new Error('Invalid repository');
  return 'https://github.com' + path.toLowerCase();
}
export function parseManagerCatalog(text: string): ExtensionEntry[] {
  const root = record(boundedJson(text, CATALOG_MAX_BYTES));
  if (!Array.isArray(root.custom_nodes) || root.custom_nodes.length > 20000) throw new Error('Invalid Manager custom_nodes');
  return root.custom_nodes.map((raw: unknown) => {
    const e = record(raw);
    const title = field(e.title, 512), author = field(e.author, 512), description = field(e.description, 32768);
    const reference = publicHttps(field(e.reference));
    const installType = field(e.install_type, 64);
    if (!Array.isArray(e.files) || !e.files.length || e.files.length > 100) throw new Error('Invalid Manager files');
    const files = e.files.map((f: unknown) => publicHttps(field(f)));
    let repoUrl: string | null = null;
    if (installType === 'git-clone' && files.length === 1) { try { repoUrl = normalizeRepo(files[0]); } catch { /* discoverable, not installable */ } }
    return { title, author, description, reference, repoUrl, installType, category: repoUrl ? 'git-plugin' : 'metadata-only', license: null, licenseSource: null };
  });
}
export interface CatalogCache { read(): Promise<string | null>; write(text: string): Promise<void> }
export interface CatalogResult { catalog: ExtensionCatalog | null; status: 'fresh' | 'stale' | 'unavailable'; warnings: string[] }
export function createExtensionCatalogService(options: { cache: CatalogCache; transport?: MetadataTransport; now?: () => Date; mirror?: MirrorConfig }) {
  const now = options.now ?? (() => new Date());
  const source = resourceSource(MANAGER_CATALOG_URL, options.mirror);
  function decode(text: string): ExtensionCatalog {
    const c = record(boundedJson(text, CATALOG_MAX_BYTES * 2 + 16384));
    if (c.schemaVersion !== 1 || c.originalSource !== source.originalSource || c.actualSource !== source.actualSource) throw new Error('Cache format/source mismatch');
    const fetchedAt = isoDate(c.fetchedAt);
    if (Date.parse(fetchedAt) > now().getTime()) throw new Error('Future cache date');
    return { entries: parseManagerCatalog(c.payload), source: { ...source }, fetchedAt, license: null, licenseSource: null };
  }
  return {
    async load(refresh = false): Promise<CatalogResult> {
      const warnings: string[] = []; let cached: ExtensionCatalog | null = null;
      try { const text = await options.cache.read(); if (text) cached = decode(text); } catch { warnings.push('Cache invalid or unreadable'); }
      if (!refresh) return { catalog: cached, status: cached ? 'stale' : 'unavailable', warnings };
      try {
        const response = await (options.transport ?? fetchPublicMetadata)(source.actualSource, CATALOG_MAX_BYTES);
        if (publicHttps(response.actualSource) !== source.actualSource) throw new Error('Unexpected actual source');
        const entries = parseManagerCatalog(response.text);
        const fetchedAt = now().toISOString();
        const catalog: ExtensionCatalog = { entries, source: { ...source }, fetchedAt, license: null, licenseSource: null };
        try { await options.cache.write(JSON.stringify({ schemaVersion: 1, originalSource: source.originalSource, actualSource: source.actualSource, fetchedAt, payload: response.text })); } catch { warnings.push('Cache write failed; fresh data is memory-only'); }
        return { catalog, status: 'fresh', warnings };
      } catch { warnings.push('Metadata refresh failed; no code downloaded or executed'); return { catalog: cached, status: cached ? 'stale' : 'unavailable', warnings }; }
    },
    search(catalog: ExtensionCatalog, query = '', category = '', installedOrigins: string[] = []) {
      const installed = new Set(installedOrigins.flatMap(s => { try { return [normalizeRepo(s)]; } catch { return []; } }));
      const q = query.toLowerCase().trim();
      return catalog.entries.filter(e => (!category || e.category === category) && `${e.title} ${e.author} ${e.description} ${e.repoUrl ?? ''}`.toLowerCase().includes(q)).map(e => ({ ...e, installed: !!e.repoUrl && installed.has(e.repoUrl) }));
    }
  };
}
