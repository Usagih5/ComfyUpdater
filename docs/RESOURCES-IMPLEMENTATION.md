# Beta 资源独立核心实施记录

## 当前集成状态（覆盖下方独立交付历史）

2026-09-12：resourceIntegration/betaIntegration已接生产/隔离同一路径、持久有界cache、管理中心离线搜索、刷新来源主进程确认、标准workflow mapping。镜像显式HTTPS前缀配置持久化、原始→实际来源预览，默认官方、无内置镜像；仅元数据不改Git/pip。组件无已审核wheel继续禁用，不虚构兼容数据。

真实Electron离线/search/刷新失败回退/镜像启用持久与切回官方通过，PID42000、tmp comfyup-acceptance-cGJkNU；资源7组和集成5项纳入test:safe，transport均fake。详见BETA-INTEGRATION.md。以下“未新增UI/未接IPC/缓存”仅为初始独立交付历史，不是当前状态。

## 范围与运行

对应 ROADMAP §6、§11、§12；新增独立 core，不接 package、shared types、handlers、preload、App 或 isolated。没有安装依赖、没有执行插件代码、没有下载 wheel。运行 `node tests/resource-policy.test.mjs`：独立 TypeScript strict 编译到系统临时目录，7 组离线 fixture 测试通过，finally 删除临时目录。未宣称全应用/真实 Windows 安装事务已经验收。

## 接口

- `resourcePolicy.ts`：`resourceSource(original, mirror?)` 返回 originalSource / actualSource / mirrored / trusted:false。无内置第三方镜像；enabled + userConfirmed + originalHosts 显式配置才重写，原 host 必须在固定白名单中。prefix 是路径前缀，不是任意模板。pip index 可用 `publicHttps` 校验，但不隐式改变 pip 参数或 git remote。
- `fetchPublicMetadata(url,maxBytes)` 是可用于生产的只读 HTTPS GET：无认证、query、fragment、自定义端口；保守拒绝 IPv6、公网以外 IPv4、局域网域名；DNS 全部答案检查后 pin 地址，TLS 仍验证原始 hostname；禁重定向、禁压缩、响应流大小限制、DNS/请求超时。不继承环境代理。不发送 cookie。IPv6-only 服务目前不可用，是有意 fail-closed。镜像配置校验是语法防线，**真正连接必须继续走此 DNS/pinning 防线**，不得将通过的字符串交给任意 fetch/自动重定向客户端。
- `extensionCatalog.ts`：`parseManagerCatalog(text)` 和 `createExtensionCatalogService({cache,transport?,mirror?,now?})`。cache 为 `{read():Promise<string|null>,write(text):Promise<void>}`；生产接用户数据目录的有界读、原子写适配器，隔离接临时目录适配器。`load(false)` 只读缓存，`load(true)` 才刷新；返回 fresh/stale/unavailable、warnings、catalog。缓存含 schemaVersion、originalSource、actualSource、fetchedAt、原始 payload；来源/时间/格式/条数/字段长度/原始 payload 字节均重新验证。缓存过期只显示 stale，不伪装 fresh。写缓存失败仍可返回 fresh 内存数据。
- 搜索 `service.search(catalog,query,category,installedOrigins)`；分类仅为有依据的 git-plugin/metadata-only，不虚构上游语义标签；GitHub HTTPS/SSH origin 规范化为小写无 `.git` 身份，未知 origin 不误判已装。只允许单 files 的 git-clone GitHub 仓库成为候选 repoUrl；copy/其他数据可发现但不提供安装指令。描述必须作为文本渲染，不能 v-html，不执行 pip/apt/nodename_pattern 或其他上游字段。
- `extensionNodeCatalog.ts`：`parseExtensionNodeMap(text)` 返回 `{entries:{repoUrl,title,nodeTypes:string[]}[],skippedSources}`；`createExtensionNodeCatalogService` 同类 cache/transport 接口，catalog.meta 平铺为 source、updatedAt、license:null。workflow 直接消费 `catalog.entries`，不重复下载。保留多仓库同名节点歧义；raw Python 文件来源计入 skippedSources，不猜仓库。
- 注入的 transport 是**可信主进程适配器**边界，默认即安全公开 HTTPS 实现；测试只注入内存 fixture。不能允许 renderer 注入函数或用请求参数绕过网络策略。生产/隔离后续接线都应显示 source.actualSource、originalSource、时间、stale/unavailable、未知 license，不自动信任第三方。

## 官方 schema 只读核实

2026-09-12 仅用 WebFetch 读取以下官方公开源（工具内容有截断，确认的是可见 schema，不声称校验整份实时文件）：

1. https://raw.githubusercontent.com/Comfy-Org/ComfyUI-Manager/main/custom-node-list.json
   根对象 `custom_nodes` 数组；可见 title、author、reference、files:string[]、install_type（git-clone/copy）、description；部分有 id、pip、apt_dependency、nodename_pattern 等。可见实际标题包括 ComfyMath、ComfyQR。未见可建立授权结论的 license、category、tags 字段，因此 license/licenseSource 均 null，不把 Manager 项目授权套到所有插件。
2. https://raw.githubusercontent.com/Comfy-Org/ComfyUI-Manager/main/extension-node-map.json
   根 key 为仓库或 raw-file URL；value 为 `[nodeTypes:string[], metadata]`；标题可见 `title_aux`，例如 `[["SimplePrompt"],{"title_aux":"ComfyUI-Simple-Prompt"}]`。这是不同数据库，不将 custom-node-list 当节点映射。

当前解析采取严格整份拒绝：必需字段缺失、非公开 URL、格式变更将降级缓存/不可用。上游不是受本项目控制的稳定正式 schema；如新增异常字段形态应经 fixture 和安全审核后适配，不静默放宽。

## 本地审核组件 manifest 与安装契约

`componentCatalog.ts` 内置 wheels **空数组**。`importReviewedManifest(text,{userReviewed:true})` 只解析用户明确审核的本地 JSON；schemaVersion=1，wheels 每项：

- id、component、version（精确标识）；wheelUrl（HTTPS .whl）；sha256（64 hex）；sourceUrl；verifiedAt（UTC ISO 时间，不得未来）；license、licenseSource。
- compatibility 必须为非空显式行列表，每行全含 python、torch、cuda、platform、arch、gpuArch。六维逐字匹配，不推断范围、补丁兼容、CPU 或 GPU 能力；unknown/any/latest/通配符均拒绝。CPU 情况由审核数据明确使用例如 cuda=`none`、gpuArch=`none`；不可省字段。

`createComponentCatalogService(manifestText,approval,executor?)` 提供 list、preview、install。preview 为不可变、服务实例签发的单次能力对象，展示版本、hash、矩阵、审核来源时间、实际下载来源；install 要求明确 confirmed、environmentId、当前环境与预览一致。无 executor、伪造/重放预览、未知兼容立即拒绝。

所有组件（不只是 torch）强制整 Python 目录快照，是比路线图 freeze 更保守的选择。`SafeComponentExecutor.run({environmentId,requiredSnapshot:'python-directory',operation:'env-component'},body)` 是可信事务适配器；body 先 `snapshot`，检查回执 id、环境身份、scope、verified/durable，再调用 `installWheel`。不得用“已有备份=true”替代回执。core 本身绝不 spawn pip 或写环境。

**生产 executor 必须落实**：环境互斥和已停止检查、锁内重新探测环境、磁盘预检、真实整目录快照验证、durable pending、受限 wheel 下载和 SHA256 比对（可复用 verifyWheelHash）、wheel 内 package/version/tag 与预览一致、无依赖解析安装、成功健康校验、失败自动恢复、部分恢复失败保留 pending、启动崩溃恢复。核心无法证明恶意注入 executor 的回执真实，也不虚称实现了这些现有应用接线；不满足契约就不要向用户开放安装按钮。Torch 尤其不得降级成 pip freeze。

## 硬资料限制与未完成的集成

- 没有核实任何可发布的组件 wheel × Python/Torch/CUDA/platform/CPU/GPU 架构矩阵、hash 与许可来源；因此零内置组件，而不是填造示例 wheel。测试中的 example.com wheel、hash、版本仅为临时合成 fixture，不是可用数据。
- TE 中文简介库私有，未获得合法公开数据源；只做原始英文简介搜索，不声称已有中文库。
- 公开 Manager 数据未给出逐插件 license 授权结论；未知明确为 null。来源可见不等于已信任、已审计或可以执行。
- 未新增 UI，未接主进程 IPC/生产缓存持久化/代理配置/事务执行器。核心可直接用于后续生产与隔离接线；本次不修改其他代理文件、不提交、不回滚。

## 离线回归覆盖

HTTPS/凭据/本地和混淆 IP、私网范围、镜像确认与 host 白名单、original/actual source；Manager fixture schema、分类、搜索、SSH 已装身份；有界 JSON、损坏缓存、跨源缓存、失败离线降级与不允许重定向结果；节点 tuple 转换及 raw-source 跳过；空内置组件、本地审核门槛、六维未知兼容拒绝、精确版本匹配、SHA256、不变预览；确认、单次使用、snapshot-before-install、错误环境快照阻断、无执行器阻断。所有测试无网络；真实 DNS pin/TLS 网络实测与真实安装回滚不在本次离线测试声称范围。
