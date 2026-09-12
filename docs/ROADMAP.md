# ComfyUpdater 功能演进完整计划

> 状态：设计定稿，待开发 ｜ 文档日期：2026-09-07
> 本文件整合并取代 `docs/product-roadmap.md`（其「可靠性基线先行」的原则与 M0 条目已并入 §4/§14，其功能项已并入 §5~§13）。确认无遗漏后 `product-roadmap.md` 可删除。
> 调研时间：2026-09-07，来源见附录 §17。P0 详细度为可开发级；P1 次之；P2 为方向级设计。

---

## 1. 背景与定位

ComfyUpdater 现状：Windows 官方便携版 ComfyUI 的**安全升级管理器**（一键升级 / 备份还原 / 失败回滚 / 崩溃恢复 / 一键启动），强项是数据安全基建；空白在插件生态、模型管理、多环境管理与启动诊断。

竞品 TE 启动器（B 站 UP 主 TETAE，已迭代至 v7.2.1）的核心版图恰是「插件生态 + 模型管理 + 多套环境」，但其「救援」深度不如我们的本体升级回滚体系。

**定位**：让 ComfyUI 的更新可预检、失败可恢复、环境可复现——并把这个「安全基因」延伸到插件、环境、模型每个领域。**每个变更型操作都有快照、可救援、可崩溃恢复**，做成「安全的多合一 ComfyUI 管理器」。

**决策原则（贯穿全文）：先证明现有的更新和恢复可信（§4），再扩大功能范围。** TE 的按场景启动与插件市场值得借鉴，但本项目的优先竞争力是**可验证的环境变更与恢复**。

核心价值主张：
1. 变更前能知道将修改什么、保护什么，以及如何退回；
2. 变更或恢复失败后能看到真实状态（组件级），不会被错误的成功提示误导；
3. 插件、环境组件的任何操作失败可一键回到操作前；
4. 多个便携包、多套启动配置互不污染。

---

## 2. 竞品调研结论

### 2.1 TE 启动器版本脉络（功能演进）

| 版本 | 新增能力 | 来源 |
|---|---|---|
| v3.0 | 全球首个 ComfyUI 插件中文简介库（后扩至 4750 个插件） | [B站 BV1B6WQznEGs](https://www.bilibili.com/video/BV1B6WQznEGs/) |
| v5.0 | 「独家救援模式」：装插件出错可自动恢复；主打缓解 ComfyUI 臃肿、启动慢 | [B站 BV1Jis2zrENc](https://www.bilibili.com/video/BV1Jis2zrENc/) |
| v6.0 / v6.3 | 智能识别工作流缺失插件并一键批量安装；多路径支持（一个启动器管多个 ComfyUI） | [linux.do 帖](https://linux.do/t/topic/1120280) |
| v6.8 | 一键自动安装 xformers；**首创全链路救援**；一键装 SageAttention | [B站 BV1BUBjBMErP](https://www.bilibili.com/video/BV1BUBjBMErP/) |
| v7.0.0 | 模型/LoRA 管理器：目录直观展示、一键查重、图文备注、C 站 LoRA 匹配、预览图/触发词查看 | [B站 BV1pcc7zzE9o](https://www.bilibili.com/video/BV1pcc7zzE9o/) · [smzdm 文章](https://post.smzdm.com/p/ad7xwqrd) |
| v7.1.0 | TE 插件市场：无需代理下载/更新插件，与官方插件市场同级体验 | [B站 BV1RpXpBnEGL](https://www.bilibili.com/video/BV1RpXpBnEGL/) |
| v7.2.1 | 多路径管理（多整合包版本显示 + 自定义备注）；ComfyUI 本体更新多线路国内镜像；一键安装组件全名单：SageAttention / Torch / Triton / Nunchaku / xformers / llama-cpp | [B站 BV18z3Q6oEtq](https://www.bilibili.com/video/BV18z3Q6oEtq/) · [知乎动态](https://www.zhihu.com/pin/2067591830494095114) |

贯穿各版本的常驻能力：**多模式启动**（自定义启动模式、智能筛选按需启动工作流所需插件、约 5 秒启动）。

### 2.2 商业模式与口碑

- 基础功能免费，**部分高级功能收费 88.8 元**；社区评价「免费功能已可满足大部分需求」（[魔搭/蘑菇言对比文](https://www.mooyan.me/ai/comfyui.html)）。
- 同类对比：NB 启动器（免费，自带输出目录预览、多环境共享模型目录，内存占用稍大）；两者共同优势是比 ComfyUI 内置 Manager 界面直观。
- 同赛道参考项目：[ComfyNexus](https://github.com/Allen-xxa/ComfyNexus)（进程冲突检测 + 工作流缺失插件一键装 + 全链路代理管理）、[ComfyUI-Manager](https://github.com/ltdrdata/ComfyUI-Manager)（官方生态事实标准，本计划 node-db 数据源与 DISABLED 约定同源）。

### 2.3 对标结论

| 能力域 | TE 启动器 | ComfyUpdater 现状 | 结论 |
|---|---|---|---|
| 本体升级 + 失败回滚 + 崩溃恢复 | 弱 | **强**（阶段化回滚 / pending 恢复 / 磁盘预检 / 孤儿清理 / requirements 哈希跳过） | 保持领先，M0 补齐细部可信度 |
| 插件管理 / 安装 / 更新 | 强（含免代理市场） | 无 | **P0 补齐核心** |
| 工作流分析装插件 | 强 | 无 | **P0 补齐** |
| 插件级救援 | 有（浅层） | 无 | **P0 用更强基建重做** |
| 多模式启动 | 强 | 仅 GPU/CPU | P1 |
| 环境健康诊断 | 弱 | 仅自检项 | P1（差异化：组件级健康报告） |
| 国内镜像 | 有 | 仅用户自配代理 | P1 |
| 多路径 / 共享模型目录 | 有 | 仅路径发现 | P1 / P2 |
| 模型/LoRA 管理 | 强 | 无 | P2 |
| 加速组件一键安装 | 有 | 无 | P2 |
| 插件中文简介库 | 4750 个（私有数据） | 无 | P2（数据源受限，见 §12） |

---

## 3. 总体路线图

### 3.1 优先级总览

| 优先级 | 功能 | 对应 TE 能力 | 目标版本 | 详细设计 |
|---|---|---|---|---|
| **M0** | 可靠性基线：组件级恢复结果 / 归档残留治理 / pending 保留 / 备份环境身份 / 启动状态可信 | — | v0.4.0 | §4（**先行，不与新功能混合交付**） |
| **P0** | 插件清单 / 启用禁用 / 卸载（带快照救援） | ✔ | v0.5.0 | §5 阶段 A |
| **P0** | 插件安装 / 更新 + 自动救援 + 崩溃恢复 + 本体升级×插件联合预检 | ✔ | v0.6.0 | §5 阶段 B |
| **P0** | 工作流分析 → 缺失节点 → 批量安装 | ✔ | v0.7.0 | §5 阶段 C |
| **P1** | 国内镜像加速（本体 fetch / 插件 clone / pip 源 / node-db） | ✔ | v0.8.0 | §6 |
| **P1** | 多路径管理（多整合包 + 版本角标 + 备注 + 环境身份落地） | ✔ | v0.9.0 | §7 |
| **P1** | 启动配置档案 + 启动状态细化 + 运行日志 | ✔ | v0.10.0 | §8 |
| **P1** | 环境健康报告（Torch/CUDA 实测、pip check、脱敏导出） | 弱 | v0.10.0 | §9 |
| **P2** | 模型/LoRA 管理器（浏览 / 查重 / 预览 / 备注） | ✔ | v1.1.0 | §10 |
| **P2** | 加速组件一键安装（xformers / SageAttention / Triton / Nunchaku / llama-cpp / torch） | ✔ | v1.2.0 | §11 |
| **P2** | 插件浏览/搜索（中文简介库视数据源） | 部分 | v1.3.0 | §12 |
| **P2** | 多环境共享模型目录（extra_model_paths.yaml） | ✔（NB 亦有） | v1.3.0 | §13 |
| **P2-late** | 启动配置绑定插件子集（TE「智能筛选」式按需启动） | ✔ | v1.x | §8 末 |
| 不做 | 插件市场「免代理下载」的私服化 | TE 专属 | — | 用 P1 镜像达成同等效果 |
| 不做 | 模型商城 / 账号系统 / 云平台 / 驱动安装 / 收费功能 | — | — | 超出本地管理工具边界 |

### 3.2 排期原则

1. **M0 是硬门槛**：故障注入测试通过、无错误成功提示之前，不启动任何新功能开发。
2. 每个版本独立可发、独立可用；P0 三阶段不互相依赖。
3. 里程碑内闭环：先 core 单测 → handlers → UI → README。
4. 「环境变更操作」框架（快照 → 变更 → 失败救援 → 崩溃恢复）在 P0 建立，P2 加速组件安装直接复用（§11）。

---

## 4. M0：可靠性基线（v0.4.0，先行）

> 吸收自 product-roadmap；其中「现状」均已对照当前源码核实。粗估 6~10 人日。

### R1 组件级恢复结果

**现状**：`update` 与 `recoverPendingUpdate` 已有轻量模式下的 pip 快照回装分支（handlers.ts:534-558、722-734），但「还原完成 / 已恢复到升级前的环境」是粗粒度布尔结论；`restoreBackup` 对 git-only 类型只切代码（backup.ts:451-459），上层无从知道「代码已恢复、依赖未恢复」的分项状态。

**实施**：恢复类操作返回结构化结果 `{ code: ok|failed|skipped, python: ..., plugins: ... }`；UI 按组件分项展示；git-only 备份在列表与确认框中明确标注「代码回退点，不含依赖」。失败回滚与中断恢复共用同一套结果判断。

**验收**：注入 pip 回装失败时，结果为「代码已恢复 + 依赖恢复失败」，不显示完整成功；日志、任务状态、界面文案一致。

### R2 归档还原残留治理

**现状**：python_embeded 采用覆盖解压（backup.ts:485-498），备份后新增的包/文件不会被删除（代码目录靠 `alignGitToBackupCommit` 对齐，Python 目录没有等价机制）。

**实施**：Python 归档恢复改为「临时目录解压 → 校验 → 同卷原子替换」；替换前检查进程占用与磁盘空间；旧目录在验证成功后才删除，替换失败可退回。manifest 增加格式版本、组件清单与校验值；旧格式备份可识别，不满足新保证时明确降级提示。

**验收**：备份→装一个新 pip 包→还原归档后，该包不残留；模型/输出等排除数据不变；磁盘不足、归档损坏、文件占用时安全终止且不先破坏现有环境。

### R3 pending 保留语义（已核实的缺陷）

**现状**：`recoverPendingUpdate` 在 pip 回装失败时仅记日志（handlers.ts:726-734），随后仍执行 `clearPendingUpdate` 并返回成功「已恢复到升级前的环境」（handlers.ts:736-739）——部分失败被吞掉，且崩溃恢复入口被关闭。

**实施**：只有全部组件恢复成功才清除 pending；失败时保留标记，提供「重试（按实际目录状态执行，不盲目重复破坏性动作）/ 查看日志 / 明确放弃」三个入口。

**验收**：在依赖恢复处注入失败并重启应用，未完成操作仍被识别；重试不破坏已恢复的数据；放弃需显式确认。

### R4 备份环境身份（为 §7 多路径铺路）

**现状**：备份目录是 rootDir 的同级 `_comfyup_backups`，同级多环境会共用；manifest 无来源环境身份（backup.ts:12-14、types.ts BackupManifest）。

**实施**：为每个被管理的根目录生成稳定 `environmentId`，写入 manifest；默认只展示当前环境的备份；旧备份标「来源待确认」，不按所在目录静默绑定。跨环境恢复走显式导入。

**验收**：两个同级便携环境互不显示对方备份；旧数据不丢失、不误归属。

### R5 启动状态可信

**现状**：`launch` 发出 bat 命令即返回成功，前端立即置为运行中；脚本缺失、端口占用、进程秒退都会被误报为已启动。

**实施**：区分「命令已发送」与「服务已就绪」——以受管进程身份 + 退出事件 + HTTP 就绪探测（`/system` 或 `/queue`）组合确认；失败/超时给出原因与日志入口；停止操作只针对受管理实例，强杀作为明确标识的兜底。

**验收**：脚本缺失、端口被占、进程秒退、服务超时均不显示成功；不会误杀其他环境的 Python 进程。

### M0 首轮执行清单

- [ ] R3 先补失败复现回归测试（唯一已确认的现行缺陷，优先修复）
- [ ] R1/R2/R5 各补故障注入测试（复现先行，再实施）
- [ ] R4 定义 environmentId 与 manifest 迁移策略
- [ ] 将恢复与编排测试纳入统一 `npm test` 入口
- [ ] 在可丢弃的 Windows 便携环境完成故障注入验收
- [ ] 更新 UI 文案，准确说明备份与恢复边界

---

## 5. P0 详细设计：插件管理 + 插件级救援 + 工作流分析

### 5.1 范围与成功标准

| 做 | 不做（后续版本） |
|---|---|
| 插件清单 / 启用禁用 / 卸载（带快照救援） | 模型管理器（§10） |
| 插件安装 / 更新（git clone + pip） | 加速组件一键安装（§11） |
| 插件操作失败自动救援 + 崩溃恢复 | 插件市场 / 中文简介库（§12） |
| 工作流分析 → 缺失节点 → 批量安装 | 插件 install.py 自动执行（见 5.8） |

成功标准：
1. 安装/更新/卸载任一插件失败后，环境（插件目录 + Python 依赖版本）可一键恢复到操作前状态；
2. 主进程崩溃/强杀后重启，能检测到未完成的插件操作并恢复；
3. 给定工作流 JSON，能准确列出缺失节点及其来源插件，并批量安装（分析本身不联网、不安装，安装需用户勾选确认）；
4. 现有 61 项测试全部保持通过，新增功能全部有测试覆盖。

### 5.2 可复用基建

| 现有模块 | 已有能力 | P0 复用方式 |
|---|---|---|
| `core/backup.ts` | 7z 快照（`-mx0`）、manifest 原子写 + `.bak` 回退、孤儿扫描 | 插件快照沿用同套模式；孤儿扫描零改动免疫（见 5.3.2） |
| `core/env.ts` | spawn 封装（流式日志 + stderr 收集）、git 代理注入 | clone/fetch/pip 子进程直接沿用 |
| `core/git.ts` | checkoutRef / stashPush / popOwnedStash / currentRef | 插件仓库 commit 读取与更新流程 |
| `core/pip.ts` | freezeSnapshot / installSnapshot / requirementsHash / detectTorch / pythonExe | 救援的依赖还原直接用 `installSnapshot`；抽参数化安装函数（5.5.2） |
| `core/system.ts` | isComfyUIRunning / closeComfyUIProcesses | 变更型操作前运行检测 |
| `core/updateState.ts` | pending 状态落盘 / 读取 / 清除 | 插件操作照搬做崩溃恢复（采纳 M0-R3 的保留语义） |
| `ipc/handlers.ts` | ensureComfyUIClosed、beginOp/endOp 关窗拦截、日志/进度订阅 | 全部接入；`action` 参数放宽类型 |
| `tests/fake-env.mjs` | 假便携环境（本地 git 仓库 + 桩 python.exe） | 扩展假 custom_nodes 与工作流 fixture |

### 5.3 总体架构

#### 5.3.1 三阶段交付

```
阶段 A（纯本地，无网络依赖）v0.5.0
  插件清单 → 启用/禁用 → 卸载（快照）→ 救援记录页
阶段 B（联网）v0.6.0
  安装/更新 → 操作前自动快照 → 失败自动救援 → 崩溃恢复
          → 本体升级×插件联合预检（5.6）
阶段 C（联网 + 数据源）v0.7.0
  工作流解析 → 缺失节点检测 → 插件映射 → 批量安装
```

#### 5.3.2 磁盘布局：插件快照挂在现有备份目录的子目录

```
<ComfyUI 根目录>\..\_comfyup_backups\
├── bk_xxxxxxxxxx/ …              ← 现有本体备份，完全不动
├── manifest.json                 ← 现有本体清单，完全不动
└── plugins\                      ← 新增，插件操作专属
    ├── ops.json                  ← 插件操作记录（原子写 + .bak，照搬 backup.ts 模式）
    ├── _pending_op.json          ← 崩溃恢复标记（照搬 updateState.ts 模式）
    ├── _node_db.json             ← 阶段 C：extension-node-map 缓存
    ├── ps_1757200000_Impact-Pack\
    │   ├── manifest.json         ← 单次操作元数据（op/repoUrl/commitBefore/status…）
    │   ├── plugin.7z             ← 操作前插件目录快照（-mx0，秒级）
    │   └── pip_freeze.txt        ← 操作前 pip freeze（按需，见 5.5.4 快照矩阵）
    └── …
```

**为什么放子目录而不是新顶层 `bk_` 目录**：现有 `listOrphanBackups()` 只扫描备份根目录**顶层**的 `bk_` 前缀目录，嵌套在 `plugins/` 的内容天然不会被「清理残留」误删，现有安全逻辑零改动。

#### 5.3.3 启用/禁用：`DISABLED` 标记文件

ComfyUI 核心加载 custom_nodes 时跳过含 `DISABLED` 文件的目录（ComfyUI-Manager 同款约定）。禁用 = 写空文件；启用 = 删除。**不重命名目录**：不弄脏 git status、不受长路径/占用影响、ComfyUI 零适配。写删 DISABLED 在运行中也安全（下次启动生效），**开关操作不要求关闭 ComfyUI**。

### 5.4 数据结构（shared/types.ts 新增）

```ts
export interface PluginInfo {
  dirName: string;           // custom_nodes 下的目录名，即插件 id
  enabled: boolean;          // 无 DISABLED 文件
  repoUrl: string;           // git remote get-url origin，zip 手放为 ""
  commit: string;            // 短哈希，非 git 目录为 ""
  hasRequirements: boolean;
  hasInstallScript: boolean; // 存在 install.py（v1 不执行，仅提示）
  sizeBytes: number;
}

export type PluginOp = "install" | "update" | "uninstall" | "batch-install";

export interface PluginOpRecord {
  id: string;                // ps_<timestamp>_<dirName>
  pluginDir: string;
  op: PluginOp;
  repoUrl?: string;
  commitBefore: string;
  newPluginDirs?: string[];  // batch-install 新增的全部目录（救援逐一删除）
  hasDirSnapshot: boolean;
  hasPipSnapshot: boolean;
  createdAt: string;
  status: "done" | "rescued";
}

export interface PendingPluginOp {
  opRecordId: string;
  phase: "snapshot" | "mutate" | "deps"; // 与本体升级 pending phase 语义对齐
  startedAt: string;
}

export interface WorkflowAnalysisResult {
  totalNodes: number;
  missingNodes: string[];
  groups: { repoUrl: string; title: string; nodes: string[]; alreadyInstalled: boolean }[];
  unknownNodes: string[];    // node-db 映射不到，UI 给搜索链接
}
```

单次快照 `plugins/ps_xxx/manifest.json`：

```json
{
  "recordId": "ps_1757200000_Impact-Pack",
  "op": "update",
  "pluginDir": "ComfyUI-Impact-Pack",
  "repoUrl": "https://github.com/ltdrdata/ComfyUI-Impact-Pack",
  "commitBefore": "a1b2c3d",
  "hasDirSnapshot": true,
  "hasPipSnapshot": true
}
```

### 5.5 详细设计

#### 5.5.1 阶段 A：清单 / 开关 / 卸载 / 救援记录

**`listPlugins`**：扫描 `custom_nodes` 顶层目录（跳过 `__pycache__` 等非插件项），逐个读取 DISABLED 存在性、`git -C <dir> rev-parse --short HEAD`、`git -C <dir> remote get-url origin`、requirements / install.py 存在性。git 读取失败降级空串（zip 手放插件），不阻断列表；单个异常目录不导致整个列表失败。

**`togglePlugin(dirName, enable)`**：写/删 `DISABLED`。不检测运行状态（5.3.3）。

**`uninstallPlugin(dirName)`**：
1. `ensureComfyUIClosed(s, log, "卸载插件")`（删目录撞 Windows 文件锁）
2. 快照插件目录 → `plugin.7z`（`-mx0`）
3. `rm -rf` 插件目录
4. 写 op 记录（`hasDirSnapshot: true`，无 pip 快照）

**v1 不清理该插件的 site-packages 依赖**：自动 `pip uninstall -r` 有误删共享包风险（其他插件可能依赖同一包）。日志说明「通常无害，如需彻底清理可手动 pip uninstall」。版本漂移由救援/后续安装的 freeze 回装兜底。

**救援记录**：`listPluginOps` 读 ops.json；`rescuePluginOp(recordId)` 按 5.5.4 矩阵恢复并置 `status: "rescued"`；`deletePluginOp(recordId)` 删快照目录 + 记录（释放空间，二次确认）。

#### 5.5.2 阶段 B：安装 / 更新 / 自动救援 / 崩溃恢复

**pip 层前置重构**：现 `pip.installRequirements(s, log)` 绑死根目录 requirements。抽出参数化 `pipInstallFile(s, reqPath, log)`，原函数改为转发调用（现有测试守护行为不变）。

**install 流程**（日志频道 `plugin`）：

```
ensureComfyUIClosed → beginOp/controller
phase=snapshot：pip freeze 全量快照（插件目录尚不存在，无目录快照）
phase=mutate  ：git clone <url> custom_nodes/<name>（沿用 env.ts 代理注入）
phase=deps    ：有 requirements.txt → pipInstallFile；含 install.py 则日志警告未执行
成功：写 op 记录(done) → 清 pending → endOp
失败：自动执行救援 → 记录 status=rescued → 返回「已自动恢复到安装前状态」
```

**update 流程**：快照插件目录 + pip freeze + 记录 `commitBefore` → `git fetch` → checkout 远端分支最新 commit → requirements 哈希与更新前一致则跳过依赖安装（复用 requirementsHash 思路，按插件维度存哈希）。分支策略见 §16 开放问题。

**安装/更新前展示**（采纳 product-roadmap 安全约束）：显示来源 URL、目标版本、将执行的依赖操作；第三方插件安装属于执行外部代码，必须让用户看到来源与动作再确认。

#### 5.5.3 崩溃恢复与互斥

- **pending 落盘**：mutate 前写 `plugins/_pending_op.json`，每阶段推进更新。**清除语义采用 M0-R3 结论**：只有全部恢复成功才清除；部分失败保留标记并提供重试/放弃。插件页加载时检查，发现残留即页顶横幅「检测到上次插件操作未完成（安装 Impact-Pack，阶段：deps）→ [一键恢复]」。恢复：install/batch → 删目录 + freeze 回装；update/uninstall → 解压快照恢复目录；完成后记录 status=rescued。
- **互斥锁**：现有 `beginOp` 只计数不互斥。新增模块级 `pluginOpRunning` 布尔锁：插件变更型操作开始时若为 true 直接拒绝；同时在 `update`/`restoreBackup` 入口检查该锁（双向），避免「本体升级到一半又装插件」交叉污染。所有插件操作走 `beginOp()/endOp()`（关窗拦截自动生效）。

#### 5.5.4 自动救援（rescue）语义矩阵

| 操作 | 目录恢复 | Python 依赖恢复 |
|---|---|---|
| install 失败/救援 | 删除新 clone 的目录 | 有 pip 快照 → `pip.installSnapshot` 全量回装 |
| update 失败/救援 | 删目录 → 从 `plugin.7z` 重新解压 | 同上（仅装过依赖时才有快照） |
| uninstall 救援 | 从 `plugin.7z` 重新解压 | 不动（卸载本就没碰 pip） |
| batch 救援 | 逐一删除 `newPluginDirs` | 整批仅一次 freeze 回装 |

**依赖还原的诚实边界**：`pip install -r freeze` 能**修正版本漂移**（插件把 numpy/torch 顶掉的场合——这是主要风险方向），但**不删除**期间新装入的包（freeze 里没有的包 pip 不会卸）。多出的包通常无害（ComfyUI 不 import 就不生效），文档与日志如实说明。目录恢复采用「删了重解压」，用户在操作与救援之间手改过插件文件会丢——救援确认框提示。

#### 5.5.5 阶段 C：工作流分析 + 批量安装

```
选 workflow JSON（dialog.showOpenDialog）
→ 解析节点类型集合：
    API 格式：根对象按数字 id 键控，取每项 class_type
    UI 格式：nodes[].type
    自动判别，两种都兼容
→ 获取已注册节点全集：
    ComfyUI 运行中：GET http://127.0.0.1:<port>/object_info（默认 8188，
                    新增可选设置 comfyApiPort）
    未运行：UI 提供「启动 ComfyUI 并检测」（复用 launch，轮询 object_info 就绪）
→ 差集 = 缺失节点
→ 反查 node-db：ComfyUI-Manager 的 extension-node-map.json
    （仓库现归属 Comfy-Org，ltdrdata 旧地址重定向）
    构建 节点名 → 仓库 URL 反向索引，缓存 plugins/_node_db.json
    下载走代理配置，失败用过期缓存；支持手动「刷新节点库」
→ 按仓库分组返回 groups（单节点命中多仓库时并列展示），unknownNodes 单列
→ 用户勾选 → installMissingPlugins 逐仓库执行 install 流程
    （整批仅一次 pip freeze 快照 + 一条 batch-install 救援记录）
```

原则：**以 `/object_info` 为准，不静态猜插件源码**（动态注册场景静态扫不准）；分析步骤不执行节点代码、不联网安装，映射不上的节点标「未知来源」给搜索链接，不瞎猜不误报。node-db 映射结果展示「来源与确定性」，多仓库命中时并列呈现让用户选。

### 5.6 本体升级 × 插件的联合点（轻量联合快照）

本体升级流程（`update` handler）在步骤 0 追加：调用 `listPlugins` 将**插件清单快照**（目录名/commit/启用状态）写入本次升级的 pending 与备份 manifest（纯 json，不打包）。升级完成后展示 diff：「本次升级未动你的插件（23 个），其中 2 个处于禁用状态」。这以最小成本兑现 product-roadmap M2-03「联合快照」的核心价值——升级对插件的影响可核对；完整的组件级联合快照待 R1/R2 落地后在 v1.x 评估。

### 5.7 IPC 通道一览

| 通道 | 参数 | 返回 | 阶段 |
|---|---|---|---|
| `listPlugins` | – | `PluginInfo[]` | A |
| `togglePlugin` | `dirName, enable` | `{success, message}` | A |
| `uninstallPlugin` | `dirName` | `OpResult` | A |
| `listPluginOps` | – | `PluginOpRecord[]` | A |
| `rescuePluginOp` | `recordId` | `OpResult` | A |
| `deletePluginOp` | `recordId` | `{success}` | A |
| `installPlugin` | `repoUrl` | `OpResult` | B |
| `updatePlugin` | `dirName` | `OpResult` | B |
| `getPendingPluginOp` | – | `PendingPluginOp \| null` | B |
| `recoverPendingPluginOp` | – | `OpResult` | B |
| `analyzeWorkflow` | `jsonPath` | `WorkflowAnalysisResult` | C |
| `installMissingPlugins` | `repoUrls: string[]` | `OpResult` | C |
| `refreshNodeDb` | – | `{count, updatedAt}` | C |

日志/进度订阅复用现有机制，频道名 `plugin`。`ensureComfyUIClosed` 的 `action` 参数放宽为字符串联合（新增「卸载插件」「安装插件」「更新插件」「批量安装」）。

### 5.8 代码落点与 UI

```
src/main/
├── core/plugins.ts          新增：扫描/开关/快照/救援核心（A+B）
├── core/pluginState.ts      新增：ops.json + pending 标记（照搬 updateState.ts）
├── core/workflow.ts         新增：workflow 解析 + object_info + 差集（C）
├── core/nodeDb.ts           新增：extension-node-map 下载/缓存/反向索引（C）
├── ipc/pluginHandlers.ts    新增：5.7 全部通道
├── core/pip.ts              修改：抽 pipInstallFile
├── ipc/handlers.ts          修改：ensureComfyUIClosed 文案参数、互斥锁、联合清单（5.6）
└── core/settings.ts         修改：新增可选 comfyApiPort（默认 8188）
src/renderer/pages/Plugins.vue  新增：插件页
src/shared/types.ts             修改：5.4 类型
src/main/preload.ts             修改：暴露新通道
tests/plugins.test.mjs          新增：P0 测试
```

```
┌────────────────────────────────────────────────┐
│ [刷新] [从 Git 安装…] [分析工作流…] [刷新节点库]      │
│ ⚠ 检测到上次插件操作未完成 → [一键恢复]（有 pending 才显示）│
│ ┌ 已安装 (23) ──────────────────────────────┐ │
│ │ 🔘 ComfyUI-Impact-Pack   a1b2c3d  [更新][卸载] │ │
│ │ ⛔ 已禁用 xxx-node                [启用][卸载] │ │
│ ├ 救援记录 (2) ─────────────────────────────┤ │
│ │ ps_… update Impact-Pack · 已救援   [删除记录]  │ │
│ └───────────────────────────────────────────┘ │
│ 分析结果弹层：缺失节点按仓库分组 → 勾选 → [批量安装]   │
└────────────────────────────────────────────────┘
```

日志与进度条复用 LogPanel / ProgressBar。

### 5.9 安全边界与 v1 明确不做

- **「数据永不覆盖」承诺不变**：本体备份 `EXCLUDE_DIRS`（含 `custom_nodes`）不动；插件变更是显式独立操作，有自己的快照体系（`plugins/`），两套体系互不感知（孤儿清理天然免疫，5.3.2）。
- **文件锁**：变更型操作强制 ComfyUI 已关闭（复用弹窗 + 自动关闭）；开关除外。
- **互斥**：插件操作与本体升级/还原双向互斥（5.5.3）。
- **网络降级**：clone 失败 → 明确报错并清理残留目录；node-db 失败 → 用过期缓存并提示时间。
- **磁盘占用**：`-mx0` 纯存储快照，单插件通常 <50MB 秒级完成；`deletePluginOp` 手动释放。
- **扫描不执行**：listPlugins / 工作流分析只读文件与 git 元数据，绝不执行插件内任何代码。

| v1 不做 | 原因 | 提示方式 |
|---|---|---|
| 执行插件 `install.py` | 任意脚本执行风险高 | 列表标记「含 install.py，未自动执行」 |
| 卸载清理 site-packages | 误删共享包风险 | 日志说明 + 手动命令 |
| pip 差量回滚 | 全量回装已验证、低频可接受 | v2 优化项 |
| git-lfs 大文件插件 | 极少数 | clone 报错信息透传 |

### 5.10 P0 测试计划

`fake-env.mjs` 扩展：假 `custom_nodes` 放真 git 仓库（本地路径可作 clone 源）；桩 python 已支持 pip install/freeze 模拟；object_info 测试用 Node http server 返回 fixture（`workflow.ts` baseUrl 可注入）。

| 阶段 | 断言 |
|---|---|
| A | listPlugins 识别目录/DISABLED/commit/repoUrl；toggle 写删 DISABLED；卸载后快照存在且目录消失；rescue 后目录逐字节一致；plugins/ 存在时 listOrphanBackups 仍为空；本体 manifest 不受影响 |
| B | install 本地路径 clone 成功 + done 记录；requirements 经桩 python 安装；注入 pip 失败 → 目录移除 + status=rescued + freeze 复原；手写 `_pending_op.json` 模拟崩溃 → recover 清理并记录；部分恢复失败时 pending **不被清除**（R3 语义）；update 拉到新 commit；requirements 哈希一致跳过安装 |
| C | UI/API 两种 workflow fixture 解析正确；差集正确；反向索引分组正确（含多仓库命中）；unknownNodes 列出；batch 失败逐一删除 newPluginDirs |

现有 61 项断言零改动通过为硬性门槛。

---

## 6. P1：国内镜像加速（v0.8.0）

**目标**：无代理用户也能完成本体更新、插件安装、依赖安装、节点库刷新。

**设计**：为每类网络操作定义「线路列表」，依次尝试直至成功，日志列出每条线路结果，全部失败才报错：

| 操作 | 线路顺序 | 实现方式 |
|---|---|---|
| 本体 git fetch | 直连+用户代理 → ghproxy 类镜像 → 备用镜像 | 不改 remote，`git fetch <url> <refspec>` 直接按 URL 拉取；tags/heads refspec 固定 |
| 插件 git clone | GitHub 原始 URL（+代理） → 镜像前缀重写 URL | URL 重写为纯函数，便于单测 |
| pip 安装 | 官方源 → 用户选择的国内源（清华/阿里） | `pipInstallFile` 加 `-i` 参数，settings 增 pipIndexUrl |
| node-db 下载 | raw.githubusercontent（+代理） → 镜像前缀 | 与 clone 共用重写函数 |

设置页新增「网络」区：镜像线路（自动/自定义）、pip 源选择；现有代理配置保留并参与第一条线路。

**复用**：env.ts 的 spawn/代理注入不变，只是多一层线路编排。**工作量**：约 2 天。**测试**：URL 重写纯函数单测；fake-env 模拟远端不可达时的降级顺序；`-i` 参数透传断言。

---

## 7. P1：多路径管理与环境身份（v0.9.0）

**目标**：一个启动器管理多个便携整合包（TE v7.2.1 同款），并落地 M0-R4 的环境身份。

**设计**：
- **数据**：`AppSettings` 迁移为 `{ profiles: [{ id(=environmentId), name, rootDir, note, createdAt }], activeProfileId }`；`loadSettings()` 检测旧格式自动迁移（现有 rootDir → 默认 profile），单向迁移不做降级。
- **切换语义**：所有 handler 已统一走 `currentSettings.rootDir`——切换 profile = 替换内存 currentSettings + 作废全部缓存（detect/systemInfo）+ UI 全量刷新。备份目录是 rootDir 的同级目录，天然按包隔离。
- **备份身份**（R4 落地）：manifest 校验 environmentId，不匹配的备份不直接展示，走显式导入。
- **约束**：`busyOps > 0 || pluginOpRunning` 时禁止切换；操作锁、运行状态、日志频道均按环境隔离。
- **版本角标**：profile 列表惰性读取各包 `git currentRef`（缓存 60s），实现 TE 的「便捷显示多包版本」。
- **UI**：顶栏 profile 下拉（名称+版本），管理弹窗（增删改名/备注，复用 `searchComfyUIPaths` 自动发现）。

**工作量**：2~3 天。**测试**：settings 迁移；切换后 detect/listBackups 隔离；跨环境备份不误归属；操作中切换被拒。

---

## 8. P1：启动配置档案与启动状态（v0.10.0）

**目标**：TE「多模式启动」；同时把 M0-R5 的启动状态语义产品化。

**v1 设计（启动配置档案）**：
- 数据：`launchProfiles: [{ id, name, base: "gpu"|"cpu"|"custom", extraArgs: string[], port?, listenAddr?, autoOpenBrowser?, env: {} }]`，默认只监听本机，对外监听给风险说明。
- `custom` 模式绕过 bat，直接 `python_embeded\python.exe -s ComfyUI\main.py <extraArgs>`（portable 官方 bat 本质即此）；gpu/cpu 保留现有 bat 调用并透传参数。
- **用参数数组而非不受控的命令字符串**执行；端口与保留参数校验；不假设所有 ComfyUI 版本支持同一参数，不支持时给明确反馈。
- 状态展示（R5 复用）：启动中 / 已就绪（HTTP 探测通过）/ 已退出（含退出码与耗时）/ 失败；就绪后提供「打开网页」。
- 运行日志：实时查看、搜索、复制、导出；滚动上限防止无限增长；大型日志不阻塞 UI。

**v2 设计（启动配置绑定插件子集，TE「智能筛选」近似）**：
- 配置可勾选「本次启用哪些插件」→ 启动前预览启禁变化 → 批量写/删 DISABLED，退出后恢复。
- 风险：launcher 需持有进程生命周期，改动清单落盘（pending 模式），崩溃后下次启动先恢复；操作期间加锁防并发启动。
- 明确提示：节点启禁**不提供 Python 依赖隔离**。
- 定位为高风险低频，放在所有 P2 之后。

**工作量**：v1 约 3~4 天（含 R5 状态机产品化）；v2 约 3 天。

---

## 9. P1：环境健康报告（v0.10.0）

**目标**：超越 TE 的「能不能跑」诊断——区分「文件存在」与「实际可用」。

**检查项**：Python 可执行性与版本；Torch **实际 import** 与 CUDA 可用性（`torch.cuda.is_available()`）、Torch CUDA 构建版本；可获取时的 GPU/驱动信息；`pip check` 冲突报告；git 状态、磁盘空间、关键目录权限、代理连通性。

**规则**：结果分通过 / 警告 / 失败 / 未检测四态；检测命令有超时且不改环境；报告导出前脱敏（令牌、代理认证、敏感路径）并允许预览；先诊断给建议，**不默认自动修复**（自动修复属于 §11 加速组件，显式入口）。

**验收**：缺包、Torch 导入失败、CUDA 不可用、依赖冲突可分别解释；诊断自身超时不阻塞应用；导出样本无敏感信息。

**工作量**：2~3 天。

---

## 10. P2：模型/LoRA 管理器（v1.1.0）

**目标**：TE v7.0.0 同款——直观展示 models 目录、查重、预览、备注。

**设计**：
- **扫描**：`ComfyUI/models` 标准子目录集（checkpoints / loras / vae / embeddings / controlnet / upscale_models / clip 等），按类型分页列出 safetensors/ckpt/pt/bin/sft，含大小与修改时间；增量扫描 + 缓存，异常目录不导致整体失败。
- **查重**：v1 用「文件名相同 + 大小相同」双重启发式，跨类型目录扫描；sha256 深度校验（大文件慢）作为单文件手动操作。
- **预览/元数据**：读取同名 `.preview.png/.jpg` 与 civitai 格式 `.json`（含触发词/简介）；C 站在线匹配（文件名搜索 API）放 v2，hash 精确匹配需 sha256，成本高。
- **备注**：本地 json 库（放 `_comfyup_backups/models_meta.json`，不污染 models 目录）。
- **操作**：打开所在目录、删除（回收站 + 二次确认）、备注。**v1 不做重命名/移动**（工作流引用路径会断）；不自动移动或删除任何模型。
- **IPC**：`listModels(kind)` / `deleteModel` / `setModelNote` / `findDuplicateModels`。

**工作量**：3~4 天。**测试**：假 models 树 fixture（重名不同尺寸/同尺寸不同名/预览文件配对）。

---

## 11. P2：加速组件一键安装（v1.2.0）

**目标**：TE「新手福音」——SageAttention / xformers / Triton-Windows / Nunchaku / llama-cpp / torch 升级一键完成。

**设计**：
- **组件轮表**：维护 json 轮表（组件 × torch 版本 × CUDA 版本 × Python 版本 → wheel URL），安装前用 §9 健康报告的探测能力确定环境（`torch.version.cuda`、torch import 实测、Python 版本、GPU 架构）；**兼容性不满足时拒绝安装并解释**，不做没有兼容依据的「一键修复」。
- **救援基建直接复用**：加速组件安装本质是「环境变更操作」——操作前 pip freeze 快照 → 安装 → 失败自动回装，记录进 ops.json（`op: "env-component"`）。P0 的框架在此兑现复利。
- **torch 升级**：最高风险（替换整个运行时），强制要求先整目录备份（复用 createManualBackup），否则拒绝执行。
- **网络**：轮表里的 wheel 多托管在 GitHub release，走 §6 镜像线路。

**工作量**：4~5 天（轮表维护是长期成本，注明各组件上游发布节奏）。**测试**：轮表匹配纯函数；快照/回装复用阶段 B 测试路径。

---

## 12. P2：插件浏览 / 搜索（v1.3.0，依赖数据源决策）

**目标**：TE 插件市场的「发现」能力（不复制其「免代理私服」，§6 镜像已达成同等效果）。

**设计**：
- 数据源候选：ComfyUI-Manager 的 extension db（英文、活跃、可自动化）；TE 中文简介库为私有数据**不可用**；社区中文翻译项目的存在性需在 v0.7.0 后专项调研。
- 功能：搜索 / 分类 / 一键安装（**完全复用 P0 install 流程**）/ 已装检测（repoUrl 对齐）。
- 若无中文数据源：先做「英文简介 + 搜索」，中文简介留数据接口。

**前置依赖**：P0 阶段 C 的 node-db 基建（下载/缓存/镜像）。**工作量**：约 3 天 + 数据源调研。

---

## 13. P2：多环境共享模型目录（v1.3.0，依赖 §7 多路径）

**目标**：NB 启动器同款——多个整合包共用一份模型目录，省磁盘。

**设计**：ComfyUI 官方支持 `extra_model_paths.yaml`。为每个 profile 提供开关「使用共享模型目录」→ 生成/更新该 profile 的 `ComfyUI/extra_model_paths.yaml` 指向共享目录（或另一 profile 的 models）。**修改既有配置前备份原 yaml**；UI 展示占用与路径可用性；路径不可用给可理解提示，配置失败可回退；不自动移动或删除模型。

**安全性**：该文件是 ComfyUI git 仓库内的未跟踪文件，本体升级不受影响（P0 已有「不 clean untracked」的设计）。**工作量**：1~2 天。

---

## 14. 整体质量策略与发布门槛

### 14.1 测试分层

1. **单元测试**：恢复结果判断、状态机、URL 重写、参数校验、environmentId 迁移。
2. **临时目录集成测试**：真实 git 仓库、归档/恢复、文件差异、损坏与中断（现有 `core.test.mjs` / `recovery.test.mjs` 模式扩展；统一纳入 `npm test` 入口）。
3. **IPC 编排测试**：覆盖上层成功/失败判断，避免只测核心函数而遗漏业务分支。
4. **Windows 真实环境验收**：在一次性可丢弃环境验证启动、Torch、pip 和恢复，不碰用户生产环境。
5. **界面验收**：状态、错误提示、取消/重试、日志一致性。

### 14.2 必测异常矩阵

git 获取失败、pip 中途失败、网络断开、磁盘不足、归档/manifest 损坏、进程占用、端口冲突、解释器缺失、应用在备份/恢复/替换中退出、同级多环境、旧格式迁移、路径含空格/中文、非管理员运行、GPU 不可用、Torch 导入异常、依赖冲突。

### 14.3 发布硬门槛

- 故障场景下**不得误报完整成功**（M0-R1/R3 的直接延伸）。
- 备份范围内恢复结果可验证；范围外数据（models/output/input/user）零非预期变更。
- 失败任务有日志及明确的「继续恢复 / 放弃」入口。
- 不因当前环境操作改动其他环境。
- 测试、类型检查、构建有记录；未覆盖的平台/环境明确列出。
- 恢复测试未通过前，UI 与 README 不出现「完整还原」「无损更新」等绝对承诺。
- 每个功能的专项测试要点内嵌于 §4~§13；全局门槛：**既有测试零回退**。
- 所有变更型操作统一走「快照 → 变更 → 失败救援 → 崩溃恢复」框架，不允许绕过框架的直接写操作。

---

## 15. 里程碑总表

| 版本 | 内容 | 预估（人日） |
|---|---|---|
| v0.4.0 | **M0 可靠性基线**（R1~R5 + 故障注入验收） | 6~10 |
| v0.5.0 | P0 阶段 A（清单/开关/卸载/救援记录） | 2~3 |
| v0.6.0 | P0 阶段 B（安装/更新/自动救援/崩溃恢复/互斥锁/联合预检） | 3~4 |
| v0.7.0 | P0 阶段 C（工作流分析/node-db/批量安装） | 2~3 |
| v0.8.0 | P1 国内镜像 | 2 |
| v0.9.0 | P1 多路径管理 + 环境身份 | 2~3 |
| v0.10.0 | P1 启动配置档案 + 启动状态 + 健康报告 | 5~7 |
| v1.1.0 | P2 模型/LoRA 管理器 | 3~4 |
| v1.2.0 | P2 加速组件一键安装 | 4~5 |
| v1.3.0 | P2 插件浏览 + 共享模型目录（+启动插件子集 v2 视情况） | 4~6 |

全量合计约 33~47 人日。**v0.7.0（约 13~20 人日处）即同时拥有「最扎实的安全基建」与「TE 最核心的插件三件套」。**

---

## 16. 风险与开放问题

### 16.1 风险

| 风险 | 缓解 |
|---|---|
| node-db 结构变化（上游改版） | 缓存 + 版本字段 + 解析失败降级 unknownNodes 全量 |
| pip freeze 回装不删多余包（5.5.4 边界） | 已如实文档化；v2 差量回滚 |
| 组件轮表过时（上游发新版） | 轮表 json 化便于热更；匹配失败给手动命令 |
| 插件中文简介库无公开数据源 | §12 先做英文搜索，接口留位 |
| 救援覆盖用户手改的插件文件 | 救援确认框明示 |
| R2 同卷替换在杀软/占用下失败 | 替换前占用检查 + 旧目录保留退回 + 失败明确报因 |

### 16.2 开放问题（开发中拍板，不阻塞开工）

1. **node-db 来源**：倾向运行时从 GitHub 拉取（走代理/镜像，本地缓存）而非内置静态快照——始终新鲜、代码少；网络差用户有 object_info 兜底。
2. **update 分支策略**：倾向记录安装时的分支并跟随同名远端分支，避免上游换默认分支导致意外大版本跳跃。
3. **多仓库命中排序**：按 node-db 热度字段（若有）或仓库名，阶段 C 时看数据质量定。
4. **共享模型目录写回策略**：直接生成 yaml 还是「预览 diff 再应用」，v1.3 设计时定。
5. **R2 归档替换的事务边界**：同卷 rename 原子性与杀软干预的组合处理，M0 实施时以故障注入实测定方案。

---

## 17. 附录：调研来源汇总

> 检索时间 2026-09-07；B 站页面有反爬，视频简介经网页阅读器抓取；linux.do 页面 403，内容来自搜索摘要。来源为公开宣传资料，仅作产品参考，不作为 TE 实现效果的核验依据。

**TE 启动器（作者 TETAE，B 站系列发布视频）**
1. v3.0 中文简介库：<https://www.bilibili.com/video/BV1B6WQznEGs/>
2. v5.0 救援模式：<https://www.bilibili.com/video/BV1Jis2zrENc/>
3. v6.0 / v6.3（linux.do 讨论帖）：<https://linux.do/t/topic/1120280>
4. v6.8 一键装 xformers + 全链路救援 + SageAttention：<https://www.bilibili.com/video/BV1BUBjBMErP/>
5. v7.0.0 模型/LoRA 管理器：<https://www.bilibili.com/video/BV1pcc7zzE9o/> · <https://post.smzdm.com/p/ad7xwqrd>
6. v7.1.0 TE 插件市场：<https://www.bilibili.com/video/BV1RpXpBnEGL/>
7. v7.2.1 多路径 + 多线路镜像 + 一键安装组件全名单：<https://www.bilibili.com/video/BV18z3Q6oEtq/> · <https://www.zhihu.com/pin/2067591830494095114>

**竞品与生态参考**
8. TE / NB 启动器对比（含 88.8 元收费信息、共享模型目录）：<https://www.mooyan.me/ai/comfyui.html>
9. ComfyNexus（同赛道开源项目）：<https://github.com/Allen-xxa/ComfyNexus>
10. ComfyUI-Manager（node-db 数据源、DISABLED 约定同源）：<https://github.com/ltdrdata/ComfyUI-Manager>
