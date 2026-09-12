# Beta 生产 / 隔离集成实测记录

## 联合快照/导入追加交付实际状态（2026-09-12，优先于下方阶段记录）

新增管理中心“快照/导入”页，production/isolated共用snapshotIntegration及原作者jointSnapshot/backupImport核心。joint已接create/restore/recover/list/records/pending/verify、固定配置白名单、稳定元数据；store=environmentBackupRoot/joint-snapshots，与node-management并列。统一busyOps/stopped/node与joint pending阻断，恢复绕过自身pending而不绕过其他任务。恢复显式atomic:false，partial组件结果展示且阻断启动，不宣称跨组件原子。

白名单含当前环境profile文件、同卷环境独立launch-config.json和固定managed-model-paths.yaml副本。激活YAML从用户导出路径复制到环境同卷受管文件；profile仍位于userData，若跨卷joint核心安全拒绝，不假称所有安装布局都能快照。不自动搬迁用户配置。元数据去除createdAt动态字段以通过前后稳定验证，不包含模型内容。

旧备份导入已接importBackup/list。生产使用固定Program Files/7-Zip/7z.exe复用backupSafety.validateArchive，执行7z t CRC与l -slt安全条目验证，拒绝穿越/links/ADS/受保护payload，并要求普通main.py/python.exe入口。回执仅verified-archive-copy或git-reference-only，永远restorable:false；原manifest逐字保留，不替换hash、不添加到旧恢复清单。源归属仍用户确认，不等于恢复授权。

本体update在停止检查后自动记录before node inventory，finally记录after和diff到environmentBackupRoot/update-inventory/独立UUID操作目录；记录失败仅warning，不覆盖update/rollback结果、不清理pending，restorable:false。没有把该观察记录假称联合restore。本体manifest本身仍不嵌入该独立观察记录。

验收：typecheck/test:safe退出0；新增joint-snapshot-import核心9项纳入test:safe，集成新增完整fixture快照恢复和inventory diff、IPC observer失败不影响update结果。Electron分块smoke实际创建/校验/恢复联合快照，再输入合成历史git-only fixture导入并显示restorable:false。最终阶段PID23152、证据 `C:\Users\Usagi\AppData\Local\Temp\comfyup-acceptance-4TIi2w\logs\ready.log`，snapshotsPage/importPage及原六页全部true，denied=14；另有ISOLATED_UPDATE_INVENTORY_OK。Electron未运行真实update/7z/网络，完整归档生产validator由原backup-safety临时本地7z测试覆盖，不声称真实用户旧备份导入成功。

当前未交付：历史导入副本的后续恢复授权/身份迁移；跨组件真正atomic事务；跨卷profile联合快照支持；真实wheel/兼容矩阵/hash许可资料及组件安装事务；v2节点子集等。完整联合快照已支持上述受限布局和组件范围，不再列为全部未实现，但不能冒充全计划完成。

## 上一阶段验收冻结状态（2026-09-12，历史记录）

本次为已实现Beta范围的集成验收通过，**不是整个ROADMAP/product-roadmap全部完成**。原计划文件内容未修改。本节为最终实际状态，后文PID记录保留为阶段证据。

主代理最终桌面PID20736、temp4JZ4jj：镜像页可读，手工未知workflow分析正确且不自动安装，窗口关闭退出。随后仅修两处收尾：无selected候选时禁用批量按钮（新增真实页面smoke断言）；移除Google远程字体@import，使用现有本地fallback，不下载字体、不放宽网络/CSP。

最终脚本结果全部退出0：`npm run typecheck`、`npm run test:safe`、`npm run acceptance:smoke`。最终Electron PID36280，日志 `C:\Users\Usagi\AppData\Local\Temp\comfyup-acceptance-4HsIM7\logs\ready.log`；m1Page/nodesPage/workflowPage/modelsPage/catalogPage/workspacePage/banner全true，denied=14。最终输出无Google字体CSP阻断或insecure CSP警告。此次之后不再新增功能。

### 确切未完成范围

- 完整联合快照/跨组件原子升级与崩溃恢复：目前只有手动联合只读预检和单节点快照；未将节点inventory自动写入本体update pending/backup manifest，也未实现升级后节点diff。完整合同见下文v1.x说明，不把预检当联合备份完成。
- 旧备份显式导入/身份迁移事务未实现；重定位仍不可自动认领备份，previousPaths环境切换保守阻断。
- 真实已审查wheel、兼容矩阵、SHA256与许可资料及整Python组件安装事务未交付，组件安装禁用。
- v2启动配置绑定节点子集、启动前批量切换节点集合未实现；pip差量回滚/删除新增包未实现；模型在线匹配、增量扫描和hash取消进度未实现。
- 真实上游Git/pip、真实ComfyUI启动读取YAML、真实系统回收站行为均未用用户环境验收；本次仅验证安全生产适配接线与fixture/fake行为。不能宣称真实第三方兼容性或在线安装成功。


日期：2026-09-12。保留现有 beta 未提交修改，无提交、无回滚。本文补充各模块原实施文档，不覆盖原计划。未使用 browser / desktop tools；最终外观验收由主代理进行。

## 实际接线

- 顶部仅新增“管理中心”。二级页包含启动/诊断、节点、工作流、环境、模型/共享路径、资源目录。RuntimePanel 从首页移出，首页恢复 hero/概要；统一管理容器、卡片、间距与横向溢出处理。
- 真实 Electron 测试发现原 KeepAlive 外包 out-in Transition 在 Dashboard 多根节点切页后内容空白；移除不兼容过渡，保留 KeepAlive。
- preload 的固定命名空间通过 beta IPC 进入 `createBetaIntegration`，主进程再次检查方法白名单和主窗口主 frame sender；无任意 invoke/shell 接口。Vue reactive 参数先在 renderer 适配器变为普通 JSON，修复 contextBridge 的 “An object could not be cloned”。
- 生产根只由 currentSettings/runtimeRoot 提供；节点/工作流调用不接受 renderer 根。模型目录显式主进程确认授权后使用；环境注册/重定位/克隆路径经主进程路径校验与确认，不作为当前生产根直接执行。
- 生产互斥复用 handlers 的 busyOps，覆盖主进程确认、快照、变更、恢复、环境切换及诊断/启动准备；managedRuntime.hasRunning 包括诊断。节点 pending 阻断启动/诊断、settings 切换和原更新/备份变更，恢复走专门路径。新节点按环境单例，模型服务单例。
- 节点操作目录由 environmentBackupRoot(root)/node-management 提供，位于环境外且同卷，不使用 C: userData 对 D: 环境 rename。原核心新增同卷预检及记录界限已接入。
- 生产节点安装只允许 GitHub HTTPS repository identity、明确40位 commit、主进程人工审核与变更确认。生产执行器固定 Program Files/Git/cmd/git.exe 和当前环境 python_embeded/python.exe，execFile shell:false，有超时/输出上限，最小环境变量、禁 Git全局/system配置/交互/非HTTPS协议/重定向/凭据助手，独立 hooks/template 目录。只执行核心签发的 Git/pip argv，不执行 install.py。失败沿原节点快照恢复，pip freeze 回装仅 best-effort，非完整 Python 恢复。
- workspace 切换先持锁同步 settings、再持久 activeId；注册表失败回退 settings；未成功不发布当前环境。清空 renderer 日志/检测/版本/备份/恢复展示。重定位保留原备份身份，暂禁止切换 previousPaths 非空环境，避免自动混用路径 hash 与 UUID。
- 独立 YAML 导出后可主进程确认用于当前环境启动。只有本 service 本次导出的文件回执可激活；启动前验证持久记录、文件边界和 SHA256。参数作为独立 managedArgs 数组进入 runtime adapter，不能通过 renderer extraArgs 添加路径；先检查当前 ComfyUI --help 支持该 flag，不支持则失败。可停用，不修改原 extra_model_paths.yaml。
- `resourceIntegration` 提供有界持久 cache、主进程来源刷新确认、离线 stale/unavailable 展示、搜索与标准 workflow mapping；分析不会刷新网络，也不启动 ComfyUI。
- 无已审查 wheel：UI 明确“无可用兼容项”，按钮禁用，未提供假安装成功。

## 隔离约束

独立入口先重定向所有 Electron 写目录，再创建隔离 API；不导入 production handlers/runtime executor，不读生产 settings。Beta 生产与隔离共用同一业务 service。隔离 transport 为明确抛错的离线 fake，executor 为明确抛错的 fake；不允许降级到真实网络/Git/Python。路径限制本次 os.tmpdir fixture，main.py/python.exe/模型均为惰性文本，不执行。原14项危险操作拒绝断言保留。

测试中主进程确认 adapter 自动同意，仅限持有 launcher token 的隔离入口；生产使用默认取消的 Electron modal，renderer true 不能替代主进程确认。

## 实际运行证据

最终命令均退出0：

- `npm run typecheck`
- `npm run test:safe`
- `npm run acceptance:smoke`

最终真实 Electron PID **38696**，证据目录：

`C:\Users\Usagi\AppData\Local\Temp\comfyup-acceptance-OicFCV`

日志：`logs/ready.log`；临时编译 main/renderer 和 fixture/config/cache 均保留在该目录，不触碰生产环境。日志最终断言：

```json
{"mode":true,"paths":1,"denied":14,"m1Page":true,"nodesPage":true,"workflowPage":true,"modelsPage":true,"catalogPage":true,"workspacePage":true,"banner":true}
```

这是真实 Electron 页面中 DOM 点击、输入、提交事件 + preload IPC 验证，不是只调用核心服务。不是人工视觉确认，也不是在线上游兼容测试。

| 功能 | 页面实测动作与断言 |
| --- | --- |
| 启动/诊断 | 点击顶部管理中心、启动二级tab；复制/保存profile并验证持久端口；非法额外参数被拒；点击只读健康检测显示三个fixture条目；原m1Page、14 deny保留 |
| 节点 | 页面真实列出 fixture_node.py；预览禁用→确认→环境外禁用；预览启用→确认；快照卸载→恢复，列表再次出现原节点 |
| Workflow | 粘贴 FixtureUnknown + FixtureKnown UI JSON；点击离线分析；未知来源与标准cache候选都显示，注册/可运行性不虚报 |
| 模型 | 仅扫描临时模型目录；打开 fixture.safetensors、输入备注、点击保存并检查独立持久notes |
| 共享路径 | 页面预览→导出临时独立 YAML→点击用于当前环境启动；UI显示已保存受管参数；专项测试检查 launchArgs 数组及文件被改后拒绝 |
| Catalog | 从持久cache加载；搜索无结果再搜索Fixture；点击来源刷新后fake offline失败回退stale；空组件提示/禁用按钮存在 |
| Workspace | 在页面输入第二临时便携根、名称，提交注册；预览切换→确认切换；当前标签与settings根一致 |

各阶段多次 `acceptance:smoke`，先验证 M1 迁移，再加入节点/工作流，再模型/catalog，最后 workspace 全流程。中途失败都已修复：导航空白、异步控件等待、Vue proxy跨桥序列化；不把中途失败报告为通过。

## test:safe 增补与安全审计

新增纳入：节点10项、资源7组、workspace/model8项、beta集成4项。逐文件检查：专项fixture使用 os.tmpdir；资源transport和节点executor均注入，不运行真实请求/安装/模型扫描。已有安全suite允许仅临时本地Git/归档fixture（不是用户仓库），pip为fake。集成新增覆盖方法白名单、主进程取消、节点快照恢复/fake安装失败恢复、settings失败不发布active身份、模型notes、受管YAML回执/改动拒绝、缓存持久、刷新确认、隔离无transport离线拒绝。

旧 IPC/process 测试按 async settings guard 更新 await/rejects，并继续全部43项通过；不加载生产runtime模块副作用。

## 第二轮补充（覆盖下方历史未支持项中的对应结论）

2026-09-12 实际补齐，typecheck/test:safe/acceptance:smoke均退出0。最新真实Electron PID42000，证据根 `C:\Users\Usagi\AppData\Local\Temp\comfyup-acceptance-cGJkNU`。

- Workflow：用户勾选候选并逐项填写40位commit；主进程重做映射分析，只接收分析候选，固定服务端计划，顺序复用node preview/apply及每项主进程审核。逐项installed/failed/cancelled结果；第一失败停止；取消等待当前快照/恢复事务完成再停止，不自动未知安装，不自动pip。专项验证顺序成功、失败停止、取消、未知拒绝；Electron真实页面选择候选、填commit、fake executor失败并显示逐项结果。
- 镜像：仅公开catalog/map元数据，用户显式输入HTTPS前缀、主进程原始→实际来源预览确认、持久配置；默认官方，无内置镜像。官方/镜像cache隔离，切回官方保留离线cache，不隐式改Git/pip。Electron实际启用合成example.com前缀（未请求）、检查持久状态、切回官方离线展示；专项覆盖重读配置。
- 模型：生产shell.trashItem及shell.openPath仅在受管目录授权、主进程明确确认后执行；trash重验preview token。隔离仅tmp内rename到fake-trash和打开目录no-op，绝不真实回收站/Explorer。页面与专项实测取消保留、确认fake移动、打开目录。
- 节点：独立持久备注、主进程确认打开节点目录、联合只读预检已接入页面及IPC，fixture实测。联合预检验证停止/统一锁/pending，输出节点inventory和受管启动参数，restorable:false，绝不冒充联合升级或完整快照。节点状态列增加min-width/nowrap。
- CSP：index.html禁止unsafe-eval，允许本地脚本/内联样式/data图片及开发本机Vite websocket；生产file构建smoke通过，executeJavaScript验收仍执行，最新日志无insecure CSP warning。未启动真实生产开发环境。

### v1.x联合事务安全合同及历史备份导入硬边界

全量联合快照必须在同一持久事务ID下归档并验证ComfyUI代码、整Python、节点启禁仓、启动配置/独立YAML；具备空间预检、停止与统一锁、分阶段durable日志、逐组件hash/身份回执、故障自动恢复及崩溃重试。任一组件未归档不得显示restorable:true；当前节点目录快照与本体归档没有共同提交点，不能安全拼接为联合原子升级，故该主项明确为v1.x，当前只交付只读预检。

重定位核心可以保留UUID/原backupIdentity/previousPaths，但旧备份manifest仍是路径hash命名空间，并无可信内容身份证明能够断言新路径是原环境。安全导入需要用户明确选择旧命名空间、检查每份manifest/归档hash、验证old identity与目标归属、非覆盖复制并记录可回退导入事务；简单复制manifest或替换hash会把别的环境备份合法化。当前没有这套导入事务/身份迁移回执，故禁止previousPaths环境切换与自动认领；不是资料缺失，而是不能绕过的身份与恢复事务契约。未假称完整导入。

## 明确未支持 / 不应扩大承诺

- 未在线执行真实 Git/pip，也未验证任一真实第三方仓库安装；生产安全argv适配不等于任意插件安全沙箱。requirements可执行第三方build代码，目录快照不覆盖其写出范围。pip回装不删除新包；含非固定版本/URL freeze自动恢复失败保留pending。
- 固定 Git 位置不含任意PATH搜索；没有该可信位置时安装失败关闭。未增加自动Git安装或随意路径选择。
- 无已审核组件wheel/兼容矩阵/hash/许可；组件安装完全未开放。无整Python组件事务执行器。
- 模型回收站/打开目录已接生产适配并仅用fake验收；仍无增量扫描、hash取消进度。
- 历史备份显式导入/迁移仍未实现；重定位环境暂不允许成为当前环境，避免自动认领旧/新根备份。跨settings/registry文件切换不声称断电级原子事务；settings为权威根，异常有失败/回退而非假成功。
- 节点jointMetadata仍是inventory-only，不是联合可恢复环境备份；没有自动未知节点安装；已支持用户确认的候选顺序批次。
- 所有文件路径策略是应用级安全检查，不声称抵抗恶意本机进程TOCTOU竞态；正常运行要求受信storage权限和停止环境。
- 第一轮六页人工视觉已由主代理确认；第二轮新增控件待视觉复验。生产file构建CSP警告已消除，开发Vite websocket仅限localhost/127.0.0.1。
