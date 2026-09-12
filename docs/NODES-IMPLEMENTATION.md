# Beta 节点与工作流独立模块

## 当前集成状态（覆盖下方独立交付时的待接入描述）

2026-09-12：已接生产/隔离同一betaIntegration核心、IPC/preload/管理中心、统一锁/pending/主进程确认、同卷storage和安全Git/pip适配；独立节点备注/打开目录/联合只读预检已接。Workflow支持用户候选勾选、逐项40位commit、顺序preview/apply、逐项结果、失败/取消安全停止，不安装未知。联合清单仍inventory-only，不是假完整快照。

真实Electron节点启禁/卸载恢复、workflow未知/标准mapping/批次fake失败及备注/open/preflight已通过，最新PID42000、tmp comfyup-acceptance-cGJkNU；节点10项及集成5项纳入test:safe。生产真实在线安装未验证。详见BETA-INTEGRATION.md；以下为初始交付历史，“待接入/待验收”不再代表当前状态。

## 交付与验证范围

新增 `src/main/core/nodeManager.ts`、`nodeSafety.ts`、`workflows.ts`，独立 `Nodes.vue` / `Workflow.vue` 及 `tests/node-management.test.mjs`。没有修改 handlers/preload/types/App/isolated/package 或现有安全修改，没有提交。生产 IPC 桥和路由由协调代理接入。

已运行临时 fixture 测试 10/10 通过（含同卷提前拒绝及元数据大小/枚举上限）、独立核心 strict TypeScript 编译，以及两个 Vue 页面的 SFC script/template 编译。测试仅在 OS 临时目录创建可丢弃文件；所有 git/python 命令是内存注入执行器，不运行真实 git/pip、不联网、不查找用户环境。**真实 Electron 页面启动验收尚待协调代理集成 isolated 后执行**，不能以核心测试冒充该验收。真实上游仓库兼容、Git/Windows 命令适配、pip 行为未进行在线验证。

## 已实现

- 只对显式传入 custom_nodes 顶层及受管 disabled 目录列举；识别 Python 单文件/目录、来源、HEAD/loose/packed ref、启用状态、requirements/install.py、大小和内容摘要。元数据不运行 git 或 Python。单项异常作为警告；不猜测任意文件为节点。
- 校验根/存储身份，禁用仓必须在环境外且与环境不相交。拒绝路径穿越、Windows 设备名/ADS、符号链接/junction、硬链接、特殊文件；逐层祖先检查。单节点树限 512 MiB / 100000 项 / 64 层，超限拒绝而非不完整备份。
- **不采用 ROADMAP 中未经验证的 DISABLED 文件约定**。启禁通过环境外移动，单文件/目录都支持；ComfyUI 必须停止。存储必须与 custom_nodes 同卷：初始化/预览在创建存储或下载前比较各目录 `stat.dev`，未存在目录使用最近已存在祖先；创建后再次复查。跨卷提前明确拒绝，不自动 fallback 删除式搬迁。集成不得将存储固定到可能跨盘的 userData。
- 每个变更前完整节点目录/文件复制到 operation/before，SHA-256 校验源与副本。卸载是移至 operation/removed，不删除共享 Python 包。
- identity.json 有界读取上限 16 KiB，record.json 每份 64 KiB；打开后检查普通文件和大小，最多读取上限 + 1 字节防增长绕过。operations 使用 opendir 流式枚举，最多 1000 项（包含不识别的目录项），超限拒绝而非截断隐藏 pending；目录句柄自动关闭。跨卷测试仅在临时 fixture 注入 device id/校验故障，不访问其他用户磁盘。
- 原子 JSON 事务日志（临时文件 flush + rename）、pending 查询、重启恢复。恢复校验副本，当前用户内容移到 displaced 保存，绝不直接覆盖/清空。恢复失败保持 pending；重复恢复已完成记录无动作。
- 安装/更新仅接受不含凭据的 HTTPS 仓库与明确 40 位 commit。主进程确认后才调用注入执行器；隔离 staging 创建无模板 Git 仓库、fetch、detach checkout，再发布。更新先检查本地改动（含未跟踪及 ignored）；拒绝危险本地 Git 配置/外部对象库；必须目标包含原提交，避免覆盖本地未推送提交。不会 stash/reset/clean；不会执行 install.py。
- requirements 安装是显式 opt-in：先保存 Python adapter freeze，然后执行注入 python -m pip。失败自动恢复节点；Python 恢复失败保留 pending，成功也标 best-effort，不宣称精确恢复。新增包不删除；无完整 Python 归档。
- `jointMetadata()` 仅联合清单：schema/environmentId/root/time/节点摘要/范围；`scope: inventory-only, restorable: false`。节点操作副本才可用于节点恢复，清单本身不含代码/Python/模型，不是可恢复环境快照。
- 工作流支持 UI `nodes[].type` 和 API 数字 ID `class_type`；UI reroute/note/primitive 不作为 Python 节点。离线映射多候选、未知项、缓存来源时间与 7 天过期显示。没有注册清单时输出 unverified 而非假称 missing；任何分析 `runnable: unverified`。只提取 API inputs 已知模型字段中的字面字符串，动态输入/UI widgets 不猜测。

## 主进程依赖注入与桥接接口

`createNodeManagementService(deps)` 必需：

- `environmentId, environmentRoot, customNodesDir, managedDir`：由主进程根据已选择环境确定，不能直接接受 renderer 路径；customNodesDir 必须已存在。
- `withExclusive(work)`：必须使用和本体更新/恢复/启动相同的环境锁，覆盖确认、快照、变更、恢复。核心还做本 service 实例互斥；生产必须每环境单例，防多窗口不同实例竞争。
- `assertStopped()`：主进程可信运行状态，所有变更/恢复前拒绝仍在运行。不要自动杀用户进程。
- `confirm(preview)`：可信主进程 modal，展示 environmentId、来源、精确 commit、commands、warnings，默认取消。renderer 的 true 不能替代此回调。
- `execute({tool:'git'|'python', args:string[], cwd})`：可选；未配置时安装更新失败关闭。必须固定可信可执行路径、shell:false、超时/取消、非零退出抛错、输出限流、禁用交互/凭据提示，清理 GIT_* / PYTHON* 环境污染并关闭全局/system Git config、模板、hooks、filters/credential helpers。核心不提供生产 spawn，避免误碰真实环境。
- `python.snapshot()/restore(text)`：可选，仅 requirements opt-in 必需。snapshot 是 freeze 文本，restore 是尽力回装，不删除新增包；应记录详细日志并对失败抛错。完整 Python 目录备份需集成现有归档体系，当前模块没有此保证。

Nodes 页面支持 `service` prop，或拟定 `window.api.nodes` 命名空间，无全局类型声明：

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| list | 无 | `{items: NodeInfo[], warnings: string[]}` |
| preview | `{action,name,source?,revision?,dependencies?}` | `NodePreview`，含一次性 id |
| apply | preview id | `NodeRecord`（失败抛错，即使自动恢复成功也不谎报原操作成功） |
| records / pending | 无 | `NodeRecord[]` |
| restore | record id | `NodeRecord`，内部主进程再确认 |
| jointMetadata | 无 | 联合清单，只读、不可单独恢复 |

预览 id 仅 service 内存保存，一次消费；以服务端副本为准，不接受 renderer 修改动作。页面更新使用下方完整 commit 输入；安装/更新和恢复均两阶段确认。不要暴露任何任意 shell/路径执行接口。

Workflow 页面支持 `service` prop，或拟定 `window.api.workflows.analyze(text): Promise<WorkflowAnalysis>`。本地浏览器 file input 只读取用户选定 JSON 文本，限 10 MiB，无路径扫描。

`createWorkflowService({loadCache,saveCache,installedRepoUrls?,registeredNodeTypes?})` 提供 `analyze(text)` 和 `importCache(value)`。缓存是注入持久化，不自带下载，避免与 extensionCatalog 重复。规范化格式：

```ts
{ schema: 1, source: string, updatedAt: string,
  entries: { repoUrl: string, title: string, nodeTypes: string[] }[] }
```

extensionCatalog 负责实际 Manager schema 转换、授权来源和持久缓存；适配器只交入该格式。`registeredNodeTypes` 只能来自明确授权、可信的缓存或当前受管实例注册清单；回调绝不可偷偷启动 ComfyUI。无清单返回 undefined。候选映射不是安装授权；没有自动启动、自动安装或 batch-all。

## 边界与待接入

- 生产 IPC sender 校验、统一操作锁/关闭拦截、日志、可信确认、Git/Python 安全执行适配、环境选择失效处理、应用 pending 横幅、路由、联合备份 manifest 集成仍由主代理完成。
- 没有市场兼容声明，没有自动批量安装、无节点备注/打开目录/增量扫描缓存、无快照删除 UI；保留快照和 displaced 可能占空间，不能未经确认自动清理。
- 快照是未经压缩的目录副本，不是 7z。磁盘满/文件占用会报错且保留原内容；没有预估空闲空间 adapter。Windows 长路径和杀软占用需要集成测试。
- 防 links 检查依赖 lstat + 窗口内复查，不提供抵抗另一个恶意本机进程在检查后竞态替换路径的内核级保证。生产需要环境停止、受信 storage ACL 和外部写入互斥；不允许节点代码同时运行。第三方 requirements 自身可任意执行代码，其写出受管范围无法靠节点目录快照恢复。
- 日志损坏采用 fail-closed，不猜测状态；需要人工检查，不自动放弃。JSON rename 提供进程中断边界，不宣称跨断电完整文件系统事务。

## 验证命令

`node tests/node-management.test.mjs`

`node_modules/.bin/tsc --noEmit --strict --target ES2022 --module commonjs --moduleResolution node --skipLibCheck src/main/core/nodeManager.ts src/main/core/workflows.ts`

集成后真实 Electron isolated 验收至少覆盖：节点清单、单文件禁用/启用、快照卸载/恢复、主进程取消、pending 重启、工作流未知来源/无注册清单提示。仅创建临时 fixture，执行器仍为 fake，不接真实网络/用户路径。
