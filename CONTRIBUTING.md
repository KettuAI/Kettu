# Contributing to Kettu

[简体中文](./CONTRIBUTING.zh-CN.md)

Thanks for helping shape Kettu.

## How to contribute

Bug reports and feature ideas are welcome now, and accepted ones are credited in the release notes. This repository does not take outside pull requests yet: GitHub lets only collaborators open them. If you already have a fix, open an issue that says what is wrong and how to see it. What follows about pull requests applies once they open, planned for v0.2; [How pull requests are reviewed](#how-pull-requests-are-reviewed) says what each one will need to merge.

- **Bugs and ideas**: open an issue through the [issue forms](https://github.com/KettuAI/Kettu/issues/new/choose), in any language. A screenshot helps.
- **Security problems**: follow [SECURITY.md](./SECURITY.md); never post them in a public issue or pull request.
- **Code of conduct**: all community spaces follow the [KettuAI Code of Conduct](https://github.com/KettuAI/.github/blob/main/CODE_OF_CONDUCT.md).

### What pull requests are welcome

- **Small fixes (up to 50 changed lines) and documentation**: welcome directly, linked to an issue when one exists.
- **Anything larger, and every new feature, UI change, architecture change, or new dependency**: **open or join an issue first** and write the code once the issue is labeled `ready`, `good first issue`, or `help wanted`. Pull requests without an approved issue do not pass the checks, and unsolicited refactors may be closed.

### Pull request workflow

1. Fork this repository and branch from **`dev`** (never from `main`).
2. Keep changes focused on one issue and follow the engineering, UI stack, and security rules in [AGENTS.md](./AGENTS.md).
3. Run the local checks before marking the PR ready for review:

   ```bash
   pnpm format:check
   pnpm lint
   pnpm typecheck
   pnpm test
   ```

   For UI changes, verify both light and dark themes and attach screenshots in the PR description.

4. Open a pull request targeting **`dev`** (never `main`; `main` only receives release promotions from `dev`). Use an English Conventional Commits 1.0.0 PR title (e.g. `fix(sidebar): keep pinned group collapsed on restart`) because squash merge turns it into the commit message.
5. **Sign the CLA**: every author of the pull request must sign the [KettuAI Contributor License Agreement (CLA)](https://github.com/KettuAI/.github/blob/main/CLA.md) before it can merge. Read it, then post this exact sentence as a comment on your pull request: `I have read the CLA Document and I hereby sign the CLA`. Once per repository is enough until a new version of the CLA is published.
6. **Review and merge**: CI runs from forks start once the maintainer allows them. After the review described [below](#how-pull-requests-are-reviewed), the pull request is squash-merged into `dev`. New commits are reviewed again.

### Review requirements (mandatory for community PRs)

To make end-to-end review fast and actionable, every pull request must include:

1. **UI changes — Before & After comparison required**: attach clear **Before and After screenshots** (or a short screen recording), covering both light and dark themes where applicable. PR Guard checks for two pictures or a recording. If you touched interface code and nothing users see changes, write a line `No visual change: <why>` instead; the reviewer checks it.
2. **Logic or behavior changes — explain how it works**: clearly describe the root cause or goal, **how the change is implemented**, key edge cases, and **how you verified the end-to-end result**.

### How pull requests are reviewed

1. **Automatic checks**: the CLA, the target branch and title, the description, the linked issue, the Before and After pictures, and CI.
2. **Two reviews that agree**: each one reads the whole change, and one approval is never enough. For now both are automated reviews run by the project; reviewers from the community take this over as they join. Fix or answer each comment.
3. **Who decides**:
   - **Interface changes** are also looked at by the maintainer (`@Amigoer`), from the Before and After pictures.
   - **Workflows, dependencies, signing and updates, permissions, remote access, and licenses** are also approved by the maintainer.
   - **Everything else**, such as a bug fix or an approved feature that changes nothing users see, merges once both reviews agree and CI is green.

A pull request merges only when the CLA is signed, every check is green, and every review conversation is resolved. Pull requests merge into `dev`; only the maintainer merges into `main` and releases.

- **At most 5 open pull requests per person** in this repository. Finish or close one before opening the next.
- **14 days without an answer** to a review closes the pull request. You can reopen it when you are ready to go on.
- **Becoming a reviewer**: after about 10 good merged pull requests the maintainer may invite you. A reviewer's approval counts as one of the two reviews, except on their own pull requests, and a new commit needs new approvals.

### AI-assisted contributions

You are welcome to use Kettu or any coding assistant while working on a contribution, provided that:

- You personally read, understand, and test every line of your diff before opening a pull request.
- Unverified, noisy, or bulk-generated pull requests that ignore repository conventions will be closed.
- Keep commit messages, PR descriptions, and code comments concise, factual, and free of tool-generated attribution trailers.

### Licensing, dependencies, and trademarks

- **License & CLA**: this repository is licensed under [AGPL-3.0](./LICENSE) with the [additional permission](./LICENSE-EXCEPTION) for affectUI (`packages/plugin-api` is under [MIT](./packages/plugin-api/LICENSE)). Contributors retain copyright to their work and grant the rights described in the [KettuAI CLA](https://github.com/KettuAI/.github/blob/main/CLA.md).
- **Third-party code & dependencies**: never add a third-party dependency without maintainer approval in an issue first. Only permissive commercial-compatible licenses (MIT, Apache-2.0, BSD, ISC) are accepted for new dependencies or adapted code; never copy GPL/AGPL or unlicensed code from external projects. Do not modify files under `src/renderer/src/components/affect/` without checking `LICENSE-EXCEPTION`.
- **Trademarks**: the Kettu name, logo, and official brand assets belong to KettuAI. Redistributed or modified builds must not impersonate official Kettu releases.

## Run from source

You need Node.js 22.13 or later and pnpm 10:

```bash
pnpm install
pnpm dev
```

`pnpm dev` keeps its data in its own folder, `Kettu Dev`, so it never touches the sessions of an installed Kettu. To run several worktrees at once, give each one a folder of its own with `KETTU_USER_DATA`, such as `KETTU_USER_DATA=/tmp/kettu-feature-x pnpm dev`; a second run on the same folder quits.

Debug mode, which an installed Kettu starts with `--debug`, starts in development with `KETTU_DEBUG=1 pnpm dev`, or `KETTU_DEBUG=<port>` for its DevTools port, since Electron hands `--debug` to Node.js there. A debug run opens the renderer's Chrome DevTools Protocol port and main's and every host's Node.js inspector on `127.0.0.1`, lists them in `debug-ports.json` in the logs folder and in Settings › Advanced, and shows a mark in the window's corner. `REMOTE_DEBUGGING_PORT` alone stays a plain development port, without the mark.

Development builds also list a **Fake agent**, which needs no account or network and plays scripted scenarios such as a long answer, a burst of tool calls or three approvals at once. Type `/` in its composer to see them; they are written in [`tools/fake-agent/scenarios.ts`](./tools/fake-agent/scenarios.ts).

Computer use runs Cua Driver's `cua-driver` program, which is not an npm package: `pnpm fetch:cua-driver` downloads the pinned release for your platform into `resources/cua-driver/` and checks its SHA-256. Without it, Settings › Computer use says the build has no driver. The Fake agent's `/computer` scenario calls the `computer_*` tools, for trying the checks, cards and label without a model: calls separated by `;` run in turn, and `wait <ms>` holds the turn between them, such as `/computer computer_get_window_state {"pid": 123, "window_id": 4} ; wait 20000`. Turn computer use off in Settings to see the setup card.

Remote Desktop captures the screen and sends input with a program of its own, `kettu-remote-desktop`, written in Rust in [KettuAI/plugins](https://github.com/KettuAI/plugins/tree/HEAD/remote-desktop): `pnpm fetch:remote-desktop` downloads the pinned release into `resources/remote-desktop/` and checks its SHA-256. There is one for macOS and one for Windows on x64; without it, Settings › Remote control says the build cannot share the screen, and other computers can still be viewed. `KETTU_REMOTE_DESKTOP_BIN` runs another build of it. On macOS the program counts as the app that started it, so its permissions are that app's.

On macOS the Dynamic Island runs a native helper, `kettu-island`, written in Swift in [KettuAI/plugins](https://github.com/KettuAI/plugins/blob/main/dynamic-island/README.md). Check that repository out beside this one, as `../plugins`, and run `node dynamic-island/build.mjs dynamic-island/out` from its root, not from here. A development run that starts with the island turned on installs the program it finds at `../plugins/dynamic-island/out/kettu-island`, or at the path in `KETTU_ISLAND_BIN`; without the island, notifications show as before. `KETTU_ISLAND_DEBUG=log pnpm dev` has the helper log every row and request it receives; its README lists the other development options.

| Command                                               | What it does                                         |
| ----------------------------------------------------- | ---------------------------------------------------- |
| `pnpm dev`                                            | Start the app in development mode with hot reload    |
| `pnpm dev:web`                                        | Serve the web client with hot reload                 |
| `pnpm test`                                           | Run the core tests                                   |
| `pnpm lint` / `pnpm typecheck` / `pnpm format`        | Lint, type-check and format the code                 |
| `pnpm build`                                          | Type-check and build the app into `out/`             |
| `pnpm package`                                        | Build an unpacked app into `dist/` for local testing |
| `pnpm dist:mac` / `pnpm dist:win` / `pnpm dist:linux` | Build installers for each platform                   |

Packaging on macOS also needs Xcode 26 or later, whose `actool` compiles the app icon.

`pnpm build` also builds the daemon into `out/daemon/`: the `kettu` CLI and the hosts it runs under Node.js, without Electron. Give it a data folder of its own and run it in the foreground, such as `KETTU_DAEMON_DATA=/tmp/kettu-daemon node out/daemon/main.cjs run`; `status` with the same folder asks the running daemon, `direct` shows the port and the addresses devices connect to directly, which `direct port`, `direct listen`, `direct add` and `direct remove` change, `terminal` says whether devices may use the terminal, which `terminal on` and `terminal off` change, and `KETTU_FAKE_AGENT=tools/fake-agent/main.ts` adds the Fake agent. `kettu service install` sets up a real system service, so never run it on a contributor's computer.

It builds the web client into `out/web/` as well, which the app and the daemon serve on the direct port while remote access is on: a browser pairs from the link in Settings › Remote access › Add device › Browser or from `kettu pair`. `pnpm dev:web` serves it with hot reload; `KETTU_WEB_HOST=http://localhost:<direct port> pnpm dev:web` passes its channel on to a running host.

The hosted web client is the same page built with `--mode hosted`: it signs in to a Kettu account as the OAuth client `kettu-web` and reaches its hosts through the Kettu relay, from any network. `pnpm build:web:hosted` builds it into `out/web-hosted/`, which a release ships as `kettu-web.tar.gz` with `kettu-web-sha256sums.txt`, and `pnpm dev:web:hosted` serves it with hot reload. `KETTU_ACCOUNT_URL` and `KETTU_RELAY_URL`, set when it is built or served, point it at local copies of the account service and the relay, which need its origin as the web client's; a host signed in to the same account with `KETTU_RELAY_URL` set the same way pairs with it from Add device.

Settings › Account and `kettu login` sign in to a Kettu account on `https://www.kettu.sh`, whose pages and `/api/` speak OAuth 2.0 for native apps: the app through the system browser and a loopback redirect, the daemon with a device code. `KETTU_ACCOUNT_URL` points either at another copy of the site and its API, such as `KETTU_ACCOUNT_URL=http://localhost:4321` for one running locally.

A host signed in to a Kettu account notifies its paired iOS devices that ask for it through the push gateway at `https://push.kettu.sh`: each notification is sealed to the device's key and the request signed with the host's, as `src/shared/remote/push.ts` describes. `KETTU_PUSH_URL` points the app or the daemon at another gateway, such as one running locally.

After `pnpm build`, `node tools/daemon/package.mjs --out dist/daemon` packages the daemon for this computer as a release does: the pinned Node.js, the daemon, the web client, node-pty as this checkout built it, and `bin/kettu`; `--node <folder>` takes an unpacked Node.js release instead of downloading it. `tools/daemon/install.sh`, which `https://kettu.sh/install` serves, installs a release's package from `https://download.kettu.sh`, or from GitHub's releases when that fails. `KETTU_RELEASES_URL` points it at one other place laid out as GitHub's releases instead, such as a `file://` folder whose `download/v<version>/` holds the package and `kettu-daemon-sha256sums.txt`, for `HOME=<folder> sh tools/daemon/install.sh --version <version> --no-service`; `kettu update` reads the same variable, from a server laid out that way. It and the desktop app's install over SSH check the release key's signatures of `install.sh` and `kettu-daemon-sha256sums.txt`, the `.sig` files a release uploads beside them, and hand the script the verified checksums in `KETTU_CHECKSUMS`, which it then uses in place of downloading them, so such a server needs those files too; run directly, the script trusts the checksums it downloads.

`tools/daemon/Dockerfile` builds the daemon's image from a published release's package, checked against its checksums: `docker build --build-arg VERSION=<version> -f tools/daemon/Dockerfile tools/daemon`, with `--build-arg RELEASES_URL=<place>` for a place other than GitHub's releases. `.github/workflows/docker.yml` does it when a release is published, for amd64 and arm64, runs the daemon in the amd64 image before pushing anything, and pushes to `ghcr.io/kettuai/kettu` as `<version>`, `<major>.<minor>` and, for the newest release, `latest`; run it by hand with a version to publish an earlier release again. The image sets `KETTU_DIRECT_PORT=4567`, which the daemon applies to its direct connections at every start; the daemon picks a random port otherwise.

What is planned next is in the [roadmap](./ROADMAP.md).

## Pull request checks

Every pull request must follow the Git and engineering conventions in [AGENTS.md](./AGENTS.md#conventions), target `dev`, pass CI, pass CLA verification, and receive maintainer review before leaving draft or merging:

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
```

## UI stack

Each concern has exactly one library. Build with these instead of adding an alternative; if one of them really does not fit, open an issue first.

| Concern                     | Library                                                                                                               |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Components and visual style | [shadcn/ui](https://ui.shadcn.com), `base-nova` style on Base UI                                                      |
| Icons                       | [Hugeicons](https://hugeicons.com) (`@hugeicons/react` with `@hugeicons/core-free-icons`)                             |
| Animation                   | [Motion](https://motion.dev) (`motion/react`)                                                                         |
| Resizable layout            | [react-resizable-panels](https://github.com/bvaughn/react-resizable-panels), through the shadcn `Resizable` component |
| Drag and drop               | [dnd-kit](https://dndkit.com) (`@dnd-kit/react`)                                                                      |
| Node graphs                 | [React Flow](https://reactflow.dev) (`@xyflow/react`)                                                                 |
| State management            | [Zustand](https://zustand.docs.pmnd.rs)                                                                               |
| Markdown                    | [Streamdown](https://streamdown.ai) and its code, CJK and Mermaid plugins; KaTeX for maths                            |
| Syntax highlighting         | [Shiki](https://shiki.style)                                                                                          |
| Diffs                       | [Diffs](https://diffs.com) (`@pierre/diffs`)                                                                          |
| Code editing                | [CodeMirror 6](https://codemirror.net) (`codemirror`), in the Files pane and the composer                             |
| Terminal                    | [xterm.js](https://xtermjs.org) (`@xterm/xterm`) in the renderer, `node-pty` in the terminal host                     |
| Localization                | [i18next](https://www.i18next.com) with [react-i18next](https://react.i18next.com)                                    |

- **Components**: add shadcn components with `pnpm shadcn add <component>` rather than writing them by hand; they land in `src/renderer/src/components/ui`. Reach for their variants before custom classes, and style with semantic tokens such as `bg-background` and `text-muted-foreground`, never raw colors, so the light and dark themes stay consistent. Radii, sizes and timings come from the theme tokens as well; see [the theme token and selector reference](./docs/themes.md) for the complete catalog and stable DOM attributes. Class names are merged by `cn`, which must know the theme's own tokens (`text-ui`, `shadow-card`) to tell a size from a color: its tables in `lib/cn-tables.ts` are compiled from the `@theme` in `globals.css`, and the build points the `cn` import the shadcn CLI writes at `lib/utils`. `pnpm dev` and `pnpm build` regenerate the tables; commit the file when it changes.
- **Icons**: draw Hugeicons' free icons with `HugeiconsIcon`, e.g. `<HugeiconsIcon icon={Search01Icon} strokeWidth={1.9} />` with `Search01Icon` from `@hugeicons/core-free-icons`. Do not mix in other icon sets or inline SVGs for UI icons, and never draw an icon by hand; `ForkIcon` is the one exception, since Hugeicons has no glyph like it. Every icon takes the 1.9 stroke affectUI draws with, at any size. File and folder types and the system logos on devices and hosts are the exceptions to Hugeicons: file types use `FileTypeIcon`, from Material Icon Theme, and `SystemLogo` draws the Apple, Windows and Linux logos from Simple Icons.
- **Animation**: hover, press, focus, color and opacity changes, enter-only effects and looping indicators are CSS; they run on the compositor and cost no JavaScript per frame. Use what the stack already provides, timed with the motion tokens: tw-animate-css's `animate-in` utilities, shadcn's `shimmer` and `scroll-fade` utilities, `Collapsible`, `Skeleton` and `Spinner`. Write a keyframe of your own only where none of them fits. Use Motion for springs, layout and shared-element animations, gestures, and elements leaving the tree (`AnimatePresence`). The enter and exit transitions that ship with shadcn components (tw-animate-css) are kept, timed like the rest of the interface: `duration-(--duration-fast)` on `ease-standard`. Reduce-motion is honored by the root `<MotionConfig reducedMotion="user">` and by the `prefers-reduced-motion` block in `globals.css`; do not bypass either.
- **Layout**: build split and resizable layouts from `ResizablePanelGroup`, `ResizablePanel` and `ResizableHandle` in `components/ui/resizable.tsx`.
- **Drag and drop**: use `@dnd-kit/react`, the current dnd-kit API, not the legacy `@dnd-kit/core` and `@dnd-kit/sortable` packages. It is still on 0.x, so read its changelog before bumping the minor version.
- **Markdown**: render agent text with Streamdown, in `streaming` mode while it streams and `static` mode afterwards, with `skipHtml` on. Never render agent output with `dangerouslySetInnerHTML`. Formulas are drawn by KaTeX's own DOM builder into an element React leaves alone, and Mermaid diagrams show as an image of the SVG it returns; both load with dynamic `import()` the first time a reply needs them.
- **Code and diffs**: highlight only with Shiki, through the shadcn `code-block` component, Streamdown's code plugin and `@pierre/diffs`. Render diffs with `@pierre/diffs` and its worker pool. Code is colored only by the theme's six syntax tokens (`--syntax-*` in `tokens.css`), through the built-in light and dark Shiki themes in `features/session/markdown/code-themes.ts`; a theme file may name a bundled Shiki theme instead. The one exception is the Files pane's editor, CodeMirror 6, which highlights with its own Lezer grammars in the same colors, the code theme's rules turned into a CodeMirror highlight style, and loads with dynamic `import()` the first time a file opens. Code, diffs and the terminal sit on the code block's surface (`--bg-code-block`), in the Files pane too; tool-call previews use the diff library's bar indicators and row styling, while the Files pane lays the `--diff-*` tints over its rows and marks changes in `--code-success` and `--code-danger`. The composer's text box is a CodeMirror 6 editor too, with no highlighting: it draws the Markdown being typed, parsed with `@lezer/markdown`, and loads with the app, since the composer shows at launch.
- **Terminal**: render terminals with xterm.js and its fit, webgl and web-links addons, imported with dynamic `import()` the first time a terminal opens. Pseudo-terminals live only in the terminal host, through `node-pty`; main and the renderer never spawn a shell.
- **Text**: every word the interface shows goes through i18next, in English and Simplified Chinese, with keys in `src/shared/locales/<locale>/<namespace>.json`, with the same keys in both languages. Write whole sentences with placeholders, and call `useTranslation()` in each component that shows text.
- **State**: keep state in React when only one component or a small subtree needs it. State shared across the app lives in Zustand stores under `src/renderer/src/stores`, one store per domain. Read it through selectors such as `useSessionStore((s) => s.activeId)` so components re-render only when the values they use change.

## Dependencies

Libraries used only by the renderer go in `devDependencies`: Vite bundles them, while everything in `dependencies` is copied into the packaged app. Only modules a process loads at runtime instead of from the bundle belong in `dependencies`, such as `node-pty`, a native module the terminal host loads, and `electron-updater`, which main loads. `pnpm shadcn add` installs into `dependencies`, so move what it adds.
