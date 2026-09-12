import * as nativeFs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { safePath, type WorkspaceFs } from './workspaces.js';
export const MODEL_KINDS = ['checkpoints', 'loras', 'vae', 'embeddings', 'controlnet', 'upscale_models', 'clip', 'clip_vision', 'diffusion_models', 'text_encoders', 'unet'] as const;
export interface ModelPathEntry { kind: string; directory: string }
export function createModelPathService(options: { fs?: WorkspaceFs } = {}) {
  const fs = options.fs ?? nativeFs;
  async function preview(entries: ModelPathEntry[]) {
    if (!entries.length || entries.length > 100) throw new Error('请指定 1–100 个模型目录');
    const checked: ModelPathEntry[] = [];
    for (const entry of entries) {
      if (!(MODEL_KINDS as readonly string[]).includes(entry.kind)) throw new Error('不支持的模型类别');
      const directory = await safePath(entry.directory, fs);
      if (!(await fs.lstat(directory)).isDirectory()) throw new Error('模型路径不是目录');
      if (checked.some(e => e.kind === entry.kind && e.directory === directory)) throw new Error('重复路径');
      checked.push({ kind: entry.kind, directory });
    }
    // JSON quoted scalar is valid YAML and safely escapes colon, #, quotes and backslashes.
    const content = '# ComfyUpdater managed export; original extra_model_paths.yaml is untouched.\n' + checked.map((e, i) => `comfyupdater_${i}:\n  ${e.kind}: ${JSON.stringify(e.directory)}\n`).join('');
    return { entries: checked, content, sha256: createHash('sha256').update(content).digest('hex'), strategy: 'separate-export' as const };
  }
  async function exportConfig(entries: ModelPathEntry[], destination: string, expectedSha256: string) {
    const p = await preview(entries);
    if (p.sha256 !== expectedSha256) throw new Error('配置预览已过期');
    if (!path.isAbsolute(destination) || !/\.ya?ml$/i.test(destination) || /^extra_model_paths\.ya?ml$/i.test(path.basename(destination))) throw new Error('必须导出到独立的新 YAML 文件，禁止覆盖原配置');
    const parent = await safePath(path.dirname(destination), fs), file = path.join(parent, path.basename(destination));
    await fs.writeFile(file, p.content, { flag: 'wx' });
    const actual = await fs.readFile(file, 'utf8');
    if (actual !== p.content) throw new Error('导出验证失败；请勿使用此文件');
    return { ...p, file, launchArgs: ['--extra-model-paths-config', file], active: false as const };
  }
  return { preview, exportConfig };
}
export type ModelPathService = ReturnType<typeof createModelPathService>;
