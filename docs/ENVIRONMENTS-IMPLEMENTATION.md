# 多环境与模型独立模块实施

## 当前集成状态（覆盖下方独立交付历史）

2026-09-12：生产/隔离共用betaIntegration，路由/IPC/preload/锁/pending/主进程确认已接；切换同步settings并清空旧展示，模型单例备注串行。独立YAML导出可显式启用为受管启动参数并校验hash/版本支持。生产shell.trashItem/openPath已接授权确认，隔离仅tmp fake rename/no-op。

真实Electron注册切换、模型notes/paths/打开目录/fake回收站全链路通过，PID42000，tmp comfyup-acceptance-cGJkNU；环境模型8项与集成5项纳入test:safe。重定位仍禁止自动备份认领，旧备份导入缺跨身份迁移事务回执，硬边界见BETA-INTEGRATION.md。以下“未接入/待验收”仅描述最初独立交付时状态。

日期：2026-09-12；分支 beta。对应 `product-roadmap.md` M3-01/M3-03 与 `ROADMAP.md` §7/§10/§13。此交付是核心服务与可注入页面，不等于真实 Electron 全链路验收完成。

## 修改范围与安全前提

仅新增 core/workspaces.ts、modelPaths.ts、models.ts、pages/Environments.vue、Models.vue、本实施文档及 tests/workspaces-models.test.mjs。不修改 handlers/types/preload/App/isolated/package、既有启动/节点实现，不提交、不回滚任何工作区修改。没有联网、安装依赖、启动 Python 或扫描真实模型目录。

服务构造不读写环境；列表无文件时返回空状态，不创建配置。注册、切换、重定位、克隆、备注保存、配置导出均需调用方由用户动作触发。页面没有 mounted 自动扫描。所有专项测试仅在 os.tmpdir 创建并销毁 fixture；回收站仅用记录参数的假 adapter。

## 接入 API

所有类型由独立模块导出，页面仅 `import type`，没有运行时 Node 依赖。主进程创建单例服务，preload 提供对应异步函数对象即可。

### 工作区

`createWorkspaceService({ registryPath, fs?, freeBytes?, assertIdle? })`

- registryPath 必须是绝对路径，父目录由集成层在显式启用功能后创建；不使用默认真实用户配置目录。
- fs 为 `typeof node:fs/promises`，支持对象扩展注入故障；freeBytes(directory) 可注入空间检测；默认 statfs。assertIdle 必须接入统一操作/运行状态检查。内部 busy 仅保证同一个服务实例的串行，不替代应用全局锁或跨进程锁。
- `list()`：读取 `{version:1, activeId, workspaces, transactions}`；打开文件句柄后检查普通文件与 4 MiB 上限，以最多 4 MiB + 1 字节的缓冲区有界读取，读取期间增长越界或 size/mtime 变化即拒绝，finally 关闭句柄，再解析与校验 schema。损坏数据拒绝，不自动修复覆盖。
- `register({rootDir,name,tag})`：绝对路径、逐级 lstat 禁止 symlink/junction、realpath 规范化，要求 ComfyUI/main.py 和 python_embeded/python.exe 为普通文件。只验证结构，不宣称 Python 健康。UUID 为持久实例 ID，Windows 规范路径比较忽略大小写；重复注册拒绝。不会默认切换。
- `previewSwitch(id)` → `{fromId,to,effects}`；`switchTo(id,expectedActiveId)` 检查过期预览后持久化 activeId。切换不会启动/停止任何进程。
- `relocate(id,expectedOldPath,newPath)`：保留 UUID、记录 previousPaths，返回 requiresExplicitBackupImport:true。必须由用户明确确认新位置确属原环境，不能从结构相同推定身份。
- `previewClone(sourceId,target)` 返回真实复制文件/排除清单、字节、空间余量、token。`clone(sourceId,target,expectedToken,name)` 重新预检 token，生成实验标签副本。
- Environments.vue 接收 `api?: WorkspaceService`；不传时明确显示未接入。

**身份集成重点**：现有 environment.ts/备份仍以路径 hash 定位。Workspace.id 是新持久 UUID，backupIdentity 保存初始路径 hash，重定位不改、不自动迁移任何备份。不得直接把 UUID 塞进原 hash 字段；集成层应对 previousPaths 非空环境明确禁用自动认领/恢复，直到完成显式备份导入。核心没有修改备份服务，也未完成历史备份迁移。切换后集成层必须同步 currentSettings/rootDir、使检测缓存失效、刷新按环境日志/备份，并在切换和更新/启动之间持有统一锁；如果这些步骤失败，必须显示失败而不是仅凭注册表 activeId 宣称全局切换完成。

### 克隆安全与事务

默认排除所有层级中名称匹配的 models/input/output/user/userdata/workflows/custom_nodes/.git/__pycache__/.cache/cache/temp/logs/_comfyup_backups 与原 extra_model_paths.yaml/yml。另排除常见模型扩展名（含 safetensors/ckpt/pt/pth/bin/sft/gguf/onnx），Python 目录以外超过 256 MiB 的文件也排除。实际清单在确认前展示。未知自定义数据文件无法凭名称全部识别，因此不是完整的数据分类器或完整备份；自定义 Python 内容也可能被模型扩展规则排除，应以清单为准。

空间要求为文件字节数 × 1.1 + 16 MiB；空间未知/不足拒绝。禁止目标存在（包括空目录）、源内目标、symlink/junction。先持久 copying 记录，再 mkdir 独占创建，逐文件 COPYFILE_EXCL，核对源 size/mtime 与目标大小，最后验证便携结构并在同一注册表写入 complete+workspace。失败保留 failed 记录与残留目录，不自动删除；硬中断留下 copying，不标有效，也禁止重新注册这个目标。当前不提供自动重试/清理；需用户检查后另选新目标，不应直接把残留当成有效副本。

这不是内容哈希验证的镜像，也不是运行中一致性快照。统一 assertIdle 必须阻止启动/更新/节点变更并发。逐级路径校验可以拒绝常见链接，但 Node 路径 API 不能提供抵御恶意外部进程在每次检查后替换目录的完整 Windows handle-relative 安全保证；此实现不宣称对抗本机恶意并发改树。

### 共享配置

`createModelPathService({fs?})`：

- `preview(entries: {kind,directory}[])`：支持白名单类别、最多 100 项；校验真实普通目录。返回 entries/content/sha256/strategy。
- `exportConfig(entries,destination,expectedSha256)`：重新验证预览，`wx` 写独立新 YAML 文件，禁止 extra_model_paths.yaml/yml 原文件名及覆盖已有目标，逐字读回验证。
- 每个独立 section 只含白名单 kind 与 JSON 双引号字符串（有效 YAML 标量），安全转义反斜杠、冒号、井号、引号。无需 YAML 依赖，不解析或拼接原文件；原内容保持字节不变。
- 返回 `launchArgs: ['--extra-model-paths-config', absoluteFile]` 与 `active:false`。启动服务需显式保存/传递参数数组并对不支持该参数的 ComfyUI 版本显示错误；导出本身不代表已被 ComfyUI 读取。不把参数拼接进 shell 字符串。
- 两个环境各自导出配置可以指向同一模型目录。回退为不再传受管文件参数，原文件始终未改。导出失败不影响原配置；写入/读回失败可能留下不应使用的独立文件，没有自动覆盖重试。

### 模型服务

`createModelService({fs?,notesPath?,trash?,assertIdle?})`

- `scan(root,query?,maxEntries?)`：显式根目录、只读递归，普通模型文件列表、逻辑占用、名称路径搜索、同名同大小疑似重复。最多 100000 条目、深度 64；默认 50000。子目录权限/链接异常返回 warnings，不跳出根目录。truncated/warnings 时占用是已扫描量，不是完整总量；不统计真实磁盘分配簇或硬链接去重占用。
- `validateFile(root,relative)`：相对路径白名单边界、拒绝越界与链接、检查模型扩展名。
- `hash(root,relative)`：显式 SHA256，每次 1 MiB 读取，验证打开文件身份与读前后大小/mtime；不自动批量计算。大文件会耗时，当前没有取消/进度接口。
- `metadata(root,relative)`：同名 JSON 最大 256 KiB；同名 preview.png/jpg 最大 5 MiB并检查签名；返回 data 与 `{mime,base64}`，不加载外部 URL、不执行 HTML。Vue 以文本显示 JSON，无 v-html；不是完整图片解码器或图片尺寸校验器。
- `notes()` / `setNote(root,relative,note)`：可选独立 notesPath，备注最大 4000 字，库最大 1 MiB，临时文件+rename。没有 notesPath 时拒绝写入。不污染模型目录，不默认落入真实备份目录。同一服务实例通过 Promise 队列串行化整个校验/读/改/写过程，失败不会阻断后续写入；集成层应复用单例，跨实例/跨进程仍需外部锁。
- `previewTrash(root,relative)` → 文件/字节/token；`trash(root,relative,expectedToken,confirmed)` 再验证与 assertIdle 后调用注入 adapter。未确认、文件变化、无 adapter 一律拒绝。没有默认 unlink 或真实回收站实现；集成层可注入 Electron shell.trashItem，必须保留二次确认并绑定用户授权目录，不能让任意 renderer 参数构造无范围的文件删除权限。
- Models.vue 接收 `api?: ModelService; pathsApi?: ModelPathService`，手动扫描、搜索、占用、疑似重复、详情/备注/hash/二次确认回收站、共享配置预览导出。渲染前 500 条，提示缩小搜索。

## 验证与尚未完成

专项命令：`node --import tsx --test tests/workspaces-models.test.mjs`。8 个用例通过（含 P2 review 新增并发备注保留、失败队列恢复、注册表超限与读取期间增长/句柄释放测试）：只读构造/列表/预览、持久 ID/规范路径/移动、克隆空间/排除/拒绝覆盖、故障与 copying 中断、Windows junction 拒绝/扫描跳过、搜索/占用/重复/hash/metadata大小/备注/假回收站、独立 YAML 保留原内容与拒绝覆盖。

首次全量 `npm run typecheck` 被其他代理负责的 RuntimePanel.vue 模板 navigator 类型错误阻塞；main tsc 被 nodeManager.ts 相对导入缺 .js 阻塞，已通知主代理。这些文件不在本任务编辑范围。后续最终命令结果以交付消息为准。

未在本模块宣称完成的事项：真实 IPC/preload 路由、全局切换原子编排、运行/操作锁、备份身份迁移、启动配置实际读取受管 YAML、真实 Electron 回收站、增量扫描缓存、备注并发跨进程锁、打开文件夹 adapter，以及真实 Electron GUI/GPU/ComfyUI 验收。主代理完成集成后必须在隔离 fixture 中重验，不得拿用户生产环境试运行。
