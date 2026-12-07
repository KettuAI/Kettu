<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/lockup-horizontal-dark.svg">
    <img src="./assets/lockup-horizontal.svg" alt="Kettu" width="280">
  </picture>
</h1>

<p>
  <a href="https://github.com/KettuAI/Kettu/releases/latest"><img src="https://img.shields.io/github/v/release/KettuAI/Kettu?include_prereleases&label=release&style=flat-square&labelColor=3f3f46&color=fa5615" alt="Latest release"></a>
  <a href="https://github.com/KettuAI/Kettu/releases"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdownload.kettu.sh%2Fbadges%2Fdownloads.json&label=downloads&style=flat-square&labelColor=3f3f46&color=15803d" alt="Downloads"></a>
  <a href="#install"><img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20iOS%20%7C%20Android%20%7C%20Web-2563eb?style=flat-square&labelColor=3f3f46" alt="Supported platforms"></a>
  <a href="#agents"><img src="https://img.shields.io/badge/agents-48-0f766e?style=flat-square&labelColor=3f3f46" alt="48 coding agents"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/KettuAI/Kettu?style=flat-square&labelColor=3f3f46&color=71717a" alt="License"></a>
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX-DO-ffb003?style=flat-square&labelColor=3f3f46" alt="LINUX DO"></a>
</p>

<h3>Beauty is productivity.</h3>

<p>
  One native-feeling workbench for <b>Claude Code</b>, <b>Codex</b>, <b>OpenCode</b>, <b>Pi</b>, and 44 more coding agents —<br>
  side by side on your desktop, and in your pocket wherever you go.
</p>

<p>
  <a href="#install"><b>Download</b></a> ·
  <a href="https://app.kettu.sh">Web App</a> ·
  <a href="https://www.kettu.sh">Website</a> ·
  <a href="https://www.kettu.sh/docs/">Docs</a> ·
  <a href="https://github.com/KettuAI/relay">Self-Hosted Relay</a> ·
  <a href="./ROADMAP.md">Roadmap</a> ·
  <a href="https://www.kettu.sh/contributors/">Contributors</a> ·
  <a href="https://kettu.sh/discord">Discord</a> ·
  <a href="https://t.me/KettuAI">Telegram</a> ·
  <a href="https://www.kettu.sh/community/">Community</a> ·
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <sub>Sponsors</sub><br>
  <a href="https://www.kettu.sh/go/yuyu-api/readme-en" rel="sponsored nofollow noopener noreferrer">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./assets/sponsors/yuyu-api-en-dark.svg">
      <img src="./assets/sponsors/yuyu-api-en-light.svg" alt="YUYU.API — Unified LLM API" height="36">
    </picture>
  </a>
</p>

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/hero-dark.webp">
    <img src="./assets/hero-light.webp" width="100%" alt="Kettu running Claude Code and Codex side by side: a syntax-highlighted file diff waiting for one-key approval on the left, and a structured multi-step question card on the right">
  </picture>
</p>

<a id="install"></a>

## Download & Install

Kettu is free and open source. Everything on your own computers and local network works **without an account**.

| Platform          | Target & Requirements                                                                | Download                                                                                                                                                                                                                                        |
| :---------------- | :----------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **macOS**         | Apple silicon & Intel · Signed and notarized `.dmg`                                  | [**Download for macOS**](https://www.kettu.sh/download/) · [GitHub Releases](https://github.com/KettuAI/Kettu/releases/latest)                                                                                                                  |
| **Windows**       | x64 & Arm64 · `setup.exe` _(unsigned preview: click **More info → Run anyway**)_     | [**Download for Windows**](https://www.kettu.sh/download/) · [GitHub Releases](https://github.com/KettuAI/Kettu/releases/latest)                                                                                                                |
| **Linux**         | x64 & Arm64 · `.AppImage` _(requires `libfuse2`, or `libfuse2t64` on Ubuntu 24.04+)_ | [**x64 `.AppImage`**](https://download.kettu.sh/latest/download/Kettu-x86_64.AppImage) · [**Arm64 `.AppImage`**](https://download.kettu.sh/latest/download/Kettu-arm64.AppImage) · [Releases](https://github.com/KettuAI/Kettu/releases/latest) |
| **iPhone & iPad** | Native SwiftUI app · Requires iOS 18+ and Kettu on a computer                        | [**Join Public Beta on TestFlight**](https://testflight.apple.com/join/zsbFyAPQ) · [Source](https://github.com/KettuAI/ios)                                                                                                                     |
| **Android**       | Native Kotlin app with in-app updates · Android 8.0+                                 | [**Download `Kettu.apk`**](https://download.kettu.sh/android/latest/download/Kettu.apk) · [GitHub Releases](https://github.com/KettuAI/android/releases/latest)                                                                                 |
| **HarmonyOS**     | Community-driven native ArkTS & ArkUI app · HarmonyOS NEXT (API 12+)                 | [**Source & Contribute (`KettuAI/harmonyos`)**](https://github.com/KettuAI/harmonyos)                                                                                                                                                           |
| **Web**           | Any modern browser · Reach your computers from any network                           | [**Open `app.kettu.sh`**](https://app.kettu.sh)                                                                                                                                                                                                 |

<details>
<summary><b>Headless servers, Docker & self-hosted relay</b></summary>

<br>

**Daemon on a Linux or macOS dev machine** ([documentation](https://www.kettu.sh/docs/devices/daemon/)):

```sh
curl -fsSL https://kettu.sh/install | sh
```

_(You can also add any SSH machine directly from the desktop app under **Settings › Hosts** — Kettu sets itself up there automatically.)_

**Docker** (`amd64` and `arm64`, keeping host identity in the `kettu` volume and projects in `/workspace`):

```sh
docker run -d --name kettu -p 4567:4567 -v kettu:/home/node -v ~/code:/workspace ghcr.io/kettuai/kettu
docker exec kettu kettu direct add <your-server-address>:4567
docker exec -it kettu kettu pair
```

**Self-hosted relay** ([`KettuAI/relay`](https://github.com/KettuAI/relay) — run your own end-to-end encrypted relay and web client with no Kettu account):

```sh
curl -fsSL https://kettu.sh/relay/install | sudo sh -s -- --domain relay.example.com
```

</details>

## Highlights

### Run Every Agent Side by Side, Under Your Control

- **Bring your own agents**: Drives 48 coding agents — Claude Code, Codex, OpenCode, Pi, Cline, DeepSeek, Google Antigravity, and more — using the CLIs, subscriptions, and credentials already on your machine.
- **Parallel panes & Git worktrees**: Split a window into up to nine panes and isolate parallel sessions in dedicated Git worktrees that Kettu creates and cleans up. Sidebar indicators show at a glance which session is working, waiting for you, or finished.
- **Seamless hand-offs & steering**: Hand a conversation to another agent between turns with full context carried over, fork from any reply even mid-run, queue follow-ups, or steer a running turn.
- **Transparent approvals**: Inspect syntax-highlighted file diffs and flagged risky commands before anything runs. Answer multi-step agent questions in structured option cards and track live step plans in the top bar.

### A Complete Workbench Right Beside the Session

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/workbench-dark.webp">
    <img src="./assets/workbench-light.webp" width="100%" alt="A Kettu session alongside the unified single-row side panel showing an artifact tab, project files, git diffs, and status">
  </picture>
</p>

- **Unified side panel**: Files, diffs, Git status, per-session terminals, the session board, side chat, and artifacts live in one clean row of tabs right next to the thread.
- **Interactive artifacts & publishing**: Preview pages, documents, slide decks, and canvases as agents build them. Annotate elements for the agent, edit directly, export to Word or PowerPoint, or publish to `kettu.page` (private, access-code protected, or public).
- **Code, PDF & Office previews**: Browse and edit project files in tabs with built-in previews for PDFs, Word documents, and Excel spreadsheets, plus live GitHub PR and issue status badges inside replies.
- **Browser, mobile simulators & computer use**: Let agents drive a built-in browser or interact with iOS simulators, Android emulators, physical phones, and desktop apps — and take over control yourself at any moment.

### Multi-Agent Workflows, Universal Plugins & Usage Insights

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/workflows-dark.webp">
    <img src="./assets/workflows-light.webp" width="100%" alt="A visual multi-agent workflow flowchart orchestrating Research, Design, Plan, Build, Code review on Codex, and Ship">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/marketplace-dark.webp">
    <img src="./assets/marketplace-light.webp" width="100%" alt="The Kettu Marketplace showing official sandboxed plugins for Linear, Feishu/Lark, ntfy, and Sentry alongside skills, MCP servers, and workflows">
  </picture>
</p>

- **Visual multi-agent workflows**: Run complex tasks through multi-stage flowcharts — such as research, design, implementation on Claude Code, and cross-review on Codex — pausing automatically at human review gates, with a unified **Overview** for every active task.
- **Install once, use across every agent**: The built-in **Marketplace** brings together sandboxed Kettu plugins (Linear, Feishu / Lark, Sentry, ntfy, and more), skills, workflows, and one-click OAuth MCP servers — shared across all your agents from one place.
- **Routines & plan-limit rings**: Schedule recurring agent runs as **Routines**, and monitor token usage, daily costs, and real-time subscription rate-limit windows across every account on the **Usage** grid.

### Everywhere You Go — End-to-End Encrypted

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/mobile-dark.webp">
    <img src="./assets/mobile-light.webp" width="100%" alt="Kettu running natively on iOS and Android: multi-computer session inbox, inline code diff approval, and structured agent questions on mobile">
  </picture>
</p>

- **Native iOS & Android apps**: Keep every computer's sessions in your pocket with needs-you requests surfaced first. Approve edits, answer questions, inspect artifacts, or start new tasks from anywhere — including lock-screen notifications.
- **Any browser, local network, or SSH**: Connect from [`app.kettu.sh`](https://app.kettu.sh) with zero port forwarding or VPN, pair directly over Wi-Fi / Tailscale / SSH with a QR code and no account, or link another desktop Kettu instance.
- **Self-hostable relay**: Need strict compliance or full infrastructure ownership? Deploy [`kettu-relay`](https://github.com/KettuAI/relay) — a single Go binary or Docker container that also serves the web client — on your own server in one command.
- **Local-first privacy**: Your code, sessions, and agent credentials stay on your own machines. Kettu collects no telemetry on your conversations or usage, and every remote connection is end-to-end encrypted so relays only forward ciphertext they cannot read. _(Download counts record version, OS, region, and IP; switch **Settings › About › Download source** to **GitHub only** to opt out.)_

<a id="agents"></a>

## Supported Agents

Kettu integrates deeply with Claude Code, Codex, OpenCode, Pi, Cline, and DeepSeek Harness through their native SDKs and servers, and supports 42 additional harnesses over the Agent Client Protocol (ACP).

<details>
<summary><b>View all 48 supported agents</b></summary>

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

Missing an agent you use? [Request it in an issue](https://github.com/KettuAI/Kettu/issues/new/choose).

## Open-Source Ecosystem

| Repository                                                    | Description                                                                                    |
| :------------------------------------------------------------ | :--------------------------------------------------------------------------------------------- |
| [**KettuAI/Kettu**](https://github.com/KettuAI/Kettu)         | Desktop workbench (macOS, Windows, Linux), headless daemon, and web client                     |
| [**KettuAI/ios**](https://github.com/KettuAI/ios)             | Native SwiftUI app for iPhone and iPad (iOS 18+)                                               |
| [**KettuAI/android**](https://github.com/KettuAI/android)     | Native Kotlin & Jetpack Compose app for Android (Android 8.0+)                                 |
| [**KettuAI/harmonyos**](https://github.com/KettuAI/harmonyos) | Community-driven native ArkTS & ArkUI app for HarmonyOS NEXT (API 12+)                         |
| [**KettuAI/relay**](https://github.com/KettuAI/relay)         | Lightweight Go self-hosted relay server (`kettu-relay`) for end-to-end encrypted remote access |
| [**KettuAI/plugins**](https://github.com/KettuAI/plugins)     | Official sandboxed plugins published to the Kettu Marketplace (`@kettu-labs`)                  |
| [**KettuAI/workflows**](https://github.com/KettuAI/workflows) | Official multi-agent workflow definitions for the Kettu Marketplace                            |
| [**KettuAI/themes**](https://github.com/KettuAI/themes)       | Community and official color themes catalog                                                    |

## Contributors

<!-- contributors:start -->

Thank you to everyone helping shape Kettu — whether through merged pull requests or accepted bug reports, ideas, and feedback across Desktop, iOS, Android, HarmonyOS, Relay, Plugins, Workflows, and Themes.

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

## Community & Contributing

- **Issues & feedback**: Open an [issue](https://github.com/KettuAI/Kettu/issues/new/choose) in any language, or use **Help › Report a Problem…** inside the app.
- **Community**: Join [Discord (`kettu.sh/discord`)](https://kettu.sh/discord), the [Telegram group (`@KettuAI`)](https://t.me/KettuAI), or get the latest WeChat group QR code at [kettu.sh/community](https://www.kettu.sh/community/).
- **Development & security**: See [CONTRIBUTING.md](./CONTRIBUTING.md) to build from source, and [SECURITY.md](./SECURITY.md) to report vulnerabilities privately.

## Support & Sponsors

Kettu’s desktop app, mobile apps, and self-hosted relay are free and open source. If Kettu helps your daily workflow, you can support ongoing development and official relay infrastructure:

- **Voluntary tip (WeChat Reward)**: Visit [kettu.sh/sponsor](https://www.kettu.sh/sponsor/) for the reward QR code, thank-you perks, and the supporter wall.
- **Relay nodes & corporate sponsorship**: Reach out at [hello@kettu.sh](mailto:hello@kettu.sh).

## License

[AGPL-3.0](./LICENSE) (with the affectUI exception in [LICENSE-EXCEPTION](./LICENSE-EXCEPTION)). The plugin API types and examples in [`packages/plugin-api`](./packages/plugin-api) are licensed under [MIT](./packages/plugin-api/LICENSE).
