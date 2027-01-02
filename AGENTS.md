# AGENTS.md

Guidance for coding agents working in this repository. `CLAUDE.md` imports this file, so edit this one and keep a single source of truth.

## Project

Kettu is an Electron desktop GUI for terminal coding agents: Claude Code, Codex CLI, opencode and Pi. It is in early development; [README.md](./README.md) has the product vision and features, and [ROADMAP.md](./ROADMAP.md) the plans.

Kettu is only a GUI: it implements no agent. It drives Claude Code through the Claude Agent SDK, Codex through `codex app-server`, DeepSeek Harness through its SDK interface, Pi through its RPC mode, OpenCode through its own server and Cline through Cline's SDK, the last two with the Agent Client Protocol (ACP) as their fallback, and every other agent over ACP.

## Engineering rules

### Performance

- Never block the main process: no synchronous file system, child process or network calls there. Move heavy work off the UI thread.
- Keep the renderer smooth: stream agent output incrementally, virtualize long lists (sessions, transcripts, diffs), and subscribe to Zustand through narrow selectors so a change re-renders only what uses it.
- Never animate properties that trigger layout, except disclosures. Prefer `transform` and `opacity`, and hold the display's frame rate (60 Hz, or 120 Hz on ProMotion displays).
- Keep startup fast: load heavy modules (syntax highlighting, diff engines, terminals) lazily with dynamic `import()`.
- Measure before and after with the DevTools Performance panel. An optimization without a measurement is a guess.

### Interface

- Design every state: loading (`Skeleton`), empty (`Empty`), error, and hover, focus, active and disabled.
- Check every screen in both light and dark themes, at small and large window sizes, and with many items as well as few: lists, cards and graphs stay readable when they are full.
- Everything follows the theme. Toasts, menus, popovers and floating bars are cards of the page in light and in dark, and their tokens have a value for each. A token belongs to the part it is named after: never borrow another part's token as a fixed color, since it changes with that part. The ink that stays dark in both themes is `--night`.
- Take colors, radii, sizes and timings from the theme tokens in `src/renderer/src/styles/tokens.css` and `globals.css`; no raw colors or magic numbers. `pnpm lint` rejects a color literal outside the tokens.
- The built-in theme sets the interface and replies in the platform's interface font (`--face-system` in `theme.css`): SF Pro on macOS, Segoe UI on Windows, the desktop's own on Linux, each with the platform's Chinese font, and no letter spacing of its own. Code is JetBrains Mono, a new session's greeting Source Serif 4, and the document reader Inter with Manrope titles. Inter is also a choice in Settings › Appearance and for themes. Take a face from `--font-sans`, `--font-prose`, `--font-display` or `--font-mono`, never by name, leave room for a wider font, and give numbers that change in place `tabular-nums`.
- The hover of a list glides. Rows that can be pointed at, in pages, tables, settings, menus and dialogs alike, share one fill that moves to the row under the pointer, and draw no hover background of their own. Use `attachGlideFill` (`src/renderer/src/lib/glide-fill.ts`), or `GlideList` or `useGlideRows` with `GlideHighlight` (`src/renderer/src/components`), and add no other implementation. Judge it in the running app, moving fast and slowly, since a screenshot does not show it.
- Hover never shifts the layout, and nothing jumps in front of its neighbors.
- Cards of one grid have one size, however long their text is: cut the text, never stretch the card.
- A model provider can be added more than once, each with its own name, address and key. Having one never disables adding another.
- Picking items from a list is shown by the row's or card's selected state, never by a column of checkboxes. A single yes or no is a switch.
- Motion is purposeful and restrained, and always honors reduce-motion. Micro-interactions are CSS; Motion handles springs, layout, exits and gestures.
- Respect platform conventions: macOS traffic lights and `Cmd` shortcuts, `Ctrl` on Windows and Linux.

### Reusing code from other projects

- Check the license first. Code under MIT, BSD, ISC or Apache-2.0 may be adapted: keep its copyright and license notice, and add a one-line comment with the source URL.
- Kettu is licensed under AGPL-3.0 with an additional permission for affectUI ([LICENSE-EXCEPTION](./LICENSE-EXCEPTION)). Others' GPL or AGPL code cannot be reused, since its authors never granted that permission. Ask the maintainer before reusing LGPL or MPL code, or code without a license.
- When a maintained package already does the job, prefer depending on it over copying it, subject to the dependency rules below.

## Tech stack

Electron 44, electron-vite 6 (Vite 8), React 19, TypeScript 6 in strict mode, Tailwind CSS v4, pnpm 10, electron-builder. TypeScript stays on 6.0 until typescript-eslint supports 7.

Beyond the UI stack: `@agentclientprotocol/sdk` for ACP (protocol v1 through the SDK's `unstable` entrypoint, whose schema carries the subagent updates), `@modelcontextprotocol/sdk` for the artifacts service's MCP server, `electron-updater` for updates, Vitest for tests, with `happy-dom` and `@testing-library/react` for the render smoke tests, `playwright-core` for the GUI smoke test (it attaches to the built app's own Chromium and downloads no browser), `react-day-picker` for the usage page's date range picker, `uqr` for the pairing QR code in Settings › Remote access, `perfect-freehand` for the strokes of the artifact canvas's pen, `tldts` for the registrable domain the link confirmation names and the public names a link's site icon is asked for, `country-flag-icons` for the flags of the interface languages in Settings › General, `pdfjs-dist` for PDF previews in the Files pane, `docx-preview` for Word previews there, SheetJS Community Edition (`xlsx`, installed from SheetJS's own distribution since npm's copy is old) for Excel previews, `semver` for matching harness versions against the npm ranges of Kettu's signed harness compatibility manifest, `jsonc-parser` and `@decimalturn/toml-patch` for changing one key of a harness's JSONC or TOML configuration file while keeping the user's comments, and the Inter, Manrope, Source Serif 4 and JetBrains Mono faces from `@fontsource-variable`: the built-in theme sets the interface and replies in Inter, page and dialog titles in Manrope and code in JetBrains Mono, and a theme may choose others.

Plugins' scripts run in the plugin host on QuickJS compiled to WebAssembly (`quickjs-emscripten-core` with `@jitl/quickjs-wasmfile-release-sync`), one instance per plugin. A script reaches only the host functions listed in `src/plugin-host/host-functions.ts` and `src/agent-host/plugin-runtime/functions.ts`; nothing else of the host is passed in, and every value crosses as JSON.

Computer use runs Cua Driver's `cua-driver` program (MIT) as a child of the agent host, in its direct MCP mode with its usage reports and update checks off. It is no npm dependency: `tools/install/cua-driver.mjs` fetches the pinned release for the target into `resources/cua-driver/`, checked by SHA-256, and the app ships it in its resources.

Remote Desktop is part of the app, not a plugin. Its program, `kettu-remote-desktop` from `KettuAI/plugins`, runs as a child of the main process only while the user allows remote control: `tools/install/remote-desktop.mjs` fetches the pinned release into `resources/remote-desktop/`, checked by SHA-256, and the app ships it in its resources.

Usage logs and the lists of projects' files are being moved to `kettu-core`, a Go program in `native/core` that runs as a child of the agent host and speaks JSON lines on its standard streams. It ships with the app and the daemon, switched off unless `KETTU_CORE=1`; `pnpm dev` builds and uses it where Go is installed, unless `KETTU_CORE=0`. Until the TypeScript of both goes, in `src/agent-host/usage/readers` and `src/agent-host/files.ts`, a change to one is made in both, and `pnpm test:core` runs the tests of both against the program ([native/core](./native/core/README.md)).

Claude Code's `@anthropic-ai/claude-agent-sdk` is never a dependency: Kettu installs it into its data folder on first use and loads it at runtime, because the SDK's license grants no right to redistribute it. Codex's `@openai/codex` is not one either: Kettu runs the user's own `codex`. The repository holds only its own types for the parts of the SDK it uses, and lint rejects a value import of the package.

Cline's `@cline/sdk` is no dependency either: the `cline` package Kettu installs into its data folder brings it, and a process of Kettu's own (`src/agent-host/cline/cline-host.ts`) loads it from there, so the SDK always has its CLI's version. It is Cline's preferred interface: a version outside the range the catalog takes it on that the harness compatibility manifest does not let through, one the manifest holds back, or a start over it that fails, runs `cline --acp` instead.

### UI stack: one library per concern

| Concern                     | Library                                                               |
| --------------------------- | --------------------------------------------------------------------- |
| Components and visual style | shadcn/ui, `base-nova` style on Base UI                               |
| AI, agent and team views    | affectUI, in `components/affect`                                      |
| Icons                       | Hugeicons' free icons (`@hugeicons/react`), at a 1.9 stroke           |
| Animation                   | Motion (`motion/react`)                                               |
| Resizable layout            | react-resizable-panels, through `components/ui/resizable.tsx`         |
| Drag and drop               | dnd-kit, the new `@dnd-kit/react` API only                            |
| Node graphs                 | React Flow (`@xyflow/react`): the task Flowchart's canvas             |
| State management            | Zustand, stores in `src/renderer/src/stores`, one store per domain    |
| Markdown                    | Streamdown and its code, CJK and Mermaid plugins; KaTeX for maths     |
| Syntax highlighting         | Shiki                                                                 |
| Diffs                       | `@pierre/diffs`                                                       |
| Code editing                | CodeMirror 6 (`codemirror`): the Files pane's editor and the composer |
| Terminal                    | xterm.js in the renderer, `node-pty` in the terminal host             |
| Localization                | i18next with react-i18next, catalogs in `src/shared/locales`          |

affectUI items come from its registry with `pnpm shadcn add @affectui/<item> -p src/renderer/src/components/affect`, which needs `AFFECTUI_TOKEN` for Pro items. Pro files keep the license notice at their top and are not under this project's license; change them only where wiring and translated copy need it, and point their color variables at the theme's tokens in `styles/affect/`.

Never add a library that overlaps one of these. The detailed usage rules are in [CONTRIBUTING.md](./CONTRIBUTING.md); read it before UI work.

## Architecture

The top of the tree:

```text
src/
├── main/              Main process: lifecycle, windows, menus, IPC, settings, updates
├── preload/           Sandboxed bridges exposed as window.kettu: the window's and the menu bar panel's
├── agent-host/        Utility process: agents, sessions, projects, git
├── terminal-host/     Utility process: the terminal's shells through node-pty
├── plugin-host/       Utility process: plugins' scripts, each in a QuickJS engine of its own
├── remote-host/       Utility process: paired devices' encrypted connections to the agent host
├── daemon/            The `kettu` CLI: runs the hosts under Node.js on a computer without the app
├── renderer/src/      React UI
│   ├── app/           Bootstrap, actions, shortcuts, menu commands
│   ├── features/      One folder per area: session, sidebar, settings, git, terminal, ...
│   ├── stores/        Zustand stores, one per domain
│   ├── components/ui  shadcn/ui components (managed by the shadcn CLI)
│   ├── lib/           Helpers (cn, format, host requests)
│   └── styles/        globals.css: Tailwind entry and theme tokens
└── shared/            Shared across processes and clients: the IPC and host contracts, the thread
                       model, the encrypted channel and the host link
native/                Kettu's own native programs and addons, among them kettu-core
tools/
├── fake-agent/        Scripted ACP agent for development and tests
└── workflow/          The release run's scripts: signing, the update files and the protocol bridge
```

### Adding an IPC call

1. Declare the channel in `IpcInvokeContract` and the method in `KettuApi`, both in `src/shared/ipc.ts`. Channel names are `domain:action` in kebab-case, e.g. `app:get-info`.
2. Register the handler in `src/main/ipc.ts` with `handle()`, which rejects senders outside the app.
3. Expose the method in `src/preload/index.ts` through `invoke()`.

### Security rules

Kettu drives agents that run shell commands, so these are not negotiable:

- Keep `sandbox: true`, `contextIsolation: true` and `nodeIntegration: false`.
- Never expose `ipcRenderer` or Node APIs to the renderer; expose narrow, typed methods only.
- Treat every IPC argument as untrusted input and validate it in the main process.
- Keep the permission handlers in `src/main/permissions.ts`: only the app's own page gets a web permission, the clipboard, and while an agent uses the computer a capture of the window it uses for the Computer pane, which the display media handler in `src/main/computer-use.ts` picks. Add another only with a stated reason.
- Navigation away from the app and new windows stay blocked; external `http(s)` links open in the system browser.
- The sandboxed preload can only `require('electron')`. Bundled source and type-only imports from `@shared` are fine; Node built-ins and npm packages are not.
- Do not loosen the CSP in `src/renderer/index.html`, `src/renderer/tray.html` and `src/renderer/computer-overlay.html` without a stated reason. The menu bar panel's page gets only what `src/preload/tray.ts` exposes, main takes from it only the channels `PANEL_CHANNELS` in `src/main/ipc.ts` lists, and its `tray:*` calls from that page alone. Computer use's overlay pages get only what `src/preload/computer-overlay.ts` exposes, and main takes from them only `OVERLAY_CHANNELS`, the actions from the label's page alone.

## Commands

| Command                 | What it does                                              |
| ----------------------- | --------------------------------------------------------- |
| `pnpm dev`              | Run the app with hot reload                               |
| `pnpm format:check`     | Check formatting (`pnpm format` fixes it)                 |
| `pnpm lint`             | ESLint                                                    |
| `pnpm typecheck`        | Type-check main, preload and renderer (incremental `tsc`) |
| `pnpm typecheck:fast`   | Fast local type-check using `tsgo` (CI gates on `tsc`)    |
| `pnpm test`             | Run full test suite (capped locally to 50% cores)         |
| `pnpm test:unit`        | Run fast unit & isolated unit tests                       |
| `pnpm test:integration` | Run heavy forked integration tests                        |
| `pnpm test:changed`     | Run tests affected by local git changes                   |
| `pnpm build`            | Type-check and build into `out/`                          |
| `pnpm build:only`       | Build into `out/` without re-running `pnpm typecheck`     |
| `pnpm package`          | Build an unpacked app into `dist/`                        |
| `pnpm shadcn add x`     | Add a shadcn/ui component                                 |

`pnpm dev` keeps its data in a folder of its own, `Kettu Dev`, so it never touches the installed app's sessions and can run beside it. To run several worktrees at once, give each its own folder and debugging port, such as `KETTU_USER_DATA=/tmp/kettu-feature-x REMOTE_DEBUGGING_PORT=9223 pnpm dev` (set the variables as your shell does on Windows). Electron's `--user-data-dir` is not needed.

## Definition of done

- `pnpm format:check`, `pnpm lint`, `pnpm typecheck` and `pnpm test` pass. Also run `pnpm build` when you touch config, the main process or the preload.
- Tests cover only the core: the security boundaries (IPC and request validation, permissions, the artifact guards, command safety, the encrypted channel, pairing, the relay and push, where secrets and sign-ins may go, and what the logs and reports mask), the stored data (the thread database and the host files) and the agent protocols (the Claude Code, Codex and ACP mapping and the thread model). Add or change tests only there, where a bug fix starts with a test that fails. UI, styling, layout, copy, desktop chrome, store view-models, vendor quota scrapers, harness installers, request inspectors, wiring, tooling and feature behavior a user would notice in use get none, with one exception: the render smoke tests in `src/renderer/src/smoke/` mount the app shell, onboarding, every sidebar page and every Settings section in English and Chinese, and fail on a thrown error, an error boundary or a React update loop without asserting what a view shows. A new page or Settings section is covered by them without a new test. `pnpm lint` enforces these rules via `tools/lint/test-hygiene.mjs`: keep `src/agent-host/` root tests paired 1:1 with root modules (put host integration tests in `src/agent-host/integration/` and domain tests in their subdirectory), never use coarse directory wildcards in `INTEGRATION_TESTS`, and declare any unit test that mutates mocks, globals or `process.env` in `tools/testing/projects.mjs`. Tests get no network: `tools/testing/network-guard.mts` refuses connections to other computers and fails the test that asked, even when the code under test caught the error. Give the test a fake; one that really needs the network calls `allowNetwork(reason)`.
- Every page must open without crashing, and that is checked rather than trusted: the GUI smoke test (`tools/gui-smoke/run.mjs`) opens the built app in a throwaway profile and clicks through the first run, every sidebar page, the composer's menus and every Settings section, in English with the classic sidebar and in Chinese with the activity bar, and fails on an error boundary, a renderer or app exit, an uncaught exception or a React update loop. It runs on every pull request that changes code and in every release build, before anything is published. Type checks and tests in a simulated DOM run no real app, so they cannot stand in for it. A fix for a crash adds the lint rule or smoke step that would have caught it.
- CI on a pull request only type-checks, lints, checks formatting, runs those tests and runs the GUI smoke test, on Linux; it only lints and checks formatting when just styles or docs changed, and skips them all when nothing they check did. A push to `dev` only type-checks and lints, which saves the caches every pull request into `dev` starts from. Building and packaging every platform is the gate of the release run, which also runs the GUI smoke test on the packaged macOS, Windows and Linux apps; a build that fails it is never published.
- For UI changes, run the app and look at the result in light and dark themes before reporting the work as done, and run the GUI smoke test: `pnpm build:only && node tools/gui-smoke/run.mjs --app "$(node -p "require('electron')")" --arg .` (add `--locale zh-CN --sidebar activity` for the other pass; screenshots and a report land in `gui-smoke-results/`). In development, `REMOTE_DEBUGGING_PORT=9222 pnpm dev` exposes the renderer over the Chrome DevTools Protocol for inspection and screenshots.

## Conventions

- **Formatting**: Prettier (single quotes, no semicolons, 100 columns) and ESLint own the style; do not format against them.
- **Imports**: use the `@renderer/*` and `@shared/*` aliases instead of deep relative paths.
- **File size**: a source file has at most 2,000 lines. The files that already have more are listed in `tools/lint/file-size.json` with a number that only goes down; `pnpm lint` checks both. New code goes into a module of its own, in the folder beside the large file: `sessions/` for `sessions.ts`, `agent-manager/` for `agents.ts`, `host/` for `host.ts`, `styles/affect/` for the styles. A group of a manager's methods is a class that lists what it needs of the manager in an interface, as `src/agent-host/sessions/side-questions.ts` does. After moving code out of a listed file, run `node tools/lint/file-size.mjs --update`.
- **Shared code**: `src/shared` is a workspace package that clients outside the browser and Node.js run too. It uses only the globals `src/shared/runtime.d.ts` declares, and `pnpm typecheck` checks it against them; its Node.js-only and page-only files are listed in its `tsconfig.json`.
- **Comments**: English and ASCII only, and only when they say what the code cannot, such as the reason for a workaround or an edge case. No commented-out code.
- **Dependencies**: ask the maintainer before adding any. Renderer-only libraries go in `devDependencies` because Vite bundles them; only modules a process loads at runtime instead of from the bundle, such as `node-pty` and `electron-updater`, go in `dependencies`. `pnpm shadcn add` installs into `dependencies`, so move what it adds.
- **Docs**: `README.md` and `README.zh-CN.md` are kept in sync, and so are `ROADMAP.md` and `ROADMAP.zh-CN.md`; change both of a pair together. The README is for users; setup and commands live in `CONTRIBUTING.md`, and plans in the roadmap.
- **Release notes**: the release notes dialog parses them, and an entry in any other form falls back to a plain list without areas. An entry is `- **Area** Name: one sentence (#N, thanks @login).` under `### New` and `### Improved`, and `- **Area** One sentence (#N, thanks @login).` under `### Fixed`; the Chinese ones, under `## 中文`, end in `（#N，感谢 @login）。`. A space follows the bold area, never a colon (not `**Area**:` or `**区域**：`). Areas are one short name as in the app, an entry says one thing, everyone outside the project who reported or built the change is credited on it, which gives the release its Contributors block, and both languages list the same entries, numbers and credits. `tools/contributors/release-notes.mjs` lists the credits. Check the notes with `node --no-warnings --experimental-transform-types tools/workflow/check-release-notes.mjs notes.md` before the release run, since the signed update files carry them and cannot be corrected later.
- **Git**: Conventional Commits 1.0.0 in English, with an imperative subject of at most 50 characters and a body that explains why. No tool-generated trailers or attribution lines. Branches are `<type>/<issue>-<slug>` in kebab-case, such as `fix/123-model-menu-close`. A pull request's title follows the same subject rules, because the squash merge makes it the commit on `main`; its description is a sentence or two, `Closes #N` and how it was checked, with no headings.
- **Language**: everything written into the repository is English (code, comments, commits, pull requests), except Chinese product copy, `README.zh-CN.md` and `ROADMAP.zh-CN.md`.

## Gotchas

- shadcn/ui here is built on Base UI, not Radix: components take a `render` prop instead of `asChild`. To make a link look like a button, put `buttonVariants()` on a plain `<a>` rather than `<Button render={<a />}>`.
- `BACKGROUND_COLOR` in `src/main/window.ts` must match `--bg-sidebar` in `tokens.css` on every platform (including macOS), or the window flashes on load or theme changes.
- On macOS the title bar is hidden: the top header is the drag region (`app-region-drag`) and leaves room for the traffic lights. Give interactive elements inside it `app-region-no-drag`. What lies under the columns drags the window too, so a column takes `SHEET` from `features/shell/sheet.ts`, which opts out.
- `@dnd-kit/react` is still 0.x; read its changelog before bumping the minor version, and never mix in the legacy `@dnd-kit/core` packages.
- Enter-to-send handlers must ignore IME composition (`event.nativeEvent.isComposing`, or `keyCode` 229), or Chinese, Japanese and Korean input sends half-typed text.
- macOS, Windows and Linux are equal targets. Code that spawns processes, resolves executables or compares paths handles each: a minimal `PATH` when the app starts from the macOS or Linux desktop, `PATHEXT` and `.cmd` shims on Windows, and paths compared only after `path.resolve` and `fs.realpath.native`, case-insensitively on Windows.
