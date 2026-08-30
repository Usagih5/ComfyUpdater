<script setup lang="ts">
import { BookOpen, ShieldCheck, GitBranch, Archive, Cpu, Settings2, Zap } from "lucide-vue-next";

const faqs = [
  {
    q: "为什么当前版本号显示为 v0.22.0 (+83) 这种格式？",
    a: "ComfyUI 官方便携版默认不在精确的发布 tag 上，而是基于某个 tag 又往前推进了若干次提交（detached HEAD）。程序通过 git describe 取到「最近 tag + 领先提交数」，显示为 v0.22.0 (+83) 表示：基于 v0.22.0 又领先 83 个提交，比一长串哈希更易读。",
  },
  {
    q: "升级会动到我的模型 / 出图吗？",
    a: "不会。整目录备份时 7z 会排除 models、output、input、user、custom_nodes 等数据目录，仅备份 ComfyUI 代码与 python_embeded 依赖环境。还原时同样不会覆盖这些数据目录。注意：custom_nodes 里的自定义节点本体不会被备份（备份里没有它），但节点安装的 Python 依赖在 site-packages 中会被备份。",
  },
  {
    q: "升级失败了怎么办？",
    a: "任意一步（备份→快照→切换→依赖）失败，程序会自动兜底回滚：先把代码切回「升级前的精确 commit」（不是 master，避免被扔到开发分支），再还原本次创建的备份。代码回滚与文件还原彼此独立，前者失败也会尝试后者。若本次未成功创建任何备份，则只做代码回滚。",
  },
  {
    q: "还原备份会破坏我的环境吗？",
    a: "还原前会弹出确认框，明确列出会改动与不会改动的内容。会被覆盖的只有 ComfyUI 代码与 python 依赖环境（torch 等）；models（模型）、output（出图）、input、user（工作流）、custom_nodes（节点）一律不受影响。还原后还会自动对齐 git 版本，清理升级后新增的残留文件。",
  },
  {
    q: "备份要多久？为什么以前很慢？",
    a: "python_embeded 里绝大部分是 torch / CUDA 的 .dll、.pyd——这些本就不可压缩的二进制。此前用 7z 默认压缩级别去压它们，速度只有 1~5 MB/s 且压缩率几乎为零，备份动辄十几二十分钟。现已改为「仅存储不压缩」，速度接近磁盘写入，体积几乎不变。列表里会显示每次备份的实际耗时。",
  },
  {
    q: "备份列表里有个「清理残留」按钮，是什么？",
    a: "备份是先拷贝文件、最后才写入清单。若中途被中断（进程被杀、崩溃、开发模式热重载），半成品目录会留在磁盘上：它不出现在列表里，普通删除也删不掉，只会白白占空间。「清理残留」会扫描这类目录，确认后删除。它只认 bk_ 前缀且清单中无记录的目录，不会碰你的正常备份。",
  },
  {
    q: "代理一定要开吗？",
    a: "访问 GitHub 拉取 tags / 代码时建议开启（Clash 等本地代理，默认 127.0.0.1:7897）。程序仅对当前仓库设置 git http.proxy，不污染你的全局 git 配置。未配置代理时会自动清空仓库里残留的代理设置——否则关闭代理软件后 git 仍去连那个已失效的端口，导致 fetch 全部失败。仅在更新时使用，启动 ComfyUI 不依赖代理。",
  },
  {
    q: "官方 zip 安装没有 git 仓库，能升级版本吗？",
    a: "不能通过 git 切换升级。官方 zip 默认不含 .git 仓库，因此无法 fetch tags / checkout 版本。但备份、还原、启动 ComfyUI 仍可正常使用；如需版本升级，需要先在 ComfyUI 子目录初始化 git 仓库并关联官方仓库。",
  },
];

const steps = [
  { icon: Settings2, t: "配置目录与代理", d: "在「设置」页填写 ComfyUI 根目录（默认 O:\\ComfyUI_cu126）与代理地址，保存后自动环境自检。" },
  { icon: GitBranch, t: "选择目标版本", d: "在「版本」页刷新列表，搜索或选择稳定版 / 开发版（master），勾选是否更新依赖与整目录备份。" },
  { icon: Zap, t: "一键升级", d: "点击「开始升级」，过程自动整目录备份 + pip 快照 + git 切换 + 依赖回装，进度条与日志实时可见。" },
  { icon: Archive, t: "随时还原", d: "在「备份」页可预览历史备份（版本 / 时间 / 大小 / 耗时），还原前有确认提示，失败也能兜底回滚。" },
  { icon: Cpu, t: "启动 ComfyUI", d: "顶栏或概览页点击「启动 (GPU)」，直接调用 run_nvidia_gpu.bat，无需手动开命令行。" },
];
</script>

<template>
  <div class="py-6 space-y-5 w-full max-w-6xl mx-auto min-h-full">
    <div class="dash-stagger" style="animation-delay: 0ms">
      <h1 class="text-[26px] font-bold text-paper tracking-tight">
        使用<span class="display">说明</span>
      </h1>
      <p class="text-paper-dim text-[13px] mt-1">ComfyUpdater 帮你安全升级官方便携版 ComfyUI，升级前自动备份，失败自动回滚</p>
    </div>

    <!-- 快速上手 -->
    <div class="bezel-shell dash-stagger" style="animation-delay: 50ms">
      <div class="bezel-core p-6">
        <div class="flex items-center gap-2 text-paper-faint mb-4">
          <BookOpen :stroke-width="1.5" class="w-4 h-4" />
          <span class="text-[11px] uppercase tracking-[0.18em]">快速上手</span>
        </div>
        <div class="space-y-3">
          <div
            v-for="(s, i) in steps"
            :key="i"
            class="flex items-start gap-3"
          >
            <span class="w-7 h-7 rounded-full bg-paper text-void flex items-center justify-center font-semibold text-[12px] shrink-0">
              {{ i + 1 }}
            </span>
            <div class="min-w-0">
              <div class="text-paper font-medium text-[14px]">{{ s.t }}</div>
              <p class="text-paper-dim text-[12.5px] mt-0.5 leading-relaxed">{{ s.d }}</p>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 核心机制 -->
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <div class="bezel-shell dash-stagger" style="animation-delay: 100ms">
        <div class="bezel-core p-5 space-y-2">
          <div class="flex items-center gap-2 text-paper">
            <ShieldCheck :stroke-width="1.5" class="w-4 h-4 text-ok" />
            <span class="font-medium text-[14px]">两级备份</span>
          </div>
          <p class="text-paper-dim text-[12.5px] leading-relaxed">
            轻量：登记 tag + commit（零拷贝）并支持 git 切回，用于日常回退；整目录：7z 打包代码与 python 环境，作为关键更新兜底。两种都会在列表留痕，均可还原。
          </p>
        </div>
      </div>
      <div class="bezel-shell dash-stagger" style="animation-delay: 150ms">
        <div class="bezel-core p-5 space-y-2">
          <div class="flex items-center gap-2 text-paper">
            <GitBranch :stroke-width="1.5" class="w-4 h-4 text-ok" />
            <span class="font-medium text-[14px]">干净切换</span>
          </div>
          <p class="text-paper-dim text-[12.5px] leading-relaxed">
            借鉴 ComfyUI-Manager：git stash + checkout + clean，仅作用于 ComfyUI 代码目录，避免残留文件冲突。
          </p>
        </div>
      </div>
    </div>

    <!-- 常见问题 -->
    <div class="bezel-shell dash-stagger" style="animation-delay: 200ms">
      <div class="bezel-core p-6">
        <div class="flex items-center gap-2 text-paper-faint mb-4">
          <span class="text-[11px] uppercase tracking-[0.18em]">常见问题</span>
        </div>
        <div class="space-y-4">
          <div v-for="(f, i) in faqs" :key="i">
            <div class="text-paper font-medium text-[13.5px]">{{ f.q }}</div>
            <p class="text-paper-dim text-[12.5px] mt-1 leading-relaxed">{{ f.a }}</p>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
