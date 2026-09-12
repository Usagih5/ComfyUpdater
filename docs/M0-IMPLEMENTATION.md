# M0 实际交付记录

日期：2026-09-12。分支：`feat/reliability-foundation`（基于 dev-fix）。本阶段未提交 Git；保留原有 ROADMAP.md、product-roadmap.md 及其他代理改动。

## 已交付

- 恢复核心共享组件级结果：代码、Python、插件、配置分别呈现；git-only 不再被当作 Python 已恢复。pip freeze 回装明确标为 best-effort，不删除新增包，不保证离线或精确复原。
- 归档恢复在暂存目录校验，代码/Python 同卷替换，失败回退；校验和、归档条目、保护目录和解释器检查。Python 健康检查只证明解释器可执行，不证明 Torch/CUDA/插件健康。
- 规范路径 hash 确定环境身份，备份和 pending 按环境隔离；旧来源不明备份保留、拒绝自动归属和迁移。跨环境导入与移动环境重新绑定尚未实现。
- 恢复失败保留 pending 和组件结果；corrupt pending 显示明确错误并阻断，不能静默覆盖。升级失败回滚结果传到 renderer。
- 手动还原在变更前写入 restore pending，重启后可重试共享恢复流程，且不误弹升级所有的 stash。只接受有可信完整 commit 的当前环境备份。
- 显式放弃通过主进程默认取消的确认框；原 pending 原样重命名为 `.abandoned-<uuid>.json`，不删除备份。损坏/旧共享记录及尚有 transaction-active 的中断目录事务不能通过放弃解除阻断。
- renderer 提供待恢复横幅、重试、日志、明确放弃及组件结果；恢复确认说明备份边界。
- 启动检查脚本/解释器文件、当前环境 Python 进程及默认端口占用。终端交接成功仅返回 sent/ready=false；前端轮询默认 8188 端口的监听 PID 归属与 `/queue` JSON，最多等待 60 秒，不把命令发出视为 ready。后续硬件刷新同时刷新就绪状态。
- 统一 npm test 包含 core、recovery、backup-safety、m0-recovery、ipc-process-safety、settings-renderer-safety；core 使用 backup.backupRoot(rootDir)。IPC fixtures 执行真实 recoverOperation，模拟底层组件结果。

## 验证

最终验证命令：`npm run typecheck && npm test && npm run build`，退出码 **0**。

| 检查 | 最终结果 |
| --- | --- |
| vue-tsc + node/preload tsc | 通过 |
| core | 61 passed, 0 failed |
| recovery | 25 passed, 0 failed |
| backup-safety | 49 passed |
| backup-safety 内嵌 recovery/core 子集 | 25/0 与 40/0（重复覆盖，非新增独立用例） |
| M0 recovery | 14 passed |
| IPC/process safety | 43 passed, 0 failed |
| settings/renderer safety | 33 passed, 0 failed |
| Vite + main/preload build | 通过，Vite 1.64s |
| git diff --check | 通过，仅 Git LF/CRLF 转换提示 |

主套件合计 225 项通过（不重复计算内嵌 65 项）。完整输出：`C:\Users\Usagi\.zcode\cli\exec\sess_subagent_agent_0f532ad4-4ede-4e32-9ed5-fb5d53620489\call_uRTQmpJUg1tEVOfbkt6I2bsg-stdout.log`。

此前完整一轮通过：core 61/0，recovery 25/0，backup-safety 49（其内部另跑 recovery 25/0、core 子集 40/0），M0 recovery 13，IPC/process 43/0，settings/renderer 33/0；随后增加中断事务放弃阻断回归，再完整重跑。

## 必须明确的限制 / 未完成验收

这是一份可继续验证的 M0 阶段交付，**不是两份计划全部验收完成的声明**。

1. **目录事务不自动续接**：发现 `.comfyup-restore-*/transaction-active` 时保留目录、旧环境及 pending，恢复拒绝盲目重复替换。必须人工检查实际目录/数据位置后处理；没有安全的自动续接算法，不应删除标记强行重试。放弃入口也不会绕过这一阻断。
2. **启动身份为保守近似**：仍通过 Windows Terminal/bat 启动，不持有 Python 子进程生命周期。使用当前环境 python_embeded 可执行路径 + TCP listener PID + ComfyUI queue 响应联合验证，而非创建时间/父子链完整身份。默认只探测 8188；自定义脚本端口会超时，不误报 ready。进程秒退通过未就绪/轮询体现，不提供 Python 真实退出码或持续日志捕获。终端命令退出并不代表 Python 退出。
3. **停止仍是明确强杀兜底**：界面确认指出会终止当前环境 python_embeded 下所有 Python 任务及子进程，不会按其他环境路径杀进程；尚未收敛为仅本次启动 PID，也未提供优雅停机。PID 重用竞态、同环境其他任务不在完整保证内。
4. **真实 GUI/生产 ComfyUI 未验证**：自动化包含 Windows 临时假便携环境、真实 Git/归档和故障注入，但未在真实 GPU、真实 pip 下载环境或 Electron GUI 完成端口冲突/秒退/文件锁/杀软/断电矩阵。没有触碰用户生产环境。
5. **旧备份不自动导入**：来源待确认数据保留在磁盘，默认当前环境列表不将其作为可恢复备份。没有实现旧备份浏览导入界面。
6. best-effort 回装无错误时按当前定义结束任务，但界面明确其非精确恢复；插件与配置 skipped 不等同已恢复。
7. 未扩展 M1 启动配置、深度健康诊断、插件/模型等功能。
