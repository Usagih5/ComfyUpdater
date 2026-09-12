# M1 启动配置、受管生命周期与只读诊断交付

日期：2026-09-12。未提交、未切换项目分支、未撤销其他模块改动。原 ROADMAP/product-roadmap 原文未覆盖。

## 原计划映射与逐项状态

| 原计划 | 实际状态 |
| --- | --- |
| ROADMAP §8 / product M1-01 配置档案 | 已实现环境路径身份绑定、GPU/CPU 默认档案、新增/复制/编辑/删除、选择默认档案、原子 JSON 持久化；主进程验证名称、环境、端口、参数白名单与显存参数互斥。 |
| ROADMAP §4 R5 / §8 / product M0-05 | 已实现直接 spawn 内嵌解释器、参数数组、shell=false；主进程持有子进程对象，监听错误/退出，端口预检、监听 PID 对应直接子进程及 /queue 联合就绪检测。旧 GPU/CPU IPC 在生产 index 注册后替换为受管实现。 |
| 停止精准性 | 只调用持有 ChildProcess 的 kill，等待退出事件；无 taskkill、无按路径 Python 批量停止。升级/还原的旧自动关闭分支改为拒绝批量停止并要求手动处理。运行/诊断期间阻止旧环境变更与设置切换。 |
| ROADMAP §8 / product M1-02 日志 | 已实现按环境、本次运行记录 stdout/stderr，500 块上限、每块 8192 字符上限，2 秒轮询、搜索、复制、导出；状态/退出码/耗时及超时原因显示。 |
| ROADMAP §9 / product M1-03 健康报告 | 已实现用户显式点击后 Python --version、Torch 实际 import/CUDA、pip check；每个命令15秒超时，不安装、不自动修复；通过/警告/失败/未检测四态、脱敏预览和导出。 |
| 版本兼容 | 启动前读取该环境 main.py --help，未声明支持的参数拒绝；不承诺所有 ComfyUI 版本。 |
| 未完成范围 | 任意 custom 参数/env、对外监听、自动打开网页、GPU/驱动/磁盘权限/代理实测、共享模型启动参数集成、插件子集配置均未完成或明确不支持。没有伪造支持。 |

## 生产与隔离边界

- LaunchProfiles 与 ManagedRuntime 是生产、测试共用核心；productionRuntimeAdapter 独立导入，仅正常模式加载。
- 隔离模式只创建本次 userData 中配置文件；诊断为显著标记的 fixture，由注入适配返回，不执行 Python、pip、netstat 或网络请求。
- 隔离模式 launchProfile/runtimeStop 和旧启动/停止仍由 allowlist 拒绝；没有借助 Chromium webRequest 假设封住 Node 网络。
- 生产诊断属于用户授权的解释器执行，`-B`/PYTHONDONTWRITEBYTECODE 禁止字节码写入；但第三方 Python import 自身可能有副作用，不是操作系统级只读沙箱，不用于执行不可信插件。
- 生产就绪检测读取 netstat 监听归属，但输出绝不用于选择 kill 目标；本轮测试完全使用模拟 adapter，没有执行生产进程枚举、真实 Python、真实 HTTP。
- 旧 launcher/system 函数仍保留作为既有单测目标；真正生产 index 用新受管 IPC 替换旧三个通道。后续可清理旧实现，但本阶段未大规模重构。

## 真实 Electron 页面验收

最终命令全部退出 0：

```powershell
npm run typecheck
npm run test:safe
npm run acceptance:smoke
```

- runtime 专项 5 项：持久化 CRUD/默认选择/环境隔离、非法参数、受管停止与日志上限、退出和异步探测竞态、预检失败及脱敏。
- transaction 5，backup-safety 49，其隔离包装 recovery 25/core 子集40，M0 recovery 14，IPC/process safety43，settings/renderer33，isolation2 均通过。
- Electron PID 43348，真实页面点击新增/复制、输入名称和8299端口、保存后核验持久化、切换CPU、输入非法 --port 参数确认页面错误、点击健康诊断确认 fixture 展示。
- 14个危险IPC/越界操作均拒绝，黄色TEST MODE横幅存在；共用目录事务核心回退/重试检查通过；应用自行退出。
- 证据：`C:\Users\Usagi\AppData\Local\Temp\comfyup-acceptance-Od0DwR\logs\ready.log`
- 最终日志：`ISOLATED_SMOKE_OK {"mode":true,"paths":1,"denied":14,"m1Page":true,"banner":true}`。
- 未使用 browser/desktop；主代理仍需最终视觉检查。真实GPU/驱动/Windows文件占用等未测，不是其验收声明。

## 必须保持的诚实限制

1. Windows child.kill 为终止请求，不是优雅停机，不递归终止其后代；应用重启后不按历史PID接管进程，不会停止遗留实例。
2. 本轮将 bat 兼容明确为外部手动运行，未改写用户脚本；应用GPU/CPU按钮采用直接受管启动，不宣称复刻自定义bat行为。
3. 日志当前仅内存有界保留，导出为显式操作；应用退出后未导出日志不保留。脱敏为保守规则，导出仍需用户预览。
4. 端口默认本机，错误/缺失参数明确拒绝；就绪超时保留进程，用户决定停止；不将发送命令视为就绪。
5. 配置路径身份基于规范路径hash，移动环境不自动迁移。多环境/共享模型/节点/资源模块交其他代理，本记录不声明这些已完成。
6. 构建阻塞时仅补了其他代理 `nodeManager.ts` 的 `./nodeSafety.js` 导入扩展名，无节点业务改动。

## 集成接口

新增 preload/IPC：getLaunchProfiles、changeLaunchProfile(save/select/delete,value)、launchProfile(id)、runtimeState、runtimeStop、healthReport。
生产 handlers 导出 runtimeRoot/runtimeGuard/setRuntimeActivity；后续节点/环境变更入口应共同检查受管运行/诊断状态。Dashboard 内嵌 RuntimePanel，不修改 App 导航。

最终手动隔离启动：`npm run acceptance:isolated`。
