export interface WorkflowMapping { repoUrl: string; title: string; nodeTypes: string[] }
export interface WorkflowCache { schema: 1; source: string; updatedAt: string; entries: WorkflowMapping[] }
export interface WorkflowAnalysis { format: 'ui' | 'api'; nodeTypes: string[]; modelReferences: { node: string; input: string; value: string }[]; registeredKnown: boolean; missingNodes: string[]; unverifiedNodes: string[]; unknownNodes: string[]; groups: { repoUrl: string; title: string; nodes: string[]; installed: boolean; ambiguous: boolean }[]; warnings: string[]; cache?: { source: string; updatedAt: string; stale: boolean }; runnable: 'unverified' }
function object(v: unknown): v is Record<string, unknown> { return !!v && typeof v === 'object' && !Array.isArray(v); }
export function validateWorkflowCache(value: unknown): WorkflowCache {
  if (!object(value) || value.schema !== 1 || typeof value.source !== 'string' || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt)) || !Array.isArray(value.entries) || value.entries.length > 30000) throw new Error('Invalid workflow mapping cache');
  const entries = value.entries.map(entry => {
    if (!object(entry) || typeof entry.repoUrl !== 'string' || typeof entry.title !== 'string' || !Array.isArray(entry.nodeTypes) || entry.nodeTypes.length > 20000 || !entry.nodeTypes.every(n => typeof n === 'string' && n.length > 0 && n.length <= 512)) throw new Error('Invalid mapping entry');
    const url = new URL(entry.repoUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Unsafe mapping repository URL');
    return { repoUrl: url.href, title: entry.title.slice(0, 512), nodeTypes: [...new Set(entry.nodeTypes as string[])] };
  });
  return { schema: 1, source: value.source, updatedAt: value.updatedAt, entries };
}
export function analyzeWorkflow(text: string, options: { cache?: WorkflowCache; registeredNodeTypes?: string[]; installedRepoUrls?: string[]; now?: number } = {}): WorkflowAnalysis {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 10 * 1024 * 1024) throw new Error('Workflow exceeds 10 MiB limit');
  const value: unknown = JSON.parse(text);
  if (!object(value)) throw new Error('Workflow must be a JSON object');
  const format = Array.isArray(value.nodes) ? 'ui' : 'api';
  const entries = format === 'ui' ? value.nodes as unknown[] : Object.entries(value).filter(([id]) => /^\d+$/.test(id)).map(([, node]) => node);
  if (!entries.length || entries.length > 20000) throw new Error('Workflow has no supported nodes or exceeds node limit');
  const types = new Set<string>(), modelReferences: WorkflowAnalysis['modelReferences'] = [];
  for (const entry of entries) {
    if (!object(entry)) throw new Error('Malformed workflow node');
    const type = entry[format === 'ui' ? 'type' : 'class_type'];
    if (typeof type !== 'string' || !type || type.length > 512) throw new Error('Malformed workflow node type');
    // UI-only reroutes/notes are not Python registrations.
    if (format === 'ui' && ['Reroute', 'Note', 'PrimitiveNode'].includes(type)) continue;
    types.add(type);
    if (object(entry.inputs)) for (const [input, item] of Object.entries(entry.inputs)) {
      if (/^(ckpt_name|vae_name|lora_name|control_net_name|unet_name|clip_name|model_name)$/.test(input) && typeof item === 'string') modelReferences.push({ node: type, input, value: item });
    }
  }
  const nodeTypes = [...types].sort(), registeredKnown = options.registeredNodeTypes !== undefined;
  const registered = new Set(options.registeredNodeTypes || []), needed = nodeTypes.filter(n => !registered.has(n));
  const cache = options.cache ? validateWorkflowCache(options.cache) : undefined;
  const normalize = (url: string) => url.replace(/\.git\/?$/, '').replace(/\/$/, '');
  const installed = new Set((options.installedRepoUrls || []).map(normalize));
  const groups: WorkflowAnalysis['groups'] = [], unknownNodes: string[] = [];
  for (const name of needed) {
    const candidates = (cache?.entries || []).filter(e => e.nodeTypes.includes(name));
    if (!candidates.length) unknownNodes.push(name);
    for (const candidate of candidates) {
      let group = groups.find(g => g.repoUrl === candidate.repoUrl);
      if (!group) { group = { repoUrl: candidate.repoUrl, title: candidate.title, nodes: [], installed: installed.has(normalize(candidate.repoUrl)), ambiguous: false }; groups.push(group); }
      group.nodes.push(name); group.ambiguous ||= candidates.length > 1;
    }
  }
  return { format, nodeTypes, modelReferences, registeredKnown, missingNodes: registeredKnown ? needed : [], unverifiedNodes: registeredKnown ? [] : needed, unknownNodes, groups, warnings: ['Analysis never starts ComfyUI, installs packages, or executes node code.', 'Repository mappings are suggestions, not compatibility guarantees.', 'Model references are literal hints only; dynamic inputs and UI widgets are not resolved.', ...(registeredKnown ? ['Registration inventory was supplied by caller; it may be stale.'] : ['No registration inventory supplied: missing status is unverified.'])], cache: cache ? { source: cache.source, updatedAt: cache.updatedAt, stale: (options.now ?? Date.now()) - Date.parse(cache.updatedAt) > 7 * 86400000 } : undefined, runnable: 'unverified' };
}
// Persistence is injected so the catalog can own its storage/identity and download policy.
export function createWorkflowService(deps: { loadCache(): Promise<unknown | null>; saveCache(cache: WorkflowCache): Promise<void>; installedRepoUrls?(): Promise<string[]>; registeredNodeTypes?(): Promise<string[] | undefined> }) {
  return {
    async importCache(value: unknown) { const cache = validateWorkflowCache(value); await deps.saveCache(cache); return { entries: cache.entries.length, source: cache.source, updatedAt: cache.updatedAt }; },
    async analyze(text: string) {
      const cached = await deps.loadCache();
      return analyzeWorkflow(text, { cache: cached === null ? undefined : validateWorkflowCache(cached), installedRepoUrls: await deps.installedRepoUrls?.(), registeredNodeTypes: await deps.registeredNodeTypes?.() });
    }
  };
}
