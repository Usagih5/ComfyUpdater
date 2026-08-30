<div align="center">

# 🎨 ComfyUpdater

**为 Windows 官方便携版 ComfyUI 打造的安全升级管理器**

[![Platform](https://img.shields.io/badge/platform-Windows-blue.svg)](https://www.microsoft.com/windows)
[![Electron](https://img.shields.io/badge/Electron-35-47848F.svg)](https://www.electronjs.org/)
[![Vue](https://img.shields.io/badge/Vue-3-42B883.svg)](https://vuejs.org/)
[![License](https://img.shields.io/badge/license-self--hosted-lightgrey.svg)](#-许可)

**核心理念：安全升级 · 随时回退 · 数据零丢失** 🛡️

</div>

---

## ✨ 它解决什么问题

手动升级便携版 ComfyUI 要敲一堆命令：`git fetch`、`git checkout`、`pip install`，还要配代理、担心升级失败后回不去。

ComfyUpdater 把这些流程包装成一个桌面应用：

- 🔄 **一键升级** — 选版本 → 点升级 → 自动备份 + 切换 + 装依赖
- ↩️ **随时回退** — 升级失败自动回滚，或手动还原到任意备份点
- 💾 **数据安全** — 模型、出图、工作流**永不覆盖**

> 它是便携版的「包装 + 管理层」，**不修改** ComfyUI 原有目录结构和 `update` 脚本逻辑。

---

## 🚀 功能一览

| | 功能 | 说明 |
|---|---|---|
| 📁 | **目录探测** | 自动识别 `python_embeded`、`ComfyUI` git 仓库、`update` 脚本并环境自检 |
| 🌐 | **代理配置** | UI 设置 git 代理（默认 `127.0.0.1:7897`），仅作用于当前仓库，不污染全局 |
| 🏷️ | **版本列表** | fetch tags 展示全部版本，标记当前 HEAD / 稳定 / 开发版，支持搜索 |
| ⬆️ | **一键升级** | 可选「仅代码」或「代码 + 依赖」，升级前自动备份 + pip 快照 |
| 🩺 | **升级前置体检** | ComfyUI 运行检测（可选自动关闭并继续）、磁盘空间预检、数据目录保护预演 |
| ⚡ | **智能依赖更新** | `requirements.txt` 未变化时自动跳过 pip 安装，重复升级省去漫长等待 |
| ↩️ | **还原回滚** | 轻量（git-only）或整目录还原，失败自动兜底回滚到**升级前的精确 commit** |
| 💾 | **备份管理** | 历史列表（时间 / 版本 / 大小 / **耗时**），可还原（含二次确认）、可删除 |
| 🧹 | **残留清理** | 扫描并清理备份中断留下的半成品目录，避免白白占空间 |
| 📊 | **实时进度** | 备份 / 还原 / 升级全程进度条 + 阶段提示 + 实时日志 |
| 🔍 | **环境自检** | 检测 git、python、torch 是否完好，给出修复建议 |
| ▶️ | **一键启动** | 直接调用 `run_nvidia_gpu.bat` / `run_cpu.bat` |

---

## 📦 安装与使用

### 环境要求

- ✅ Node.js 18+（主进程使用 ESM）
- ✅ 已安装 [7-Zip](https://www.7-zip.org/)（系统 PATH 或便携版自带）
- ✅ ComfyUI 官方便携版目录（含 `python_embeded`、`ComfyUI`、各类 `update` 脚本）

### 开发模式

```bash
npm install          # 安装依赖
npm run dev          # Vite + Electron 热重载开发
npm test             # 核心回归测试（61 项断言：备份/还原/回滚/保护检测…）
```

> `npm test` 会在 `tests/.tmp` 自动搭建一套假便携环境（本地 git 仓库 + 桩 python.exe），
> 跑完自动删除，不占空间、不需要真实 ComfyUI。

### 构建打包

```bash
npm run build        # 构建主进程 + 渲染进程
npm run dist         # electron-builder 打包 Windows 安装包
```

---

## 📖 操作指引

<details>
<summary><b>1️⃣ 配置</b></summary>

打开「设置」页，填写：

- **ComfyUI 根目录**（默认 `O:\ComfyUI_cu126`）
- **代理地址**（可选，访问 GitHub 建议开启）

保存后自动执行环境自检。

</details>

<details>
<summary><b>2️⃣ 选版本</b></summary>

在「版本」页点击「刷新版本列表」，搜索或选择目标版本：

- 🟢 **稳定版** — 形如 `v0.x.x`
- 🟡 **开发版** — `master`

勾选是否更新依赖、是否整目录备份。

</details>

<details>
<summary><b>3️⃣ 升级</b></summary>

点击「开始升级」，流程自动执行：

```
整目录备份 → pip 快照 → git 切换 → 依赖回装
```

进度条与日志实时可见。

</details>

<details>
<summary><b>4️⃣ 还原</b></summary>

在「备份」页预览历史备份（版本 / 时间 / 大小 / 耗时），点击「还原」。

会弹出确认框，明确列出会改动与不会改动的内容，确认后执行。

</details>

<details>
<summary><b>5️⃣ 启动</b></summary>

顶栏或「概览」页点击「启动 (GPU)」，直接调用 `run_nvidia_gpu.bat`。

</details>

> 💡 **版本号说明**：`v0.22.0 (+83)` 表示基于 `v0.22.0` 又领先 83 个提交。官方便携版默认不在精确 tag 上（detached HEAD），这种格式比一长串 commit 哈希更易读。

---

## 🛡️ 数据安全

### 备份包含什么

```
bk_xxxxxxxxxx/
├── ComfyUI.7z          ← ComfyUI 代码
├── python_embeded.7z   ← Python 依赖环境（torch 等）
├── pip_freeze.txt      ← pip 清单快照
└── manifest.json       ← 元信息（版本 / tag / torch / 耗时）
```

### 备份**排除**什么（永不覆盖）

| 目录 | 内容 |
|---|---|
| `models/` | 🎯 你的模型 |
| `output/` | 🖼️ 生成的图片 |
| `input/` | 📥 输入文件 |
| `user/` | ⚙️ 工作流与设置 |
| `custom_nodes/` | 🧩 自定义节点 |

> ⚠️ **注意**：自定义节点的**本体**不会被备份，但节点安装的 **Python 依赖**（在 `site-packages` 中）会被备份。还原后若节点报缺少依赖，需手动重装。

### 备份存放位置

```
<ComfyUI 根目录>\..\_comfyup_backups\
```

例如 `O:\_comfyup_backups\`，**不污染 ComfyUI 目录本身**。

---

## ⚡ 备份为什么快

`python_embeded/Lib/site-packages` 里绝大部分是 torch / CUDA 的 `.dll`、`.pyd`、`.lib`——这些是**已经压缩或本就不可压缩的二进制**。

用 7z 默认压缩级别去压它们：

- 🐌 速度只有 **1~5 MB/s**
- 📉 压缩率几乎为 **0**（压完跟没压一样大）

改为**仅存储不压缩**（`-mx0`）后：

| | 耗时 | 体积 |
|---|---|---|
| 默认压缩（`-mx5`） | 3158 ms | 80.0 MB |
| **仅存储（`-mx0`）** | **74 ms** | **80.0 MB** |

**体积相同，速度快 42 倍** — 这是纯粹的双赢，不需要在速度与体积间妥协。

---

## 🔧 设计来源

本工具的备份与回滚策略参考了社区方案，并结合便携版特点做了取舍：

- **版本切换**借鉴 [ComfyUI-Manager](https://github.com/ltdrdata/ComfyUI-Manager) 的 `switch` 逻辑：`git stash` + `git checkout <tag>` + `git clean -fd`，仅作用于 ComfyUI 代码目录。
- **备份分两级**：
  - 🪶 **轻量（git-only）** — 登记 tag + commit + pip freeze 快照，零拷贝，用于日常回退
  - 📦 **整目录** — 7z 打包代码 + `python_embeded`，作为关键更新兜底
- **失败兜底** — 任一环节失败自动回滚：先切回**升级前的精确 commit**（而非 `master`，避免被扔到开发分支），再还原本次创建的备份。代码回滚与文件还原彼此独立，前者失败也会尝试后者。
- **数据安全** — 数据目录作为 7z 排除项，还原时不覆盖。

界面采用深色科技风（Glassmorphism + Neon Cyan），支持深 / 浅色主题，可在顶栏切换。

---

## 📁 目录结构

```
src/
├── main/                      Electron 主进程（封装所有危险操作）
│   ├── index.ts               窗口创建、单实例锁、IPC 注册
│   ├── ipc/handlers.ts        IPC 通道：detect / update / backup / restore ...
│   └── core/
│       ├── env.ts             代理注入、spawn 封装（流式日志 + stderr 收集）
│       ├── git.ts             fetch / checkout / tags / 代理注入 / 回滚切换
│       ├── pip.ts             freeze 快照、依赖回装、torch 探测
│       ├── backup.ts          7z 备份 / 还原 / 孤儿清理 / manifest 读写
│       ├── detector.ts        目录识别、python / torch 探测、环境自检
│       └── launcher.ts        调用 run_nvidia_gpu.bat / run_cpu.bat
├── renderer/                  Vue 3 渲染进程（仅展示与发指令）
│   ├── pages/                 Dashboard / Versions / Backups / Settings / Help
│   ├── components/            LogPanel / StatusBar ...
│   ├── directives/            v-reveal 入场动画指令
│   └── composables/useApi.ts  封装 window.api IPC 调用
└── shared/types.ts            共享类型定义
tests/                         回归测试（npm test：假环境自动搭建 / 跑完自动清理）
├── fake-env.mjs               假便携环境搭建（本地 git 仓库 + 数据哨兵）
├── fakepython.cs + 编译产物   桩 python.exe（--version / pip freeze / pip install）
└── core.test.mjs              61 项核心断言（备份/还原/回滚/保护检测/运行检测…）
```

---

## ❓ 常见问题

<details>
<summary><b>升级会动到我的模型 / 出图吗？</b></summary>

不会。备份时 7z 会排除 `models`、`output`、`input`、`user`、`custom_nodes`，仅备份代码与依赖环境。还原时同样不覆盖这些目录。

实测验证：升级、失败回滚、手动还原三种场景下，上述目录全部完好。

</details>

<details>
<summary><b>还原会破坏我的环境吗？</b></summary>

还原前会弹出确认框，明确列出会改动与不会改动的内容：

- ✅ **会覆盖**：ComfyUI 代码、python 依赖环境
- ⛔ **不会动**：models、output、input、user、custom_nodes

还原后还会自动对齐 git 版本，清理升级后新增的残留文件。

</details>

<details>
<summary><b>备份列表里的「清理残留」是什么？</b></summary>

备份是先拷贝文件、最后才写清单。若中途被中断（进程被杀、崩溃、开发模式热重载），半成品目录会留在磁盘上：不出现在列表里，普通删除也删不掉，只会占空间。

「清理残留」扫描这类目录，确认后删除。只认 `bk_` 前缀且清单中无记录的目录，**不会碰正常备份**。

</details>

<details>
<summary><b>为什么提示「ComfyUI 正在运行，请先关闭」？</b></summary>

升级和还原会覆盖 `python_embeded` 里的可执行文件与 `site-packages` 中的依赖模块，Windows 会锁定运行中的进程文件——带锁操作必然失败，甚至产出混合状态。程序在升级/还原前会自动检测 `python_embeded` 下是否有进程在运行（手动备份是只读的，不受影响）：版本页自检会黄牌提醒；点「开始升级」时若仍在运行，会弹窗让你选择**「自动关闭并继续」**或取消——自动关闭只结束 ComfyUI 相关进程，工作流已自动保存在 user 目录不受影响。

</details>

<details>
<summary><b>备份前的「磁盘预检」是什么？</b></summary>

整目录备份会把 ComfyUI 代码与 `python_embeded` 完整复制一份。备份开始前程序会统计源目录体积并检查备份盘剩余空间：空间不足时直接报错终止（而不是让 7z 写到一半失败），剩余空间低于需求 1.3 倍时会给出清理旧备份的提醒。

</details>

<details>
<summary><b>为什么有时升级会「跳过依赖安装」？</b></summary>

程序会记录每次成功安装依赖时 `requirements.txt` 的哈希。若本次升级目标的依赖清单与上次成功安装时完全一致，pip 检查必然无事可做，直接跳过——便携版全量依赖检查动辄几分钟，这一步能省掉大部分重复升级的耗时。换了版本（清单不同）时会照常安装。

</details>

<details>
<summary><b>操作进行中关闭窗口会怎样？</b></summary>

升级 / 备份 / 还原进行中时关闭主窗口会弹出确认框：中途杀掉进程会让 git 或 7z 半途而废。选择「等待完成」继续操作，「强制退出」则自行承担中断风险。

</details>

<details>
<summary><b>git fetch 失败怎么办？</b></summary>

日志会显示 git 的真实报错（例如 `Failed to connect to github.com port 443 via 127.0.0.1`）。

fetch 失败时版本列表会**自动改用本地已有的 tag**，浏览和切换不受影响（只是看不到最新版本）。

常见原因：**代理软件已关闭，但 git 配置里还残留着代理地址**。检查并清除：

```bash
git config --get http.proxy           # 查看仓库级代理
git config --global --get http.proxy  # 查看全局代理

git config --global --unset http.proxy
git config --global --unset https.proxy
```

程序在未配置代理时会自动清空**仓库级**代理；全局配置需手动清除。

</details>

<details>
<summary><b>官方 zip 安装没有 git 仓库，能升级吗？</b></summary>

不能通过 git 切换升级（需要先在 ComfyUI 子目录初始化 git 仓库并关联官方仓库）。

但备份、还原、启动 ComfyUI 仍可正常使用。

</details>

---

## 📄 许可

自用工具，仅供学习与管理个人 ComfyUI 环境使用。

ComfyUI 及其相关组件版权归原作者所有。

---

<div align="center">

用 ❤️ 为 ComfyUI 社区打造

</div>
