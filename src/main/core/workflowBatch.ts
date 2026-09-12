import { randomUUID } from 'node:crypto';
import type { NodeRequest } from './nodeManager.js';

export interface BatchSelection { repoUrl: string; name: string; revision: string }
export function createWorkflowBatchService(d: {
  root(): string;
  analyze(text: string): Promise<{ groups: { repoUrl: string }[] }>;
  preview(request: NodeRequest): Promise<{ id: string }>;
  apply(id: string): Promise<unknown>;
  confirm(detail: string): Promise<boolean>;
}) {
  let active: { id: string; root: string; cancelled: boolean; running: boolean; results: { name: string; status: 'installed'|'failed'|'cancelled'; error?: string }[] } | null = null;
  return {
    state: async () => active ? structuredClone(active) : null,
    cancel: async () => { if (active?.running) active.cancelled = true; return { message: '取消会在当前节点事务结束后生效，不中断快照/恢复' }; },
    async install(text: string, selections: BatchSelection[]) {
      if (active?.running) throw new Error('工作流批次正在进行');
      if (!Array.isArray(selections) || !selections.length || selections.length > 50) throw new Error('请选择1–50项候选');
      const analysis = await d.analyze(text), candidates = new Set(analysis.groups.map(g => g.repoUrl));
      const seen = new Set<string>();
      for (const item of selections) {
        if (!candidates.has(item.repoUrl) || !/^[a-f0-9]{40}$/i.test(item.revision) || typeof item.name !== 'string' || !item.name || seen.has(item.name.toLowerCase())) throw new Error('候选、明确commit或唯一目录名无效；未知节点不自动安装');
        seen.add(item.name.toLowerCase());
      }
      // Own immutable server copy, never consume renderer changes after confirmation.
      const plan = structuredClone(selections);
      const batch = { id: randomUUID(), root: d.root(), cancelled: false, running: true, results: [] as NonNullable<typeof active>['results'] }; active = batch;
      try {
        if (!await d.confirm(JSON.stringify(plan, null, 2))) throw new Error('批量安装已取消');
        for (const item of plan) {
          if (batch.cancelled || d.root() !== batch.root) { batch.results.push({ name: item.name, status: 'cancelled' }); break; }
          try {
            const preview = await d.preview({ action: 'install', name: item.name, source: item.repoUrl, revision: item.revision, dependencies: false });
            if (batch.cancelled || d.root() !== batch.root) { batch.results.push({ name: item.name, status: 'cancelled' }); break; }
            await d.apply(preview.id);
            batch.results.push({ name: item.name, status: 'installed' });
          } catch (error) { batch.results.push({ name: item.name, status: 'failed', error: String(error) }); break; }
        }
        return structuredClone(batch.results);
      } finally { batch.running = false; }
    },
  };
}
