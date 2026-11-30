// Renderer/preload/main contract: types only, no Node dependencies.
export type CleanupStatus = 'running' | 'ready' | 'success' | 'blocked' | 'expired' | 'confirmTimeout' | 'changed' | 'trash' | 'partial' | 'cancel';
export interface CleanupProgress {
  operationId: string;
  kind: 'preview' | 'execute';
  phase: 'guards' | 'scan' | 'confirm' | 'revalidate' | 'trash' | 'record' | 'done';
  status: CleanupStatus;
  filesScanned: number;
  directoriesScanned: number;
  bytesObserved: number;
  elapsedMs: number;
}
export interface CleanupPreview {
  token: string; targetRoot: string; allowed: boolean; blocked: string[];
  files: number; bytes: number; warnings: string[];
}
export interface CleanupResult {
  cleaned: boolean; recordCleared: boolean; detail?: string; status?: CleanupStatus;
}
