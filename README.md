# ComfyUpdater

ComfyUpdater 是一个 **Windows 桌面程序**（Electron + Vue 3），用于管理官方便携版 ComfyUI（如 `O:\ComfyUI_cu126`）的版本更新与一键还原。

核心理念是 **「安全升级 + 随时回退」**：升级前自动整目录备份，升级失败可还原代码与 python/torch 依赖环境，**模型与出图数据不丢**。它替代你手动在命令行敲 git / 代理 / 启动命令的流程，是官方便携版的「包装 + 管理」层，不修改 ComfyUI 原有目录结构与 `update` 脚本逻辑。

---

## 功能一览

| 模块 | 说明 |
| --- | --- |
| 目录探测 | 选择 ComfyUI 根目录，自动识别 `python_embeded`、`ComfyUI` git 仓库、`update` 脚本，并自检环境 |
| 代理配置 | UI 设置 git / 下载代理（默认 `127.0.0.1:7897`），命令执行前注入，仅作用于当前仓库不污染全局 |
| 版本列表 | fetch tags 后展示全部版本、当前 HEAD、稳定 / 开发版标记，支持搜索与快捷选择 |
| 升级更新 | 可选「仅代码(master)」或「代码 + 依赖」两种粒度；升级前自动整目录备份 + pip 快照 + 数据目录保护 |
| 还原回滚 | 轻量（git checkout + 重装 pip 快照）或整目录（一键还原代码 + 依赖环境）；失败自动兜底回滚 |
| 备份管理 | 历史备份列表（时间 / 版本 / 大小 / 类型），可删除、可一键还原 |
| 环境自检 | 检测 git、python_embeded、torch 是否完好，给出修复建议 |
| 状态日志 | 实时显示 git / pip 命令输出，展示当前版本与 torch 版本，一键启动 `run_nvidia_gpu.bat` |

---

## 设计来源与参考

本工具的版本切换、备份与回滚策略参考了社区方案，结合官方便携版特点做了取舍：

- **版本切换**借鉴 [ComfyUI-Manager](https://github.com/ltdrdata/ComfyUI-Manager) 的 `switch` 逻辑：`git stash` + `git checkout <tag>` + `git clean -fd`，仅作用于 ComfyUI 代码目录，切换更干净。
- **备份分两级**：轻量 git 快照（记录 tag + `pip freeze` 文件，零拷贝）用于日常回退；整目录 `7z` 备份（排除 `models/output/input/user/custom_nodes` 等数据目录，仅备份代码 + `python_embeded` 关键依赖）用于关键更新兜底。
- **依赖还原**采用「记录并回装」：升级前 `python_embeded\python.exe -m pip freeze > snapshot.txt`，还原时 `pip install -r snapshot.txt`。因耗时，整目录备份作为快速兜底优先。
- **数据保护**：整目录还原时数据目录作为 7z 排除项不覆盖，升级前单独校验存在性。
- **失败兜底**：升级步骤（备份 → 快照 → checkout → pip）任一步非 0 退出，自动触发回滚到升级前整目录备份或 git 原 HEAD。

界面采用深色科技风（Glassmorphism + Neon Cyan），支持深 / 浅色主题切换，可在顶栏右上角切换。

---

## 开发环境

- Node.js 18+（主进程使用 ESM）
- 已安装 7z（系统 PATH 或便携版自带）
- ComfyUI 官方便携版目录，含 `python_embeded`、`ComfyUI`、各类 `update` 脚本

### 安装依赖

```bash
npm install
```

### 开发模式（Vite + Electron）

```bash
npm run electron:dev
```

### 构建渲染进程

```bash
npm run build:renderer
```

### 打包 Windows 安装包

```bash
npm run build        # 同时构建主进程 + 渲染进程
npm run dist         # electron-builder 打包
```

---

## 操作指引

1. **配置**：打开「设置」页，填写 ComfyUI 根目录（默认 `O:\ComfyUI_cu126`）与代理地址，保存后自动环境自检。
2. **选版本**：在「版本」页点击「刷新版本列表」，搜索或选择目标版本（稳定版形如 `v0.x.x`，开发版为 `master`），勾选是否更新依赖与整目录备份。
3. **升级**：点击「开始升级」。过程会自动「整目录备份 → pip 快照 → git 切换 → 依赖回装」，进度条与日志实时可见。
4. **还原**：在「备份」页预览历史备份（版本 / 时间 / 大小 / 类型），一键还原到任意时间点。
5. **启动**：顶栏或「概览」页点击「启动 (GPU)」，直接调用 `run_nvidia_gpu.bat`，也可选 CPU 模式。

> 当前版本号形如 `v0.22.0 (+83)` 表示：基于 `v0.22.0` 又领先 83 个提交（官方便携版默认不在精确 tag 上，而是 detached HEAD）。这比一长串 commit 哈希更易读。

---

## 目录结构

```
src/
├── main/                   Electron 主进程（Node 侧，封装所有危险操作）
│   ├── index.ts            窗口创建、单实例锁、IPC 注册
│   ├── ipc/handlers.ts     IPC 通道：detect/getStatus/update/restoreBackup/...
│   └── core/
│       ├── env.ts         代理注入、spawn 封装（流式日志）
│       ├── git.ts         fetch/pull/checkout/tags/代理注入/stash+clean switch
│       ├── pip.ts         freeze 快照、install -r 依赖回装
│       ├── backup.ts      7z 整目录备份/还原（排除数据目录）、manifest 读写
│       ├── detector.ts    目录结构识别、python/torch 版本探测、环境自检
│       └── launcher.ts    调用 run_nvidia_gpu.bat / run_cpu.bat
├── renderer/               Vue 3 渲染进程（仅展示与发指令）
│   ├── pages/              Dashboard / Versions / Backups / Settings / Help
│   ├── components/         LogPanel / ProgressBar / StatusBar
│   └── composables/useApi.ts   封装 window.api IPC 调用
└── shared/types.ts         共享类型定义
```

---

## 数据安全说明

- 整目录备份默认存放于 `O:\ComfyUI_cu126\..\_comfyup_backups\`，不污染 ComfyUI 目录本身。
- 备份元数据 `manifest.json` 记录版本 / tag / torch 版本 / pip 摘要 / 时间 / 大小。
- 还原整目录备份时，**不会覆盖** `models`、`output`、`input`、`user`、`custom_nodes` 等数据目录。

---

## 许可

自用工具，仅供学习与管理个人 ComfyUI 环境使用。ComfyUI 及其相关组件版权归原作者所有。
