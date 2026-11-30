// Display-only translations. Never use these labels in requests or state comparisons.
export function statusLabel(value: unknown): string {
  const labels: Record<string, string> = {
    unmanaged: '无受管实例', idle: '未启动', starting: '启动中', running: '运行中', ready: '已就绪', stopping: '终止中', stopped: '已停止', exited: '已退出', failed: '失败', error: '异常', unknown: '未知',
    unchecked: '未检测', ok: '正常', pass: '通过', warning: '需关注', warn: '需关注', unavailable: '不可用', fresh: '缓存有效', stale: '缓存过期', cached: '已缓存',
    complete: '已完成', completed: '已完成', partial: '部分完成（需恢复）', committed: '已提交', 'rolled-back': '已回退', restored: '已恢复', pending: '待处理', prepared: '已准备', creating: '创建中', restoring: '恢复中', copying: '复制中', verified: '已校验', imported: '已导入',
    install: '安装', update: '更新', uninstall: '卸载', enable: '启用', disable: '禁用',
    planned: '计划已生成，待执行', copied: '环境已就位，待重建依赖', deps: '依赖已重建，待验证',
  };
  return value == null || value === '' ? '尚未读取' : labels[String(value)] ?? String(value);
}
