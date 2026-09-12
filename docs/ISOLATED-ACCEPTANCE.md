# 隔离验收基础模块

## 启动

在 `C:\Users\Usagi\Desktop\ComfyUpdater` 执行：

```powershell
npm run acceptance:isolated
```

使用现有 node_modules 中的 TypeScript、Vite 和 Electron；无下载、无全局安装，无 dev server。实际启动本项目 Electron 主进程、sandbox preload 和现有 Vue 页面，不是网页 mock。每次用 `os.tmpdir()` + `mkdtemp` 新建 `comfyup-acceptance-*` 目录，输出 `ISOLATED_ROOT=...`。构建直接进入该目录，仓库已有 dist-main/dist-renderer 不清理、不复用、不覆盖。现有 dist 是 tsconfig/Vite 声明且被 gitignore 忽略的生成输出。

主代理通过 desktop 观察：

1. 等待 `ISOLATED_READY`、`ISOLATED_RENDERER_LOADED`。
2. 窗口为 ComfyUpdater，出现黄色“隔离验收 / TEST MODE”横幅与本次临时路径。
3. 概览标识 fixture，不伪称真实 Python/GPU/ComfyUI 检测通过。
4. 可切换概览、版本、备份、设置、说明；搜索只返回本次 fixture。
5. 设置填写真实磁盘目录并保存应被主进程拒绝；获取远端版本、启动、停止、初始化仓库、备份/还原/清理等拒绝，不执行真实操作。
6. 用本窗口右上角关闭按钮退出。不要使用 taskkill /IM electron.exe，不关闭其他 Electron。

本模块只提供基础隔离验收，不实现 M1，也不表示 M0 的真实安装/备份/恢复已验收。这些操作本阶段全部禁用，未来开放前须增加独立白名单执行器和故障测试。

## 验证命令

```powershell
npm run typecheck
npm run test:isolation
npm run acceptance:smoke
```

最后一项启动真实 Electron、等待页面加载，经真实 preload/IPC 检查测试模式、fixture 搜索、显著横幅，并验证越界设置、停止 ComfyUI、启动、联网版本获取和 git 初始化被拒绝。输出 `ISOLATED_SMOKE_OK` 后由本次主进程 `app.quit()` 自行退出；超时只 `app.exit()` 自己。不会枚举或结束其他进程。

## 路径与生命周期

本次根目录包含：

- `owner.json`：随机所有权 token、启动父 PID、创建时间。
- `userData/settings.json`：只含本次 fixture 路径，无代理。
- `sessionData/`、`cache/`、`temp/`、`logs/`、`crashDumps/`。
- `home/`、`appData/`、`localAppData/`：HOME/USERPROFILE/APPDATA/LOCALAPPDATA 重定向。
- `fixture/ComfyUI/main.py`：仅注释，无解释器、无可执行脚本。
- `fixture/snapshot.json`：明确标记非真实探测的安全数据。
- `dist-main/`、`dist-renderer/`：本次源码生成物。
- `logs/ready.log`：真实 ready、renderer loaded、smoke 结果与主进程 PID。

TMP/TEMP/TMPDIR、Electron 缓存/日志环境变量在创建 Electron 之前即重定向；主进程在单实例锁、读取设置、ready 之前设置 Electron 路径。不同验收运行不复用 profile，也不争用正常应用实例锁。根目录故意保留，便于证据查看；不提供通配符自动清理。退出后仅由创建该次目录的操作者核对终端路径与 owner.json 后删除该精确目录，禁止遍历清理其他 `comfyup-*`。

## 审查结果与强制边界

- `main/index.ts` 原静态导入 handlers，handlers 顶层立即 `settings.loadSettings()`；默认设置指向 `O:\ComfyUI_cu126`。现改为先判断显式隔离参数/环境变量，再动态选择生产或隔离模块。隔离配置失败直接退出，绝不降级正常模式。
- 正常 settings 的 userData 读写、finder 的 A–Z 扫描、detector 的 Python/git/保护检查、env 的子进程/代理继承、system 的 PowerShell/进程枚举/taskkill/8188 请求、launcher 的终端启动，以及 git/pip/backup/updateState/recovery 的网络与文件变更，在隔离模式中**不导入、不注册、不调用**。
- 独立主进程 IPC allowlist：只允许读取 fixture、写本次设置和操作本窗口。未开放动作默认拒绝，包括未来未知频道（无 handler）。设置只接受精确 fixture 根，不允许切换临时目录中其他目录；拒绝相对路径、越界、符号链接/junction，按 realpath 校验。
- Chromium 请求仅允许本次 dist-renderer 内已存在的 file 资源，网络请求、任意本地文件、下载、导航、新窗口、权限和 webview 均拒绝。忽略 VITE_DEV_SERVER_URL，清除继承代理/NODE_OPTIONS/NODE_PATH；关闭后台网络相关开关与 DNS 解析。
- 主进程隔离模块无 child_process、生产 core、网络客户端依赖；没有网络安装或终止进程的执行能力。生产入口修改之外，未修改之前 M0 业务逻辑。
- 边界回归覆盖外部哨兵不变、路径遍历/盘符/UNC/junction 拒绝、代理拒绝、全部危险操作拒绝、未知操作拒绝、只写临时 settings、导入顺序及请求策略。

这是应用级显式隔离，不是操作系统沙箱：Electron/Node/构建工具仍须读取已安装的运行时、仓库源码和系统库；不承诺抵御同用户恶意程序替换 fixture 的 TOCTOU 攻击或操作系统自身日志。业务环境根只允许本次 fixture；不会读取真实 ComfyUI 或真实用户应用配置。不要把它当作执行任意不可信代码的安全容器。
