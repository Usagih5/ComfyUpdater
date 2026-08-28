// 封装主进程 API（window.api 由 preload 暴露）
function getApi(): any {
  // @ts-ignore
  return (window as any).api;
}

export function invoke<T = any>(channel: string, ...args: any[]): Promise<T> {
  const api = getApi();
  if (!api || typeof api[channel] !== "function") {
    return Promise.reject(new Error(`API ${channel} 不可用`));
  }
  return api[channel](...args);
}

export function subscribeLogs(
  channelId: string,
  cb: (level: string, text: string) => void
): () => void {
  const api = getApi();
  if (!api) return () => {};
  return api.subscribeLogs(channelId, cb);
}

export function subscribeProgress(
  channelId: string,
  cb: (percent: number, label: string) => void
): () => void {
  const api = getApi();
  if (!api || typeof api.subscribeProgress !== "function") return () => {};
  return api.subscribeProgress(channelId, cb);
}

export function onVersionSize(cb: (tag: string, bytes: number) => void): () => void {
  const api = getApi();
  if (!api || typeof api.onVersionSize !== "function") return () => {};
  return api.onVersionSize(cb);
}
