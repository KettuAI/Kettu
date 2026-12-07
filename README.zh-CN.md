<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/lockup-horizontal-dark.svg">
    <img src="./assets/lockup-horizontal.svg" alt="Kettu" width="280">
  </picture>
</h1>

<p>
  <a href="https://github.com/KettuAI/Kettu/releases/latest"><img src="https://img.shields.io/github/v/release/KettuAI/Kettu?include_prereleases&label=%E7%89%88%E6%9C%AC&style=flat-square&labelColor=3f3f46&color=fa5615" alt="最新版本"></a>
  <a href="https://github.com/KettuAI/Kettu/releases"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdownload.kettu.sh%2Fbadges%2Fdownloads.json&label=%E4%B8%8B%E8%BD%BD%E9%87%8F&style=flat-square&labelColor=3f3f46&color=15803d" alt="总下载量"></a>
  <a href="#安装"><img src="https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android%20%7C%20Web-2563eb?style=flat-square&labelColor=3f3f46" alt="支持平台"></a>
  <a href="#支持的-agent"><img src="https://img.shields.io/badge/Agent-48-0f766e?style=flat-square&labelColor=3f3f46" alt="支持 48 款 Agent"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/KettuAI/Kettu?label=%E8%AE%B8%E5%8F%AF%E8%AF%81&style=flat-square&labelColor=3f3f46&color=71717a" alt="开源许可证"></a>
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX-DO-ffb003?style=flat-square&labelColor=3f3f46" alt="LINUX DO"></a>
</p>

<h3>颜值也是生产力。</h3>

<p>
  把 <b>Claude Code</b>、<b>Codex</b>、<b>OpenCode</b>、<b>Pi</b> 等 48 款编码 Agent 放进同一个精致顺手的工作台——<br>
  在桌面并排高效协作，在手机与浏览器里随时随地接力。
</p>

<p>
  <a href="#安装"><b>立即下载</b></a> ·
  <a href="https://app.kettu.sh">网页版</a> ·
  <a href="https://www.kettu.sh/zh-CN/">官网</a> ·
  <a href="https://www.kettu.sh/zh-CN/docs/">文档</a> ·
  <a href="https://github.com/KettuAI/relay">自建中继</a> ·
  <a href="./ROADMAP.zh-CN.md">路线图</a> ·
  <a href="https://www.kettu.sh/zh-CN/contributors/">贡献墙</a> ·
  <a href="https://kettu.sh/discord">Discord</a> ·
  <a href="https://t.me/KettuAI">Telegram 群</a> ·
  <a href="https://www.kettu.sh/zh-CN/community/">交流群</a> ·
  <a href="./README.md">English</a>
</p>

<p>
  <sub>赞助商</sub><br>
  <a href="https://www.kettu.sh/go/yuyu-api/readme-zh" rel="sponsored nofollow noopener noreferrer">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./assets/sponsors/yuyu-api-zh-dark.svg">
      <img src="./assets/sponsors/yuyu-api-zh-light.svg" alt="鱼鱼API — 多模型统一 API" height="36">
    </picture>
  </a>
</p>

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/hero-dark.webp">
    <img src="./assets/hero-light.webp" width="100%" alt="Kettu 并排运行 Claude Code 与 Codex：左侧展示语法高亮的文件修改 Diff 并等待一键审批，右侧展示结构化多步提问卡片">
  </picture>
</p>

<a id="安装"></a>

## 下载与安装

Kettu 开源免费。本机与局域网内的全部功能**无需注册账号**即可直接使用。

| 平台              | 架构与环境要求                                                                        | 获取方式                                                                                                                                                                                                                                        |
| :---------------- | :------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **macOS**         | Apple 芯片 & Intel · 已签名并通过 Apple 公证的 `.dmg`                                 | [**前往官网下载**](https://www.kettu.sh/zh-CN/download/) · [GitHub Releases](https://github.com/KettuAI/Kettu/releases/latest)                                                                                                                  |
| **Windows**       | x64 & Arm64 · `setup.exe` _（暂未签名，SmartScreen 提示时点「更多信息 → 仍要运行」）_ | [**前往官网下载**](https://www.kettu.sh/zh-CN/download/) · [GitHub Releases](https://github.com/KettuAI/Kettu/releases/latest)                                                                                                                  |
| **Linux**         | x64 & Arm64 · `.AppImage` _（需 `libfuse2`，Ubuntu 24.04+ 为 `libfuse2t64`）_         | [**x64 `.AppImage`**](https://download.kettu.sh/latest/download/Kettu-x86_64.AppImage) · [**Arm64 `.AppImage`**](https://download.kettu.sh/latest/download/Kettu-arm64.AppImage) · [Releases](https://github.com/KettuAI/Kettu/releases/latest) |
| **iPhone & iPad** | 原生 SwiftUI 应用 · 需 iOS 18+，配合电脑端 Kettu 使用                                 | [**加入 TestFlight 公开测试**](https://testflight.apple.com/join/zsbFyAPQ) · [源码仓库](https://github.com/KettuAI/ios)                                                                                                                         |
| **Android**       | 原生 Kotlin 应用，支持应用内在线更新 · 需 Android 8.0+                                | [**直接下载 `Kettu.apk`**](https://download.kettu.sh/android/latest/download/Kettu.apk) · [GitHub Releases](https://github.com/KettuAI/android/releases/latest)                                                                                 |
| **HarmonyOS**     | 社区共建纯血鸿蒙原生 ArkTS / ArkUI 应用 · 需 HarmonyOS NEXT（API 12+）                | [**源码与参与共建（`KettuAI/harmonyos`）**](https://github.com/KettuAI/harmonyos)                                                                                                                                                                 |
| **Web 客户端**    | 任意现代浏览器 · 跨网络端到端加密连回你的电脑                                         | [**打开 `app.kettu.sh`**](https://app.kettu.sh)                                                                                                                                                                                                 |

<details>
<summary><b>远程开发机 Daemon、Docker 与开源自建中继部署</b></summary>

<br>

**Linux / macOS 服务器或无头开发机**（[查看文档](https://www.kettu.sh/zh-CN/docs/devices/daemon/)）：

```sh
curl -fsSL https://kettu.sh/install | sh
```

_（你也可以直接在桌面端「设置 › 主机」中填入 SSH 地址，Kettu 会自动在远端完成部署并接入。）_

**Docker 部署**（支持 `amd64` 与 `arm64`，主机配对身份保存在 `kettu` 卷，代码挂载于 `/workspace`）：

```sh
docker run -d --name kettu -p 4567:4567 -v kettu:/home/node -v ~/code:/workspace ghcr.io/kettuai/kettu
docker exec kettu kettu direct add <服务器地址>:4567
docker exec -it kettu kettu pair
```

**私有化自建中继**（[`KettuAI/relay`](https://github.com/KettuAI/relay) —— 在你自己的服务器上运行端到端加密中继与网页版，无需 Kettu 账号）：

```sh
curl -fsSL https://kettu.sh/relay/install | sudo sh -s -- --domain relay.example.com
```

</details>

## 核心体验

### 多 Agent 并排调度，一切尽在掌控

- **直接复用你本机的 Agent**：原生接入 Claude Code、Codex、OpenCode、Pi、Cline、DeepSeek、Google Antigravity 等 48 款编码 Agent，沿用你已有的安装、订阅账号与配置；暂不使用的 Agent 可随时关闭而不丢失历史会话。
- **最多九分屏与 Git Worktree 隔离**：多个会话并行推进，Kettu 可自动为各会话创建和清理独立 Git Worktree，避免改动互相冲突；侧边栏实时标出哪个会话正在运行、哪个在等你拍板、哪个已经完成。
- **跨 Agent 无缝交接与中途引导**：两轮对话之间可将上下文完整移交另一个 Agent（例如让 Claude Code 编写实现，再交给 Codex 做审查），支持从任意回复分叉（Fork）、运行中消息排队或即时插话。
- **清晰透明的审批与提问卡片**：修改文件前先看语法高亮 Diff，高风险命令明确标注，按一个键即可允许或拒绝；Agent 的多项提问收纳在同一张结构化选项卡片中逐步作答，执行计划常驻顶栏实时更新。

### 就在会话旁的一体化研发工作台

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/workbench-dark.webp">
    <img src="./assets/workbench-light.webp" width="100%" alt="Kettu 会话旁侧的统一单行胶囊标签栏，集中打开 Artifact 页面、项目文件树、代码 Diff 与 Git 状态">
  </picture>
</p>

- **统一单行侧边面板**：文件树、代码 Diff、Git 分支与检查、每会话独立终端、后台任务面板（Board）、旁路问答（Side Chat）与 Artifacts 全部收纳在会话右侧的一排清爽标签页里，即点即开。
- **Artifacts 预览、批注与发布**：Agent 生成的网页、文档、幻灯片与画布直接在会话旁实时渲染。你可以圈选元素留言给 Agent、直接动手编辑、导出为 Word 或 PowerPoint，或一键发布到 `kettu.page`（支持仅自己可见、访问码保护或公开访问）。
- **代码、PDF 与 Office 原生预览**：多标签页阅读和编辑项目源码，直接预览 PDF、Word 与 Excel 文件；对话回复中的 GitHub PR 与 Issue 链接会实时同步最新状态。
- **内置浏览器、移动设备联调与电脑操控**：Agent 可驱动内置浏览器打开本地服务测试截图，也可直接操控同屏展示的 iOS 模拟器、Android 模拟器、手机真机乃至桌面应用（Computer Use），而你随时可以一键接管。

### 多阶段可视化工作流、跨 Agent 插件市场与额度洞察

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/workflows-dark.webp">
    <img src="./assets/workflows-light.webp" width="100%" alt="Kettu 可视化工作流流程图：按调研、设计、计划、开发、Codex 交叉代码审查与发布自动推进任务">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/marketplace-dark.webp">
    <img src="./assets/marketplace-light.webp" width="100%" alt="Kettu Marketplace 插件市场：展示带真实图标的 Linear、飞书/Lark、ntfy、Sentry 官方沙箱插件及 Skills、MCP 服务器与工作流">
  </picture>
</p>

- **Workflows 多 Agent 流水线**：按可视化流程图一步步推进调研、设计、计划、开发与异构 Agent 交叉代码审查，在需要人工把关的节点自动停下等你审阅，并在 **总览（Overview）** 页集中掌控全部任务进度。
- **装一次、所有 Agent 通用的插件体系**：内置 **Marketplace** 汇集运行在独立 WebAssembly 沙箱中的 Kettu 插件（如 Linear、飞书 / Lark 通知、Sentry、ntfy 等）、Skills、工作流以及一键 OAuth 授权连接的 MCP 服务器——安装一次，即可赋能你使用的全部 Agent。
- **Routines 定时运行与套餐额度圆环**：按时间表自动运行巡检或日报任务；在 **用量（Usage）** 页以紧凑网格与同心圆环实时查看各账号的 5 小时 / 周套餐余量、Token 消耗与费用趋势。

### 离开电脑也能随时接力，全程端到端加密

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/mobile-dark.webp">
    <img src="./assets/mobile-light.webp" width="100%" alt="原生运行在 iOS 与 Android 上的 Kettu：多电脑聚合会话收件箱、会话内代码 Diff 审批与移动端提问卡片">
  </picture>
</p>

- **原生 iOS 与原生 Android 应用**：将名下所有电脑与开发机的会话装进口袋，待你处理的请求自动置顶；支持锁屏通知提醒，随时随地审批命令、回答问题、查阅 Artifacts 或发起新任务。
- **任意浏览器、局域网直连或 SSH**：打开 [`app.kettu.sh`](https://app.kettu.sh) 无需公网端口或 VPN 即可连回电脑；也支持在同一局域网 / Tailscale / SSH 转发下免账号扫码直连，或在多台电脑的 Kettu 之间互连。
- **支持私有化自建中继**：团队有内网合规要求或希望完全自主可控？只需一条命令即可在自有服务器上部署开源的 [`kettu-relay`](https://github.com/KettuAI/relay)（单个 Go 程序或 Docker 镜像，同时托管网页版客户端）。
- **本地优先与隐私保护**：会话、代码、文件与 Agent 凭据始终留在你自己的电脑上，Kettu 不收集任何对话内容或使用行为；所有远程连接均采用端到端加密，无论官方还是自建中继都只转发无法解密的密文。_（下载服务仅记录下载与更新检查的版本、系统、地区和 IP 以统计下载量；如需关闭，可在「设置 › 关于 › 下载来源」切换为「仅 GitHub」。）_

<a id="支持的-agent"></a>

## 支持的 Agent

Kettu 通过官方原生 SDK 或专属服务接口深度驱动 Claude Code、Codex、OpenCode、Pi、Cline 与 DeepSeek Harness，并通过 Agent Client Protocol (ACP) 完整支持其余 42 款编码 Agent。

<details>
<summary><b>查看全部 48 款支持的 Agent</b></summary>

<br>

|                                                                     |                                                                             |                                                       |                                                                                     |
| :------------------------------------------------------------------ | :-------------------------------------------------------------------------- | :---------------------------------------------------- | :---------------------------------------------------------------------------------- |
| [Claude Code](https://github.com/anthropics/claude-code)            | [Codex](https://github.com/openai/codex)                                    | [OpenCode](https://opencode.ai)                       | [Pi](https://pi.dev)                                                                |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | [fast-agent](https://fast-agent.ai)                                         | [Minion Code](https://github.com/femto/minion-code)   | [Auggie CLI](https://github.com/augmentcode/auggie)                                 |
| [Codebuddy Code](https://www.codebuddy.cn/cli/)                     | [DeepAgents](https://docs.langchain.com/oss/javascript/deepagents/overview) | [DimCode](https://dimagent.cn/)                       | [Dirac](https://dirac.run)                                                          |
| [GLM Agent](https://github.com/stefandevo/glm-acp-agent)            | [Nova](https://www.compassap.ai/portfolio/nova.html)                        | [Qoder CLI](https://qoder.com)                        | [siGit Code](https://github.com/getsigit/sigit)                                     |
| [Agoragentic](https://agoragentic.com)                              | [Autohand Code](https://www.autohand.ai/cli/)                               | [Cursor](https://cursor.com/docs/cli/acp)             | [Kimi Code CLI](https://moonshotai.github.io/kimi-cli/)                             |
| [Amp](https://ampcode.com)                                          | [goose](https://block.github.io/goose/)                                     | [Kilo Code](https://kilo.ai)                          | [Gemini CLI](https://github.com/google-gemini/gemini-cli)                           |
| [GitHub Copilot](https://github.com/github/copilot-cli)             | [Qwen Code](https://github.com/QwenLM/qwen-code)                            | [Grok](https://x.ai/cli)                              | [Cline](https://cline.bot/cli)                                                      |
| [Factory Droid](https://factory.ai/product/cli)                     | [OMP (Oh My Pi)](https://omp.sh)                                            | [Hermes Agent](https://hermes-agent.nousresearch.com) | [Muse Code](https://dev.meta.ai)                                                    |
| [CodeWhale](https://codewhale.net)                                  | [Bob](https://bob.ibm.com)                                                  | [MiniMax Code](https://agent.minimax.io)              | [Harn](https://harnlang.com)                                                        |
| [Kimchi](https://kimchi.dev)                                        | [Google Antigravity](https://antigravity.google)                            | [Devin](https://docs.devin.ai/cli)                    | [Cortex Code](https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-cli) |
| [Corust Agent](https://corust.ai)                                   | [crow-cli](https://github.com/crow-cli/crow-cli)                            | [Junie](https://junie.jetbrains.com)                  | [Mistral Vibe](https://github.com/mistralai/mistral-vibe)                           |
| [Poolside](https://poolside.ai)                                     | [Stakpak](https://stakpak.dev)                                              | [VT Code](https://github.com/vinhnx/VTCode)           | [Qoder CN](https://qoder.cn)                                                        |

</details>

缺少你常用的 Agent？欢迎[提 Issue 告诉我们](https://github.com/KettuAI/Kettu/issues/new/choose)。

## 开源生态

| 仓库                                                          | 说明                                                                 |
| :------------------------------------------------------------ | :------------------------------------------------------------------- |
| [**KettuAI/Kettu**](https://github.com/KettuAI/Kettu)         | 桌面工作台（macOS、Windows、Linux）、服务端无头 Daemon 与 Web 客户端 |
| [**KettuAI/ios**](https://github.com/KettuAI/ios)             | 原生 SwiftUI iPhone & iPad 应用（iOS 18+）                           |
| [**KettuAI/android**](https://github.com/KettuAI/android)     | 原生 Kotlin & Jetpack Compose Android 应用（Android 8.0+）           |
| [**KettuAI/harmonyos**](https://github.com/KettuAI/harmonyos) | 社区共建纯血鸿蒙原生 ArkTS & ArkUI 应用（HarmonyOS NEXT）            |
| [**KettuAI/relay**](https://github.com/KettuAI/relay)         | 轻量级 Go 自建中继服务（`kettu-relay`），用于端到端加密远程连接      |
| [**KettuAI/plugins**](https://github.com/KettuAI/plugins)     | 发布于 Kettu Marketplace（`@kettu-labs`）的官方沙箱插件源码          |
| [**KettuAI/workflows**](https://github.com/KettuAI/workflows) | 发布于 Kettu Marketplace 的官方多 Agent 工作流模板                   |
| [**KettuAI/themes**](https://github.com/KettuAI/themes)       | 官方与社区配色主题库                                                 |

## 贡献者

<!-- contributors:start -->

感谢每一位帮助打磨 Kettu 的社区协作者——无论你在桌面端、iOS、Android、鸿蒙、自建中继，还是插件、工作流与主题等开源仓库提交 PR、Issue 或建议，都在共同塑造这款产品。

<p>
  <a href="https://github.com/Amigoer" title="@Amigoer"><img src="https://avatars.githubusercontent.com/u/266790742?v=4&amp;s=96" width="48" height="48" alt="@Amigoer"></a>
  <a href="https://github.com/Ariember" title="@Ariember"><img src="https://avatars.githubusercontent.com/u/353203063?v=4&amp;s=96" width="48" height="48" alt="@Ariember"></a>
  <a href="https://github.com/xiaolfeng" title="@xiaolfeng"><img src="https://avatars.githubusercontent.com/u/49605873?v=4&amp;s=96" width="48" height="48" alt="@xiaolfeng"></a>
  <a href="https://github.com/songxff" title="@songxff"><img src="https://avatars.githubusercontent.com/u/45144833?v=4&amp;s=96" width="48" height="48" alt="@songxff"></a>
  <a href="https://github.com/Yezh1i" title="@Yezh1i"><img src="https://avatars.githubusercontent.com/u/69754879?v=4&amp;s=96" width="48" height="48" alt="@Yezh1i"></a>
  <a href="https://github.com/Ne1ther" title="@Ne1ther"><img src="https://avatars.githubusercontent.com/u/62560461?v=4&amp;s=96" width="48" height="48" alt="@Ne1ther"></a>
  <a href="https://github.com/matrixc7" title="@matrixc7"><img src="https://avatars.githubusercontent.com/u/65941302?v=4&amp;s=96" width="48" height="48" alt="@matrixc7"></a>
  <a href="https://github.com/uzxz" title="@uzxz"><img src="https://avatars.githubusercontent.com/u/37916737?v=4&amp;s=96" width="48" height="48" alt="@uzxz"></a>
  <a href="https://github.com/akatsukiro" title="@akatsukiro"><img src="https://avatars.githubusercontent.com/u/69096852?v=4&amp;s=96" width="48" height="48" alt="@akatsukiro"></a>
  <a href="https://github.com/kinhangliew-debug" title="@kinhangliew-debug"><img src="https://avatars.githubusercontent.com/u/278300695?v=4&amp;s=96" width="48" height="48" alt="@kinhangliew-debug"></a>
  <a href="https://github.com/4xian" title="@4xian"><img src="https://avatars.githubusercontent.com/u/31609500?v=4&amp;s=96" width="48" height="48" alt="@4xian"></a>
  <a href="https://github.com/jintongxu" title="@jintongxu"><img src="https://avatars.githubusercontent.com/u/103946808?v=4&amp;s=96" width="48" height="48" alt="@jintongxu"></a>
  <a href="https://github.com/novcky" title="@novcky"><img src="https://avatars.githubusercontent.com/u/3379345?v=4&amp;s=96" width="48" height="48" alt="@novcky"></a>
  <a href="https://github.com/hsjgsjs" title="@hsjgsjs"><img src="https://avatars.githubusercontent.com/u/79089421?v=4&amp;s=96" width="48" height="48" alt="@hsjgsjs"></a>
  <a href="https://github.com/ShaoClean" title="@ShaoClean"><img src="https://avatars.githubusercontent.com/u/98806795?v=4&amp;s=96" width="48" height="48" alt="@ShaoClean"></a>
  <a href="https://github.com/isyuah" title="@isyuah"><img src="https://avatars.githubusercontent.com/u/75621475?v=4&amp;s=96" width="48" height="48" alt="@isyuah"></a>
  <a href="https://github.com/Elliotwu-7" title="@Elliotwu-7"><img src="https://avatars.githubusercontent.com/u/112760141?v=4&amp;s=96" width="48" height="48" alt="@Elliotwu-7"></a>
  <a href="https://github.com/liuchaowei666" title="@liuchaowei666"><img src="https://avatars.githubusercontent.com/u/50174024?v=4&amp;s=96" width="48" height="48" alt="@liuchaowei666"></a>
  <a href="https://github.com/urzeye" title="@urzeye"><img src="https://avatars.githubusercontent.com/u/20869204?v=4&amp;s=96" width="48" height="48" alt="@urzeye"></a>
  <a href="https://github.com/Luckyfengfeng" title="@Luckyfengfeng"><img src="https://avatars.githubusercontent.com/u/48051030?v=4&amp;s=96" width="48" height="48" alt="@Luckyfengfeng"></a>
  <a href="https://github.com/mikezhuo1022" title="@mikezhuo1022"><img src="https://avatars.githubusercontent.com/u/25361510?v=4&amp;s=96" width="48" height="48" alt="@mikezhuo1022"></a>
  <a href="https://github.com/KevinXC5" title="@KevinXC5"><img src="https://avatars.githubusercontent.com/u/27657061?v=4&amp;s=96" width="48" height="48" alt="@KevinXC5"></a>
  <a href="https://github.com/TinyTigerPan" title="@TinyTigerPan"><img src="https://avatars.githubusercontent.com/u/32625100?v=4&amp;s=96" width="48" height="48" alt="@TinyTigerPan"></a>
  <a href="https://github.com/isleep-59" title="@isleep-59"><img src="https://avatars.githubusercontent.com/u/105900355?v=4&amp;s=96" width="48" height="48" alt="@isleep-59"></a>
  <a href="https://github.com/Michael-yeichen" title="@Michael-yeichen"><img src="https://avatars.githubusercontent.com/u/54233943?v=4&amp;s=96" width="48" height="48" alt="@Michael-yeichen"></a>
  <a href="https://github.com/Leochens" title="@Leochens"><img src="https://avatars.githubusercontent.com/u/30434852?v=4&amp;s=96" width="48" height="48" alt="@Leochens"></a>
  <a href="https://github.com/echogyf" title="@echogyf"><img src="https://avatars.githubusercontent.com/u/64719947?v=4&amp;s=96" width="48" height="48" alt="@echogyf"></a>
  <a href="https://github.com/Frank-whw" title="@Frank-whw"><img src="https://avatars.githubusercontent.com/u/145589197?v=4&amp;s=96" width="48" height="48" alt="@Frank-whw"></a>
  <a href="https://github.com/maysilence" title="@maysilence"><img src="https://avatars.githubusercontent.com/u/16949593?v=4&amp;s=96" width="48" height="48" alt="@maysilence"></a>
  <a href="https://github.com/bigapuyo98-crypto" title="@bigapuyo98-crypto"><img src="https://avatars.githubusercontent.com/u/246049112?v=4&amp;s=96" width="48" height="48" alt="@bigapuyo98-crypto"></a>
  <a href="https://github.com/0xmatrix-io" title="@0xmatrix-io"><img src="https://avatars.githubusercontent.com/u/210509820?v=4&amp;s=96" width="48" height="48" alt="@0xmatrix-io"></a>
  <a href="https://github.com/kcyu1010" title="@kcyu1010"><img src="https://avatars.githubusercontent.com/u/61038643?v=4&amp;s=96" width="48" height="48" alt="@kcyu1010"></a>
  <a href="https://github.com/NKUlpj" title="@NKUlpj"><img src="https://avatars.githubusercontent.com/u/33405631?v=4&amp;s=96" width="48" height="48" alt="@NKUlpj"></a>
  <a href="https://github.com/xhbs" title="@xhbs"><img src="https://avatars.githubusercontent.com/u/46599615?v=4&amp;s=96" width="48" height="48" alt="@xhbs"></a>
  <a href="https://github.com/xiaoyou222" title="@xiaoyou222"><img src="https://avatars.githubusercontent.com/u/13612796?v=4&amp;s=96" width="48" height="48" alt="@xiaoyou222"></a>
  <a href="https://github.com/EthanMYX" title="@EthanMYX"><img src="https://avatars.githubusercontent.com/u/55939705?v=4&amp;s=96" width="48" height="48" alt="@EthanMYX"></a>
  <a href="https://github.com/kajhsdr" title="@kajhsdr"><img src="https://avatars.githubusercontent.com/u/15523469?v=4&amp;s=96" width="48" height="48" alt="@kajhsdr"></a>
  <a href="https://github.com/gaoao-3" title="@gaoao-3"><img src="https://avatars.githubusercontent.com/u/140887777?v=4&amp;s=96" width="48" height="48" alt="@gaoao-3"></a>
  <a href="https://github.com/sunCloud998" title="@sunCloud998"><img src="https://avatars.githubusercontent.com/u/9360490?v=4&amp;s=96" width="48" height="48" alt="@sunCloud998"></a>
  <a href="https://github.com/PowerDi" title="@PowerDi"><img src="https://avatars.githubusercontent.com/u/15917030?v=4&amp;s=96" width="48" height="48" alt="@PowerDi"></a>
  <a href="https://github.com/jkoe86710" title="@jkoe86710"><img src="https://avatars.githubusercontent.com/u/64240991?v=4&amp;s=96" width="48" height="48" alt="@jkoe86710"></a>
  <a href="https://github.com/Seed680" title="@Seed680"><img src="https://avatars.githubusercontent.com/u/10334189?v=4&amp;s=96" width="48" height="48" alt="@Seed680"></a>
  <a href="https://github.com/javalover123" title="@javalover123"><img src="https://avatars.githubusercontent.com/u/9191388?v=4&amp;s=96" width="48" height="48" alt="@javalover123"></a>
  <a href="https://github.com/why-miss" title="@why-miss"><img src="https://avatars.githubusercontent.com/u/143689458?v=4&amp;s=96" width="48" height="48" alt="@why-miss"></a>
  <a href="https://github.com/Az0809" title="@Az0809"><img src="https://avatars.githubusercontent.com/u/108621454?v=4&amp;s=96" width="48" height="48" alt="@Az0809"></a>
  <a href="https://github.com/chiamsun" title="@chiamsun"><img src="https://avatars.githubusercontent.com/u/77107215?v=4&amp;s=96" width="48" height="48" alt="@chiamsun"></a>
  <a href="https://github.com/Elijah-s" title="@Elijah-s"><img src="https://avatars.githubusercontent.com/u/37809294?v=4&amp;s=96" width="48" height="48" alt="@Elijah-s"></a>
  <a href="https://github.com/hanpiye" title="@hanpiye"><img src="https://avatars.githubusercontent.com/u/65448147?v=4&amp;s=96" width="48" height="48" alt="@hanpiye"></a>
  <a href="https://github.com/kinhangliew" title="@kinhangliew"><img src="https://avatars.githubusercontent.com/u/51354130?v=4&amp;s=96" width="48" height="48" alt="@kinhangliew"></a>
  <a href="https://github.com/pipixia0603" title="@pipixia0603"><img src="https://avatars.githubusercontent.com/u/35631481?v=4&amp;s=96" width="48" height="48" alt="@pipixia0603"></a>
  <a href="https://github.com/wddclass" title="@wddclass"><img src="https://avatars.githubusercontent.com/u/10113276?v=4&amp;s=96" width="48" height="48" alt="@wddclass"></a>
  <a href="https://github.com/jhs1873" title="@jhs1873"><img src="https://avatars.githubusercontent.com/u/11732611?v=4&amp;s=96" width="48" height="48" alt="@jhs1873"></a>
  <a href="https://github.com/zenlingwong" title="@zenlingwong"><img src="https://avatars.githubusercontent.com/u/332372334?v=4&amp;s=96" width="48" height="48" alt="@zenlingwong"></a>
  <a href="https://github.com/KirishimaRin" title="@KirishimaRin"><img src="https://avatars.githubusercontent.com/u/68804229?v=4&amp;s=96" width="48" height="48" alt="@KirishimaRin"></a>
  <a href="https://github.com/Xicrosoft" title="@Xicrosoft"><img src="https://avatars.githubusercontent.com/u/90536984?v=4&amp;s=96" width="48" height="48" alt="@Xicrosoft"></a>
  <a href="https://github.com/Zinc-ion" title="@Zinc-ion"><img src="https://avatars.githubusercontent.com/u/96803357?v=4&amp;s=96" width="48" height="48" alt="@Zinc-ion"></a>
  <a href="https://github.com/abarto666" title="@abarto666"><img src="https://avatars.githubusercontent.com/u/275587408?v=4&amp;s=96" width="48" height="48" alt="@abarto666"></a>
  <a href="https://github.com/admzem" title="@admzem"><img src="https://avatars.githubusercontent.com/u/251426146?v=4&amp;s=96" width="48" height="48" alt="@admzem"></a>
  <a href="https://github.com/AlkaidSTART" title="@AlkaidSTART"><img src="https://avatars.githubusercontent.com/u/187945480?v=4&amp;s=96" width="48" height="48" alt="@AlkaidSTART"></a>
  <a href="https://github.com/caqingtgas" title="@caqingtgas"><img src="https://avatars.githubusercontent.com/u/124357396?v=4&amp;s=96" width="48" height="48" alt="@caqingtgas"></a>
  <a href="https://github.com/huakaibanxia8" title="@huakaibanxia8"><img src="https://avatars.githubusercontent.com/u/280303949?v=4&amp;s=96" width="48" height="48" alt="@huakaibanxia8"></a>
  <a href="https://github.com/kasuha07" title="@kasuha07"><img src="https://avatars.githubusercontent.com/u/95362537?v=4&amp;s=96" width="48" height="48" alt="@kasuha07"></a>
  <a href="https://github.com/RainGoal" title="@RainGoal"><img src="https://avatars.githubusercontent.com/u/60003677?v=4&amp;s=96" width="48" height="48" alt="@RainGoal"></a>
  <a href="https://github.com/w-bytes" title="@w-bytes"><img src="https://avatars.githubusercontent.com/u/85439665?v=4&amp;s=96" width="48" height="48" alt="@w-bytes"></a>
  <a href="https://github.com/boitar" title="@boitar"><img src="https://avatars.githubusercontent.com/u/49229338?v=4&amp;s=96" width="48" height="48" alt="@boitar"></a>
  <a href="https://github.com/MoForgt" title="@MoForgt"><img src="https://avatars.githubusercontent.com/u/115863677?v=4&amp;s=96" width="48" height="48" alt="@MoForgt"></a>
  <a href="https://github.com/chaofanx" title="@chaofanx"><img src="https://avatars.githubusercontent.com/u/60053994?v=4&amp;s=96" width="48" height="48" alt="@chaofanx"></a>
  <a href="https://github.com/GaryLee271" title="@GaryLee271"><img src="https://avatars.githubusercontent.com/u/24451501?v=4&amp;s=96" width="48" height="48" alt="@GaryLee271"></a>
  <a href="https://github.com/lan134342" title="@lan134342"><img src="https://avatars.githubusercontent.com/u/155812105?v=4&amp;s=96" width="48" height="48" alt="@lan134342"></a>
  <a href="https://github.com/oDaiSuno" title="@oDaiSuno"><img src="https://avatars.githubusercontent.com/u/157346420?v=4&amp;s=96" width="48" height="48" alt="@oDaiSuno"></a>
  <a href="https://github.com/willow-god" title="@willow-god"><img src="https://avatars.githubusercontent.com/u/93815242?v=4&amp;s=96" width="48" height="48" alt="@willow-god"></a>
  <a href="https://github.com/wjhere2024" title="@wjhere2024"><img src="https://avatars.githubusercontent.com/u/157949732?v=4&amp;s=96" width="48" height="48" alt="@wjhere2024"></a>
  <a href="https://github.com/XideaDev" title="@XideaDev"><img src="https://avatars.githubusercontent.com/u/184178491?v=4&amp;s=96" width="48" height="48" alt="@XideaDev"></a>
  <a href="https://github.com/anzhiyu-c" title="@anzhiyu-c"><img src="https://avatars.githubusercontent.com/u/73864136?v=4&amp;s=96" width="48" height="48" alt="@anzhiyu-c"></a>
  <a href="https://github.com/BOBO1105" title="@BOBO1105"><img src="https://avatars.githubusercontent.com/u/54705716?v=4&amp;s=96" width="48" height="48" alt="@BOBO1105"></a>
  <a href="https://github.com/ceozero" title="@ceozero"><img src="https://avatars.githubusercontent.com/u/22513657?v=4&amp;s=96" width="48" height="48" alt="@ceozero"></a>
  <a href="https://github.com/Couleur-debug" title="@Couleur-debug"><img src="https://avatars.githubusercontent.com/u/249223755?v=4&amp;s=96" width="48" height="48" alt="@Couleur-debug"></a>
  <a href="https://github.com/FESSXX" title="@FESSXX"><img src="https://avatars.githubusercontent.com/u/61973690?v=4&amp;s=96" width="48" height="48" alt="@FESSXX"></a>
  <a href="https://github.com/Ghost-HJL" title="@Ghost-HJL"><img src="https://avatars.githubusercontent.com/u/55697223?v=4&amp;s=96" width="48" height="48" alt="@Ghost-HJL"></a>
  <a href="https://github.com/Kongbai333" title="@Kongbai333"><img src="https://avatars.githubusercontent.com/u/37366340?v=4&amp;s=96" width="48" height="48" alt="@Kongbai333"></a>
  <a href="https://github.com/KubaZzZo" title="@KubaZzZo"><img src="https://avatars.githubusercontent.com/u/166571178?v=4&amp;s=96" width="48" height="48" alt="@KubaZzZo"></a>
  <a href="https://github.com/lalysbevill-sudo" title="@lalysbevill-sudo"><img src="https://avatars.githubusercontent.com/u/257458137?v=4&amp;s=96" width="48" height="48" alt="@lalysbevill-sudo"></a>
  <a href="https://github.com/Lamb-Yang" title="@Lamb-Yang"><img src="https://avatars.githubusercontent.com/u/9063628?v=4&amp;s=96" width="48" height="48" alt="@Lamb-Yang"></a>
  <a href="https://github.com/love8868" title="@love8868"><img src="https://avatars.githubusercontent.com/u/271185080?v=4&amp;s=96" width="48" height="48" alt="@love8868"></a>
  <a href="https://github.com/qinye6" title="@qinye6"><img src="https://avatars.githubusercontent.com/u/120546997?v=4&amp;s=96" width="48" height="48" alt="@qinye6"></a>
  <a href="https://github.com/ravenstern" title="@ravenstern"><img src="https://avatars.githubusercontent.com/u/362636236?v=4&amp;s=96" width="48" height="48" alt="@ravenstern"></a>
  <a href="https://github.com/SivanLaai" title="@SivanLaai"><img src="https://avatars.githubusercontent.com/u/33414148?v=4&amp;s=96" width="48" height="48" alt="@SivanLaai"></a>
  <a href="https://github.com/tingyuxuan123" title="@tingyuxuan123"><img src="https://avatars.githubusercontent.com/u/57853494?v=4&amp;s=96" width="48" height="48" alt="@tingyuxuan123"></a>
  <a href="https://github.com/TruElysia0" title="@TruElysia0"><img src="https://avatars.githubusercontent.com/u/75627753?v=4&amp;s=96" width="48" height="48" alt="@TruElysia0"></a>
  <a href="https://github.com/xianyun07" title="@xianyun07"><img src="https://avatars.githubusercontent.com/u/360207734?v=4&amp;s=96" width="48" height="48" alt="@xianyun07"></a>
  <a href="https://github.com/xiaofanqiejiang" title="@xiaofanqiejiang"><img src="https://avatars.githubusercontent.com/u/26168166?v=4&amp;s=96" width="48" height="48" alt="@xiaofanqiejiang"></a>
  <a href="https://github.com/xing-skyline" title="@xing-skyline"><img src="https://avatars.githubusercontent.com/u/38876141?v=4&amp;s=96" width="48" height="48" alt="@xing-skyline"></a>
  <a href="https://github.com/YeahItsMeAgain" title="@YeahItsMeAgain"><img src="https://avatars.githubusercontent.com/u/69431152?v=4&amp;s=96" width="48" height="48" alt="@YeahItsMeAgain"></a>
  <a href="https://github.com/Zhuuuxc" title="@Zhuuuxc"><img src="https://avatars.githubusercontent.com/u/141298221?v=4&amp;s=96" width="48" height="48" alt="@Zhuuuxc"></a>
  <a href="https://github.com/zxxvGW" title="@zxxvGW"><img src="https://avatars.githubusercontent.com/u/51041769?v=4&amp;s=96" width="48" height="48" alt="@zxxvGW"></a>
  <a href="https://github.com/Alone-Dog" title="@Alone-Dog"><img src="https://avatars.githubusercontent.com/u/82711708?v=4&amp;s=96" width="48" height="48" alt="@Alone-Dog"></a>
  <a href="https://github.com/chengongliang" title="@chengongliang"><img src="https://avatars.githubusercontent.com/u/3961960?v=4&amp;s=96" width="48" height="48" alt="@chengongliang"></a>
  <a href="https://github.com/cwjcharles" title="@cwjcharles"><img src="https://avatars.githubusercontent.com/u/26603277?v=4&amp;s=96" width="48" height="48" alt="@cwjcharles"></a>
  <a href="https://github.com/ddxxxdd" title="@ddxxxdd"><img src="https://avatars.githubusercontent.com/u/152780030?v=4&amp;s=96" width="48" height="48" alt="@ddxxxdd"></a>
  <a href="https://github.com/icefox21" title="@icefox21"><img src="https://avatars.githubusercontent.com/u/19381802?v=4&amp;s=96" width="48" height="48" alt="@icefox21"></a>
  <a href="https://github.com/jingyan-x" title="@jingyan-x"><img src="https://avatars.githubusercontent.com/u/95037758?v=4&amp;s=96" width="48" height="48" alt="@jingyan-x"></a>
  <a href="https://github.com/JTAIGO" title="@JTAIGO"><img src="https://avatars.githubusercontent.com/u/29428461?v=4&amp;s=96" width="48" height="48" alt="@JTAIGO"></a>
  <a href="https://github.com/lghosth" title="@lghosth"><img src="https://avatars.githubusercontent.com/u/57317236?v=4&amp;s=96" width="48" height="48" alt="@lghosth"></a>
  <a href="https://github.com/menhouran" title="@menhouran"><img src="https://avatars.githubusercontent.com/u/226764400?v=4&amp;s=96" width="48" height="48" alt="@menhouran"></a>
  <a href="https://github.com/miracloon" title="@miracloon"><img src="https://avatars.githubusercontent.com/u/93526366?v=4&amp;s=96" width="48" height="48" alt="@miracloon"></a>
  <a href="https://github.com/moliyadi" title="@moliyadi"><img src="https://avatars.githubusercontent.com/u/811357?v=4&amp;s=96" width="48" height="48" alt="@moliyadi"></a>
  <a href="https://github.com/orangestar0829" title="@orangestar0829"><img src="https://avatars.githubusercontent.com/u/129471060?v=4&amp;s=96" width="48" height="48" alt="@orangestar0829"></a>
  <a href="https://github.com/qq410350809" title="@qq410350809"><img src="https://avatars.githubusercontent.com/u/254642637?v=4&amp;s=96" width="48" height="48" alt="@qq410350809"></a>
  <a href="https://github.com/SghSean" title="@SghSean"><img src="https://avatars.githubusercontent.com/u/52789933?v=4&amp;s=96" width="48" height="48" alt="@SghSean"></a>
  <a href="https://github.com/Soullqs" title="@Soullqs"><img src="https://avatars.githubusercontent.com/u/79903705?v=4&amp;s=96" width="48" height="48" alt="@Soullqs"></a>
  <a href="https://github.com/StreamMao" title="@StreamMao"><img src="https://avatars.githubusercontent.com/u/35943954?v=4&amp;s=96" width="48" height="48" alt="@StreamMao"></a>
  <a href="https://github.com/YanleiZhao-lab" title="@YanleiZhao-lab"><img src="https://avatars.githubusercontent.com/u/176263247?v=4&amp;s=96" width="48" height="48" alt="@YanleiZhao-lab"></a>
  <a href="https://github.com/yreidev" title="@yreidev"><img src="https://avatars.githubusercontent.com/u/54203072?v=4&amp;s=96" width="48" height="48" alt="@yreidev"></a>
</p>

<!-- contributors:end -->

## 社区与参与贡献

- **问题反馈**：欢迎用任意语言提交 [Issue](https://github.com/KettuAI/Kettu/issues/new/choose)，或在应用内通过「帮助 › 报告问题…」直接发送诊断报告。
- **用户交流群**：加入 [Discord（`kettu.sh/discord`）](https://kettu.sh/discord)、[Telegram 群（`@KettuAI`）](https://t.me/KettuAI)，或访问 [kettu.sh/zh-CN/community](https://www.kettu.sh/zh-CN/community/) 获取最新微信交流群二维码。
- **源码构建与安全报告**：从源码构建请参阅 [CONTRIBUTING.md](./CONTRIBUTING.md)，安全漏洞请按 [SECURITY.md](./SECURITY.md) 私密上报。

## 支持项目

Kettu 的桌面端、移动端与自建中继全部开源免费。如果 Kettu 帮到了你的日常开发，欢迎支持项目的持续迭代与官方中继服务器开销：

- **微信赞赏**：访问 [kettu.sh/zh-CN/sponsor](https://www.kettu.sh/zh-CN/sponsor/) 查看赞赏码、心意回馈与支持者鸣谢墙。
- **中继节点 / 企业赞助**：欢迎联系 [hello@kettu.sh](mailto:hello@kettu.sh) 沟通合作。

## 许可证

采用 [AGPL-3.0](./LICENSE) 开源许可（含 [LICENSE-EXCEPTION](./LICENSE-EXCEPTION) 中的 affectUI 附加授权说明）。[`packages/plugin-api`](./packages/plugin-api) 下的插件类型定义与示例采用 [MIT 许可证](./packages/plugin-api/LICENSE)，方便插件开发者直接引用。
