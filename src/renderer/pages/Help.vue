<script setup lang="ts">
import { BookOpen, ShieldCheck, GitBranch, Archive, Cpu, Settings2, Zap } from "lucide-vue-next";

const faqs = [
  {
    q: "为什么当前版本号显示为 v0.22.0 (+83) 这种格式？",
    a: "ComfyUI 官方便携版默认不在精确的发布 tag 上，而是基于某个 tag 又往前推进了若干次提交（detached HEAD）。程序通过 git describe 取到「最近 tag + 领先提交数」，显示为 v0.22.0 (+83) 表示：基于 v0.22.0 又领先 83 个提交，比一长串哈希更易读。",
  },
  {
    q: "升级会动到我的模型 / 出图吗？",
    a: "不会。整目录备份时 7z 会排除 models、output、input、user、custom_nodes 等数据目录，仅备份 ComfyUI 代码与 python_embeded 依赖环境。升级前的目录校验也会确认这些目录存在。",
  },
  {
    q: "升级失败了怎么办？",
    a: "任意一步（备份→快照→切换→依赖）非 0 退出，程序会自动兜底：先 git 切回 master（原 HEAD），若有整目录备份再一键还原代码与依赖环境，保证可回到升级前状态。",
  },
  {
    q: "代理一定要开吗？",
    a: "访问 GitHub 拉取 tags / 代码时建议开启（Clash 等本地代理，默认 127.0.0.1:7897）。程序仅对当前仓库设置 git http.proxy，不污染你的全局 git 配置。仅在更新时使用，启动 ComfyUI 不依赖代理。",
  },
  {
    q: "官方 zip 安装没有 git 仓库，能升级版本吗？",
    a: "不能通过 git 切换升级。官方 zip 默认不含 .git 仓库，因此无法 fetch tags / checkout 版本。但备份、还原、启动 ComfyUI 仍可正常使用；如需版本升级，需要先在 ComfyUI 子目录初始化 git 仓库并关联官方仓库。",
  },
];

const steps = [
  { icon: Settings2, t: "配置目录与代理", d: "在「设置」页填写 ComfyUI 根目录（默认 O:\\ComfyUI_cu126）与代理地址，保存后自动环境自检。" },
  { icon: GitBranch, t: "选择目标版本", d: "在「版本」页刷新列表，搜索或选择稳定版 / 开发版（master），勾选是否更新依赖与整目录备份。" },
  { icon: Zap, t: "一键升级", d: "点击「开始升级」，过程自动整目录备份 + pip 快照 + git 切换 + 依赖回装，进度与日志实时可见。" },
  { icon: Archive, t: "随时还原", d: "在「备份」页可预览历史备份（版本 / 时间 / 大小），一键还原到任意时间点，失败也能兜底。" },
  { icon: Cpu, t: "启动 ComfyUI", d: "顶栏或概览页点击「启动 (GPU)」，直接调用 run_nvidia_gpu.bat，无需手动开命令行。" },
];
</script>

<template>
  <div class="py-6 space-y-5 w-full max-w-6xl mx-auto">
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
            轻量：记录 tag + pip freeze 快照，零拷贝日常回退；整目录：7z 压缩代码与 python 环境，作为关键更新兜底。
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
