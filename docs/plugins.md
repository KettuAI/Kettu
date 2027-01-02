# Kettu Plugin Developer Guide

This reference documents Kettu's plugin architecture, package format, manifest contract, permission model, QuickJS sandbox quotas, declarative UI primitives, pluggable backends, and programs that run outside the sandbox.

- TypeScript definitions for plugin scripts and manifests live in [`packages/plugin-api/index.d.ts`](../packages/plugin-api/index.d.ts) and `files.d.ts` beside it (MIT-licensed so plugin repositories may copy them directly).
- What each part of the API does, with an example for every call and event, is under [`docs/plugin-api/`](./plugin-api/README.md).
- A minimal working example lives in [`packages/plugin-api/sample/`](../packages/plugin-api/sample/), a Bot channel in [`packages/plugin-api/sample-channel/`](../packages/plugin-api/sample-channel/), and a plugin with a program of its own in [`packages/plugin-api/sample-native/`](../packages/plugin-api/sample-native/).
- Theme tokens and DOM selectors for bundled themes are documented in [`docs/themes.md`](./themes.md).

## 1. Plugin Tiers

Kettu organizes extensions into three runtime tiers with strict isolation boundaries:

| Tier   | Runtime                     | Distribution                         | Capabilities                                                                                                                                                                                                                                                         |
| ------ | --------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tier 1 | Declarative (no script)     | Marketplace, GitHub, or local folder | Skills, MCP servers (`mcp.json`), commands, roles, Workflows, themes, and artifact templates                                                                                                                                                                         |
| Tier 2 | QuickJS WebAssembly sandbox | Marketplace, GitHub, or local folder | Everything in Tier 1 plus a single JS script with explicit opt-in permissions and `kettu.*` API                                                                                                                                                                      |
| Tier 3 | A native program            | Marketplace, GitHub, or local folder | Everything above plus [a program of the plugin's own](./plugin-api/native.md) that runs as the user, outside the sandbox, and talks to the plugin's script. Kettu's own native plugin (Dynamic Island) comes over [a channel of their own](#9-tier-3-native-plugins) |

Every plugin but Kettu's own native ones uses the [Agent Plugins](https://agent-plugins.org/) package layout, with Kettu-specific declarations under `extensions["sh.kettu"]` and assets under `sh.kettu/`. Portable `hooks.json` / `hooks/` files from other tools are detected and ignored (never executed).

## 2. Package Layout

A plugin package is a directory or archive of at most **2,000 files** and **50 MiB** total. Symbolic links, paths escaping the package root, Windows-reserved filenames, and case-colliding paths are refused.

```text
my-plugin/
├── plugin.json                  # Required manifest (<= 256 KiB)
├── mcp.json                     # Optional portable MCP servers (<= 256 KiB)
├── assets/
│   └── icon.png                 # Optional icon (PNG, JPEG, or WebP, <= 512 KiB; SVG is ignored)
├── skills/
│   └── <skill-name>/
│       └── SKILL.md             # Agent skill installed alongside the plugin
└── sh.kettu/
    ├── main.js                  # Optional Tier 2 bundled QuickJS script (<= 8 MiB)
    ├── commands/                # Slash commands (.md or <name>/command.md)
    ├── roles/                   # Agent roles (.md or <name>/role.md)
    ├── workflows/               # Workflow definitions (.yaml/.yml or <name>/workflow.yaml)
    ├── ui/                      # Pages of the plugin's own for `custom` views (<= 5 MiB)
    ├── themes/                  # Theme JSON files (.json or <name>/theme.json)
    └── templates/               # Artifact templates (file or <name>/template.json + starters)
```

### Portable `mcp.json`

`mcp.json` must match the schema version declared in `plugin.json` (`1.0.0` or `1.1.0`) and declare explicit server transports (`stdio`, `streamable-http`, or `sse`, up to 50 servers):

- `stdio`: bare executable name on `PATH` or bundled path starting with `./` (must exist in the package; executable bit preserved). Supports `args` (up to 100), `env` (up to 60; `PLUGIN_ROOT` and `PLUGIN_DATA` are reserved and injected by Kettu), and `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` placeholder expansion.
- `streamable-http` / `sse`: requires `https://` (or `http://` on loopback `localhost` / `127.x.x.x` / `[::1]`) without embedded credentials or URL fragments, plus optional `headers`. An address on this computer is reached from Kettu 0.1.99, and only at the host and port written here: a redirect is not followed, and OAuth sign-in is not available for it. Any other address has to be a public one.

A value of `env` or `headers` may name one of the plugin's own `secret` settings as `{{secret:key}}`, such as `"Authorization": "Bearer {{secret:apiKey}}"` (from Kettu 0.1.99), or a variable of the user's environment as `${VARIABLE}`. Kettu keeps the name and fills in the value only when it starts or connects to the server; see [a server that needs a key](./plugin-api/extensions.md#a-server-that-needs-a-key).

## 3. Manifest Reference (`plugin.json`)

### Top-Level Fields

| Field         | Type                        | Notes                                                                                                     |
| ------------- | --------------------------- | --------------------------------------------------------------------------------------------------------- |
| `$schema`     | `string` (required)         | `https://agent-plugins.org/schemas/1.0.0/plugin.schema.json` or `1.1.0`                                   |
| `name`        | `string` (required)         | Lowercase identifier matching `/^(?!.*(?:--\|\.\.))[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/`               |
| `displayName` | `string`                    | Human-readable title (supported in schema `1.1.0`)                                                        |
| `version`     | `string`                    | Package version string                                                                                    |
| `description` | `string`                    | Single-line summary (up to 2,000 characters)                                                              |
| `author`      | `{ name?, email?, url? }`   | Author metadata                                                                                           |
| `homepage`    | `string`                    | Project homepage URL                                                                                      |
| `repository`  | `string`                    | Source repository URL                                                                                     |
| `license`     | `string`                    | SPDX license identifier                                                                                   |
| `keywords`    | `string[]`                  | Discovery keywords                                                                                        |
| `category`    | `string`                    | Optional catalog category (`bots`, `notifications`, `devtools`, `productivity`, `integration`, `desktop`) |
| `locales`     | `Record<lang, LocaleEntry>` | Optional BCP-47 localized metadata (`name`, `title`, `description`, `summary`, `about`; up to 12 locales) |
| `i18n`        | `Record<lang, LocaleEntry>` | Alias for `locales` (merged with `locales` and `extensions["sh.kettu"].locales`)                          |
| `extensions`  | `{ "sh.kettu"?: ... }`      | Client-specific extensions                                                                                |

### `extensions["sh.kettu"]` (Format 1)

| Field           | Requires `script` | Permission Needed | Description                                                                                                                                                                  |
| --------------- | ----------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`        | No                | None              | Required; must be `1`                                                                                                                                                        |
| `kettu`         | No                | None              | Semver range of supported Kettu versions (e.g., `>=0.2.0`)                                                                                                                   |
| `category`      | No                | None              | Overrides top-level `category`                                                                                                                                               |
| `tags`          | No                | None              | Up to 12 discovery tags, at most 32 characters each                                                                                                                          |
| `locales`       | No                | None              | Localized metadata overrides by BCP-47 tag                                                                                                                                   |
| `title`         | No                | None              | Localized title string or `Record<lang, string>`                                                                                                                             |
| `description`   | No                | None              | Localized description string or `Record<lang, string>`                                                                                                                       |
| `script`        | —                 | None              | Package-relative `./...` path to the single bundled JS file                                                                                                                  |
| `api`           | Yes               | None              | Required when `script` is set; currently `1`                                                                                                                                 |
| `permissions`   | No                | —                 | Explicit allowlist of permissions requested by the script                                                                                                                    |
| `events`        | No                | Per event         | Hook/event names that wake the script (see `PLUGIN_HOOK_EVENTS`)                                                                                                             |
| `settings`      | No                | None              | [Settings](./plugin-api/settings.md) on the plugin's page: switches, texts, numbers, menus, paths, models, agents, colors, shortcuts and dates, with headings and conditions |
| `background`    | Yes               | `background`      | [Running in the background](./plugin-api/background.md): start with Kettu, or wake on named schedules                                                                        |
| `provides`      | Yes               | None              | [Functions for other plugins](./plugin-api/plugins.md), called with `plugins.call`                                                                                           |
| `requires`      | No                | None              | [Plugins this one needs](./plugin-api/plugins.md#needing-a-plugin), shown on the install consent and installed with it when missing                                          |
| `tools`         | Yes               | `tools`           | MCP tools exposed to agents as `<plugin>__<tool>`                                                                                                                            |
| `views`         | Yes               | None              | UI views (`list`, `detail`, `form`, `actions`, `page`, `custom`), optionally `pane: true` or `page: true`                                                                    |
| `actions`       | Yes               | None              | Search / command palette actions (`action.run`)                                                                                                                              |
| `slots`         | Yes               | None              | Pages, cards, buttons, menu items, status lines, previews, export formats, search results and kinds of notifications ([slots](plugin-api/slots.md), `slot.*`)                |
| `mentions`      | Yes               | `prompt.attach`   | Composer `@` mention sources (`mention.search`, `mention.content`)                                                                                                           |
| `links`         | Yes               | `network:<host>`  | Hover link reference patterns (`link.card`) restricted to granted network hosts                                                                                              |
| `channels`      | Yes               | None              | One-way notification channels (`channel.notice`)                                                                                                                             |
| `botChannels`   | Yes               | `bots.bridge`     | Bidirectional Bot chat channels (`botChannel.*`)                                                                                                                             |
| `syncBackend`   | Yes               | None              | Pluggable E2EE cloud sync storage backend (`sync.*`)                                                                                                                         |
| `memoryBackend` | Yes               | None              | Pluggable memory storage backend (`memory.*`)                                                                                                                                |
| `native`        | No                | `native`          | The plugin's own programs, one for each system, and when they start ([a program of your own](plugin-api/native.md)); any other form is one of Kettu's own plugins            |

### Localized Settings Example

`settings` entries accept either a plain string or a BCP-47 language map for `title`, `description`, `unit` and the `title` of an option. [Settings](./plugin-api/settings.md) has every type and field:

```json
{
  "settings": [
    {
      "key": "endpoint",
      "type": "url",
      "title": { "en": "Server URL", "zh-CN": "服务器地址" },
      "description": { "en": "Base endpoint URL.", "zh-CN": "基础接口地址。" },
      "required": true
    },
    {
      "key": "mode",
      "type": "select",
      "title": { "en": "Sync mode", "zh-CN": "同步模式" },
      "default": "auto",
      "options": [
        { "value": "auto", "title": { "en": "Automatic", "zh-CN": "自动" } },
        { "value": "manual", "title": { "en": "Manual", "zh-CN": "手动" } }
      ]
    },
    {
      "key": "apiToken",
      "type": "secret",
      "title": { "en": "API token", "zh-CN": "API 令牌" },
      "required": true
    }
  ]
}
```

Secrets never accept a `default`, live exclusively in the host key store (max 8,192 bytes), and are never echoed to the UI or sync snapshots. Marking a setting that can be empty (any type but `boolean` and `select`) `"required": true` puts the plugin in `needsSetup` state until filled.

## 4. Permissions and Update Security

A plugin script may only invoke APIs covered by permissions declared in `extensions["sh.kettu"].permissions` and approved by the user at install or update time.

### Complete Permission Table

[`packages/plugin-api/capabilities.json`](../packages/plugin-api/capabilities.json) lists the permissions, calls, events and texts the user sees. In `calls`, an array means any one of the listed permissions suffices for the initial check. Some calls also check a second permission. For example, `sessions.usage` checks `usage.read` first and also requires `sessions.summary`.

| Permission                          | Risk    | Grants                                                                                                                                                                                                                                                                |
| ----------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| _(none)_                            | —       | `api.version`, `app.locale`, `app.colorMode`, `settings.get`, `settings.secret`, `storage.*`, `status.set`, `system.available`, `views.refresh`, `random.bytes`, `crypto.sha256`, `crypto.hmacSha256`, `encoding.base64Encode`, `encoding.base64Decode`, `ui.*`       |
| `network:<domain>`, `network:*.<d>` | normal  | `network.fetch`, `network.open`, `network.start`, `network.download`, `network.upload` and `network.ws.*` to that domain or its subdomains (default-port HTTPS/WSS, public IPs only); see [Reaching the network](./plugin-api/network.md)                             |
| `network:*`                         | high    | The same calls to any public address, any port and HTTP included; redirects are followed, each address on the way checked again                                                                                                                                       |
| `network.custom`                    | high    | Extends `network.*` to origins explicitly saved by the user in `url` settings or Bot channel connection URL fields (may use `http://`, custom ports, or private/loopback addresses)                                                                                   |
| `network.listen`                    | high    | `network.listen` and the `network.request` event: an HTTP address on this computer that the script answers; see [Taking requests](./plugin-api/listening.md)                                                                                                          |
| `models.ask`                        | caution | `models.ask` and `models.delta`: one question to the user's light model or a model provider, with no tools; see [Models, providers and agents](./plugin-api/models.md)                                                                                                |
| `providers.register`                | high    | `providers.register`, `providers.update`, `providers.unregister`: model providers that belong to the plugin                                                                                                                                                           |
| `agents.register`                   | high    | `agents.register`, `agents.unregister`: agents that speak ACP, each a program the plugin chooses and Kettu starts on this computer with the user's access                                                                                                             |
| `sessions.summary`                  | normal  | [Sessions](./plugin-api/sessions.md): `sessions.list`, `sessions.get` and the session, workflow step and AutoFix events: state, progress, model, branch and pull requests, none of the conversation                                                                   |
| `sessions.content`                  | high    | [Sessions](./plugin-api/sessions.md): `sessions.read` with tool calls, `sessions.search`, `session.output`, message text in `session.beforeSend`, tool titles and plan steps, and session text in channel notices                                                     |
| `sessions.start`                    | high    | `sessions.start`, `sessions.limits`, and `sessions.send` to the sessions the plugin started; as wide a permission mode as the user's own new sessions, or the one they pick on the plugin's page                                                                      |
| `sessions.control`                  | high    | `sessions.send` to any of the user's sessions, `sessions.stop`, `sessions.resume`, `sessions.archive`, `sessions.unarchive`, `sessions.rename`, `sessions.pin`, `sessions.setAgent`, `sessions.fork`, `sessions.limits`, `sessions.queue` and `sessions.clearQueue`   |
| `tools`                             | normal  | Registers declared `tools` on Kettu's MCP service for agents to invoke                                                                                                                                                                                                |
| `prompt.attach`                     | caution | `session.beforeSend` hook (attach context after what the user wrote, which it never changes) and composer `@` `mentions`                                                                                                                                              |
| `prompt.rewrite`                    | high    | `session.beforeSend` hook (may return `{ rewrite }` or `{ hold }`; the message shows what changed and offers the user's own words back)                                                                                                                               |
| `routing.choose`                    | caution | `session.beforeRoute` hook (picks one of the accounts the user lets take over from each other for a turn)                                                                                                                                                             |
| `requests.check`                    | caution | `session.permissionRequested` hook (may return `{ deny }`, never allow; sent for every request an agent raises, none for a tool it runs without one) and `session.beforeTool` hook (stops a tool or has the user asked first, in every mode; Claude Code and Pi only) |
| `requests.decide`                   | high    | `session.permissionRequested` hook (may also return `{ allow: 'once' }`, once the user turned on **Approve for me by its rules** on the plugin's page)                                                                                                                |
| `requests.answer`                   | high    | `requests.answer` (`allow_once` or `deny` only) and pending command/path details in `channel.notice`                                                                                                                                                                  |
| `bots.bridge`                       | high    | `bots.list`, `bots.inbound`, `bots.channelStatus`, `bots.credentials`, and `botChannels` hooks                                                                                                                                                                        |
| `kettu.connector`                   | high    | `connector.session` (Kettu Cloud Connector endpoint, host ID, and account bearer token)                                                                                                                                                                               |
| `remote.hosts`                      | normal  | `remote.hosts.list` (sanitized paired host list; never exposes IPs, ports, keys, or tokens)                                                                                                                                                                           |
| `remote.stream`                     | high    | `remote.inbox.status`, `remote.inbox.send`, `remote.stream.send`, `remote.message` events, and Tier 3 local stream bus                                                                                                                                                |
| `remote.forward`                    | high    | `remote.forward.listPorts`, `remote.forward.open`, `remote.forward.close`, `remote.forward.list` (loopback-only tunnels)                                                                                                                                              |
| `desktop.control`                   | high    | Kept so the manifest of the former Remote Desktop plugin can still be read; it grants nothing                                                                                                                                                                         |
| `usage.read`                        | normal  | [Use and limits](./plugin-api/usage.md) covers `usage.buckets.list` and `usage.limits.list`. With `sessions.summary` too, a plugin can read `sessions.usage` and a turn's numbers on `session.turnEnded`. No provider requests.                                       |
| `providers.read`                    | normal  | `providers.list` (sanitized summaries of the configured model providers; never API keys or custom headers)                                                                                                                                                            |
| `projects.paths`                    | caution | The folder of a project (`projectPath`) in what the session, task and `workspace.*` calls and events give; without it they name a project by `projectKey` and `projectName`                                                                                           |
| `workspace.read`                    | normal  | [What Kettu holds](./plugin-api/workspace.md): `workspace.*` lists of projects, tasks, workflows, Routines, artifacts, agents, MCP servers, commands, roles and Bots by name and state, and `workspace.changed`                                                       |
| `projects.add`                      | caution | `projects.add` (asks the user in a confirmation card to add a local folder as a Kettu sidebar project; blocks unsafe paths and never adds without explicit confirmation)                                                                                              |
| `background`                        | caution | [Running in the background](./plugin-api/background.md): the manifest's `background`, `background.schedule`, `background.cancel`, `background.list`, and `background.wake`                                                                                            |
| `system.notify`                     | normal  | [The system](./plugin-api/system.md#notifications): `system.notify` and `system.notificationClicked`, within the user's notification settings                                                                                                                         |
| `system.open`                       | normal  | [The system](./plugin-api/system.md#opening-something): `system.open` for `http`, `https` and `mailto` addresses and files of a project, only right after the user did something in the plugin; never a program                                                       |
| `system.clipboard`                  | caution | [The system](./plugin-api/system.md#the-clipboard): `system.clipboard.read` and `system.clipboard.write`, text only                                                                                                                                                   |
| `system.shortcuts`                  | caution | [The system](./plugin-api/system.md#key-combinations-for-every-app): `system.shortcuts.register`, `system.shortcuts.unregister`, and `system.shortcut`                                                                                                                |
| `plugins.call`                      | caution | [Calls between plugins](./plugin-api/plugins.md): `plugins.call` to a function another plugin names under `provides`, which works with its own permissions                                                                                                            |
| `files.read`                        | high    | [Files](./plugin-api/files.md) of projects, sessions and what the user chose in a `folder` or `file` setting: `files.stat`, `files.list`, `files.read`, `files.search`, `files.watch`, `files.unwatch` and `files.changed`                                            |
| `files.write`                       | high    | [Files](./plugin-api/files.md) of projects, sessions and what the user chose in a `folder` or `file` setting: `files.write`, `files.mkdir`, `files.move`, `files.copy` (with `files.read` too) and `files.delete` (to the trash)                                      |
| `files.anywhere`                    | high    | Lets the two above take an absolute path; Kettu's own data, other plugins, browsers' profiles and files with keys or sign-ins stay closed                                                                                                                             |
| `process.run`                       | high    | [Programs](./plugin-api/processes.md): `process.run`, `process.start`, `process.write`, `process.kill`, `process.list`, `process.output` and `process.exit`                                                                                                           |
| `git.read`                          | caution | [Git](./plugin-api/git.md): `git.status`, `git.branches`, `git.changes`, `git.diff`, `git.log`, `git.pullRequest` and `git.changed`                                                                                                                                   |
| `git.write`                         | high    | [Git](./plugin-api/git.md): `git.commit`, `git.push`, `git.pull`, `git.fetch`, `git.switch`, `git.createBranch`, `git.discard`, `git.stash`, `git.createPullRequest`, `git.mergePullRequest`                                                                          |
| `native`                            | high    | [A program of your own](./plugin-api/native.md): `native.start`, `native.stop`, `native.send`, `native.message` and `native.exited`, for the programs under `native.programs`                                                                                         |

### Update Approval Gate

Background safe auto-updates (`updates.autoUpdateSafeExtensions`) only install revisions whose privileged surface has not expanded or mutated. An update is **always held** for explicit user review when it:

- Introduces a `script` where none was installed before;
- Requests any permission not granted to the installed version;
- Adds any `mcp.json` server, or modifies an existing server's transport, `command`, `args`, `env`, `cwd`, `url`, `headers`, or referenced bundled executable/script file contents;
- Introduces or modifies a `native` declaration (`extensions["sh.kettu"].native`, `native.json`, `sh.kettu/native.json`, or bundled native binaries). Another file for a program is such a change, whatever system it is for.

When the user approves a held update, Kettu re-verifies the fetched package's permissions, server digests, and native digest before applying (TOCTOU guard) and refuses the install if the upstream revision changed since review.

### Activity, Reports, and Recalls

Kettu records what a plugin does through it and shows the record to the user on the plugin's page, under **What it did**: the hosts it connects to and the bytes sent and received, the sessions it starts or messages, and the permission requests it answers. An entry holds the target, a count, totals, and the first and last time, never the contents of a request, a URL's path or query, or a secret. The record stays on the user's computer with the plugin's data and goes with it on uninstall. Only the user can clear it; no call reads or clears it. What a program that Kettu starts for a plugin does by itself, such as a stdio MCP server or the plugin's own program, is not in the record.

Users can report any installed plugin, including one added from GitHub or a folder, and may attach a shortened form of that record.

A plugin confirmed to be malicious is recalled. Kettu then turns it off on every computer that has it, tells the user why, and refuses to install or turn it on unless the user confirms knowing the risk. Its script and MCP servers stop, and the programs it started end, also those that detached themselves; one that takes no notice is killed after about two seconds. This cannot be complete: a program that ran as the user may have cleared every mark Kettu finds it by, or have had the system start another one, now or at the next login. So for a plugin that could run programs the notice also asks the user to restart the computer and to check what opens at login. A recall deletes nothing, and one that is withdrawn turns back on what was on before. A recall names a Marketplace listing (optionally a version range), a GitHub repository, or the SHA-256 fingerprint of a package, computed by `packageFingerprint` in [`src/shared/plugin-recalls.ts`](../src/shared/plugin-recalls.ts).

## 5. QuickJS Sandbox Runtime and Quotas

Every Tier 2 script runs in an isolated QuickJS WebAssembly runtime inside the dedicated `plugin-host` utility process (Node heap capped at **256 MiB** on both Desktop and Daemon). Scripts see only `kettu`, `console`, `setTimeout`, `clearTimeout`, `module`, and `exports`; no Node globals or host objects are exposed, and files, programs and Git are reached only through the calls of their permissions. Every value crossing the boundary is serialized as JSON.

### Runtime Limits

| Resource / Limit                      | Value                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| QuickJS runtime memory                | 64 MiB per plugin                                                                                                                                                                                                                                                                                                      |
| QuickJS call stack                    | 256 KiB per plugin                                                                                                                                                                                                                                                                                                     |
| Script bundle size                    | 8 MiB                                                                                                                                                                                                                                                                                                                  |
| Single sync turn / callback deadline  | 2,000 ms (`500 ms` for the hooks `session.beforeSend`, `session.beforeRoute`, `session.beforeTool` & `session.permissionRequested`)                                                                                                                                                                                    |
| Overall async call answer timeout     | 30,000 ms (`60,000 ms` default for `network.download`, `network.upload` and the headers of `network.open`, `100,000 ms` for `projects.add` with a 90 s user confirmation card, `115,000 ms` for `view.action`/`action.run`/`slot.run`/`slot.export`, `120,000 ms` for `remote.inbox.send`, 5 minutes for `models.ask`) |
| Calls that take longer                | 300,000 ms for `files.*` and `git.*` calls that go through a folder or change a repository; a program's own `timeoutMs`, up to 600,000 ms, for `process.run`                                                                                                                                                           |
| JSON value crossing bridge            | 1 MiB (`3 MiB` for `sync.*` hooks and `syncBackend` plugins' `network.fetch` calls carrying 2 MiB ciphertext Base64)                                                                                                                                                                                                   |
| Pending timers & in-flight host calls | 256 each per plugin                                                                                                                                                                                                                                                                                                    |
| Console log line length               | 8 KiB (truncated)                                                                                                                                                                                                                                                                                                      |
| Crash circuit breaker                 | 3 deadline/memory crashes within 60 seconds disables the script; re-enabling (`plugins.setEnabled`) or reloading (`plugins.reload`) resets the breaker                                                                                                                                                                 |
| Plugin storage (`storage.*`)          | No total limit; 1 MiB of JSON per value, 128 characters per key                                                                                                                                                                                                                                                        |
| Status line (`status.set`)            | 120 characters, single line                                                                                                                                                                                                                                                                                            |
| Random bytes (`random.bytes`)         | 1..256 bytes per call (returned as lowercase hex)                                                                                                                                                                                                                                                                      |
| Crypto & Base64 primitives            | 1 MiB raw byte ceiling per call                                                                                                                                                                                                                                                                                        |
| `network.fetch`                       | 256 KiB request body & 256 KiB UTF-8 response body (`2,560 KiB` for `syncBackend` plugins); 1 s..60 s timeout (default 20 s). A larger answer goes through `network.open`                                                                                                                                              |
| `network.open`, `network.start`       | No limit on a body's size or time; 512 KiB per part read or written; 1 s..300 s timeout for the headers (default 60 s)                                                                                                                                                                                                 |
| `network.listen`                      | 1 MiB of JSON per request and answer, more in parts; 30 s for an answer to begin; 128 unanswered requests per plugin                                                                                                                                                                                                   |
| `models.ask`                          | 4 questions at once per plugin, the others wait; 5 min each                                                                                                                                                                                                                                                            |
| `network.download`                    | 10 MiB per file; max 10 files / 64 MiB held per plugin; 5 min TTL, single-use handle                                                                                                                                                                                                                                   |
| `network.upload`                      | One file of up to 10 MiB that came with a `botChannel.*` event; up to 50 `fields` of 256 KiB in all; 1 s..60 s timeout                                                                                                                                                                                                 |
| `network.ws.*`                        | No limit on open WebSockets                                                                                                                                                                                                                                                                                            |
| `sessions.start`                      | Whatever the user sets on the plugin's page, at once and in 24 hours; no limit until they do                                                                                                                                                                                                                           |
| `remote.stream.send`                  | 256 KiB JSON payload per message                                                                                                                                                                                                                                                                                       |

### Lifecycle and Lazy Activation

A script with [`background.start`](./plugin-api/background.md) loads with Kettu, after Kettu's own start-up work. Every other script is loaded only when a declared trigger occurs (`events`, `views`, `actions`, `slots`, `mentions`, `links`, `tools`, `channels`, `botChannels`, `syncBackend`, `memoryBackend`, `remote.stream`, a schedule of `background`, a clicked notification, or a call to a function under `provides`). Once loaded, the sandbox stays alive until the plugin is disabled, recalled, removed, updated, rolled back, reloaded, tripped by the crash breaker, or the host restarts. Persist durable state in `storage.*` rather than relying on in-memory variables or timers across reloads.

## 6. Host API (`kettu.call` and `kettu.on`)

Scripts interact with Kettu exclusively through `kettu.call(name, ...args)` and `kettu.on(name, listener)`.

### Zero-Permission Primitives

- **Metadata & Settings**: `api.version`, `app.locale`, `app.colorMode`, `settings.get(key)`, `settings.secret(key)`, `status.set(text | null)`, `views.refresh({ view?, params? })`
- **Interface**: `ui.toast(text, tone?)`, `ui.setBadge(entry, value)`, `ui.openView(view, params?)`, `ui.postMessage(message, to?)` to the plugin's own pages ([custom views](plugin-api/custom-views.md)), and as the answer to a user's click `ui.focusSession(id)`, `ui.openArtifact(id)` and `ui.compose(options?)` ([the interface](plugin-api/interface.md))
- **Storage**: `storage.get(key)`, `storage.set(key, value)`, `storage.delete(key)`, `storage.keys()`
- **Cryptography & Encoding** (Node built-in `crypto` & `Buffer`, 1 MiB cap per call):
  - `kettu.call('random.bytes', length)` -> lowercase hex string (`1..256` bytes)
  - `kettu.call('crypto.sha256', { data, encoding?: 'utf8' | 'base64' })` -> `{ hex, base64 }`
  - `kettu.call('crypto.hmacSha256', { key, keyEncoding?: 'utf8' | 'base64' | 'hex', data, dataEncoding?: 'utf8' | 'base64' })` -> `{ hex, base64 }`
  - `kettu.call('encoding.base64Encode', { data, urlSafe? } | { bytes, urlSafe? })` -> `{ base64, byteLength }`
  - `kettu.call('encoding.base64Decode', { data, output?: 'utf8' | 'bytes' })` -> `{ text?, bytes?, byteLength }`

```js
// Example: verifying an HMAC-SHA256 webhook signature inside a QuickJS plugin
const secret = await kettu.call('settings.secret', 'webhookSecret')
const { hex } = await kettu.call('crypto.hmacSha256', {
  key: secret,
  data: rawPayload,
})
```

### Exporting Agent Tools (`tools` permission)

Declare each tool in `extensions["sh.kettu"].tools` with a closed JSON Schema (`additionalProperties: false`) and export a matching function:

```js
exports.lookup = async ({ query }) => {
  return `Result for ${query}`
}
```

Kettu validates arguments against the declared schema, exposes the tool to agents as `<plugin>__<tool>`, and returns thrown errors or timeouts safely to the agent.

The function's second argument is `{ session }`: the session whose agent called the tool, or null. With it the plugin can use [Kettu's own tools](./plugin-api/kettu-tools.md#working-for-a-session) in that session's folder while the function runs.

## 7. Declarative Views, Slots, Search Actions, Mentions, and Link Cards

Plugins never render HTML or CSS in Kettu's own window. Instead, scripts return typed JSON payloads that Kettu renders natively across desktop and web using its own components and theme tokens. What those cannot draw goes into a `custom` view: a page of the plugin's own in an isolated frame, see [custom views](./plugin-api/custom-views.md).

### Declarative Views (`views`)

Declare views with `id`, `kind`, localized `title`, optional `description`, `icon`, and either `pane: true` (session side panel tab) or `page: true` (inline section on the plugin's Marketplace page; mutually exclusive with `pane`). A view with neither shows where an entry under `slots`, an action's `open` or `ui.openView` puts it:

| Kind      | Data Shape                                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`    | `rows` (up to 5,000) with `title`, `subtitle`, `mono`, `icon`, `badges`, `end`, `progress`, `since`, `group`, `actions`, plus `groups` and `empty`      |
| `detail`  | `title`, `subtitle`, `icon`, `badges`, `fields` (up to 50), Markdown `body` (up to 20,000 chars, no raw HTML)                                           |
| `form`    | `fields` (up to 30: `switch`, `choice`, `text`) and a `submit` action                                                                                   |
| `actions` | Optional `text` (up to 500 chars) and 1..12 action buttons                                                                                              |
| `page`    | `blocks` (up to 300): headings, text, figures, progress, charts, tables, lists, images, code, notices, tabs, columns, forms, buttons                    |
| `custom`  | A page of the plugin's own HTML, CSS and JavaScript from `sh.kettu/ui/`, with a required `fallback` view ([custom views](./plugin-api/custom-views.md)) |

Handle `view.data` (30 s deadline) to supply data and `view.action` to handle clicks, optionally returning `{ notice?, error?, open?: { view, params? } }`. Call `views.refresh` when what an open view shows has changed. [Views](./plugin-api/views.md) describes every kind and every block with an example.

### Slots (`slots`)

Declare entries under `slots`, each naming its place. An entry holds one of the plugin's views (`sidebar.page`, `usage.card`, `file.preview`, `code.fence`, `thread.tool-card`; `overview.card` is kept for compatibility and is no longer shown), an action whose click `slot.run` answers (`topbar.action`, `message.action`, `composer.action`, `artifact.action`, `browser.action`, `menu.item`), a line its script sets with `ui.setItem` or gives on `slot.item` (`statusbar.item`, `board.status`, `tray.widget`, `island.item`), an export format (`export.format`, `slot.export`), results in Search (`search.source`, `slot.search`) or a kind of notification the user can turn off alone (`notice.kind`, named as `kind` in `system.notify`). A script is told only what was clicked or shown. A feature takes one slot; more are offered for the user to turn on. See [slots](plugin-api/slots.md).

### Search Actions (`actions`)

Declare entries under `actions` and handle `action.run`. Actions appear in Search under the plugin's group and as buttons on the plugin page. Returning `{ open: { view } }` opens a declared `pane` view beside the active session, or on a page of its own when no session on the same computer is in view.

### `@` Mentions (`mentions`, requires `prompt.attach`)

Handle `mention.search` (3 s deadline, up to 20 items) and `mention.content` (5 s deadline, up to 16,000 chars per item / 48,000 chars per message) to inject external items into prompts as clearly attributed attachments without altering user text.

### Link Reference Cards (`links`)

Declare `https://host/path` patterns (literals, `*`, `{param}`, trailing `**`) restricted to hosts covered by the plugin's `network:` permissions. Handle `link.card` (3 s deadline) to return a structured hover card using one of five layout templates: `summary` (default), `grid`, `media-row`, `media-banner`, or `reference`. Card images (`media.src`, `footer.image`) may be PNG/JPEG/WebP `data:` URLs (up to 512 KiB) or `https://` URLs on permitted domains, which the host fetches and validates before display.

## 8. Pluggable Backends and Bridges

### Cloud Sync Backend (`syncBackend`)

A plugin declaring `syncBackend: { id, title, description? }` can be selected in **Settings > Cloud sync** as an end-to-end encrypted storage backend. Kettu encrypts and decrypts everything on the host before calling the plugin—scripts only ever see opaque Base64 ciphertext (`<= 2 MiB` per object) and metadata.

Handle six hooks (activated via `syncBackend:<id>`):

- `sync.getStatus` -> `{ generation, nextRevision, itemCount, usedBytes, quotaBytes }`
- `sync.listItems` (`{ sinceRevision, limit? }`) -> `{ generation, latestRevision, hasMore, items }`
- `sync.getItem` (`{ domain, itemId }`) -> `SyncBackendItem | null`
- `sync.putItem` (`{ domain, itemId, generation, expectedEtag, ifNoneMatch?, schemaVersion, ciphertextBase64, deviceId? }`) -> `{ ok: true, revision, etag, sizeBytes, updatedAt }` or `{ ok: false, conflict: true, currentEtag, currentRevision }`
- `sync.deleteItem` (`{ domain, itemId, generation, expectedEtag, deviceId? }`) -> `{ ok: true, revision, etag, tombstoneExpiresAt }` or `{ ok: false, conflict: true, currentEtag, currentRevision, reason?, currentGeneration? }`
- `sync.resetVault` -> `{ generation, nextRevision, updatedAt }`

Two computers may write at the same time, and what arrived first must not get lost:

- `expectedEtag` names the version a write or deletion replaces. Refuse it with a conflict when another one is stored.
- `ifNoneMatch: '*'` (from Kettu 0.1.100, with `expectedEtag: null`) means the item must not exist yet. Refuse it with a conflict when a live item is there; one that was deleted may be created again.
- Have the server check, with `If-Match` and `If-None-Match` or a transaction, rather than reading first and writing after. This goes for an index shared by all items too, and for the first time it is written.
- `reason` of a refused deletion (from Kettu 0.1.100) is `etag_mismatch`, `not_found` or `vault_generation_mismatch`, the last with `currentGeneration`.

From Kettu 0.1.100 the host reads an item before it creates it and again after, and before it deletes it, and takes any content that is not its own for a conflict, so plugins that do not know these fields are covered as well. This is no guarantee: when the storage cannot check a condition, another computer's write that lands between two of these steps can still be replaced or deleted without either noticing. Say so in your plugin's description if that is the case.

To report a failure, throw an error from the handler. When the last answer to the script's `network.fetch` in that call was a `401`, Kettu takes it as a refused sign-in (from Kettu 0.1.99): automatic sync stops until the user changes a setting of the plugin or starts a sync. After any other failure it tries again at growing intervals.

### Memory Backend (`memoryBackend`)

A plugin declaring `memoryBackend: { id, title, description?, layers, capabilities }` can back any subset of `global`, `project`, and `bot` memory layers in **Settings > Memory**. Project scopes carry portable `projectKey` + `projectName` identifiers (never local paths).

A chosen backend receives the text of the user's memories in every layer it is used for. The install confirmation and **Settings > Memory** tell the user so.

Handle seven hooks (activated via `memoryBackend:<id>`):

- `memory.getStatus` (5,000 ms deadline) -> `{ healthy, summary?, counts?, quota? }`
- `memory.getSessionContext` (1,500 ms **hard fail-open** deadline) -> `{ kind: 'entries', entries, total? }` or `{ kind: 'text', text, total? }`
- `memory.list` (`{ scope, query?, offset, limit }`) -> `{ items, hasMore, total?, mode? }`
- `memory.get` (`{ scope, id }`) -> `MemoryBackendEntry | null`
- `memory.create` / `memory.update` -> `{ ok: true, entry }` or `{ ok: false, code, message }`
- `memory.delete` -> `{ ok: true, deleted }` or `{ ok: false, code, message }`

### Notification Channels (`channels`)

Each entry under `channels` has an `id`, a `title` and an optional `description`. The user picks on the plugin's page which kinds of notices go to it, and each one reaches the script as `channel.notice` with `channel`, `kind`, `title` and, with `sessions.content`, `text` of at most 500 characters.

From Kettu 0.1.99 the notice of a Routine's run that ended also has `fullText`, wherever it has `text`: the whole answer, or the whole error of a run that failed, as Markdown of up to 64 KB with secrets masked. `text` is still its first line, so a plugin that does not know the field works as before. Send all of it, and cut it only where the service does, saying so:

```js
const LIMIT = 4000
const CUT = '\n\n(cut, open Kettu to read the rest)'

kettu.on('channel.notice', async (notice) => {
  const text = notice.fullText ?? notice.text ?? ''
  await send(notice.title, text.length > LIMIT ? text.slice(0, LIMIT - CUT.length) + CUT : text)
})
```

### Bidirectional Bot Channels (`botChannels`, requires `bots.bridge`)

A Bot channel lets people talk to the user's Bots from a chat service. The plugin carries messages both ways and says what it knows of each: who wrote it, and what it is about. Kettu picks the session, applies what the Bot's owner allows and runs the agent. A plugin cannot choose the agent, the model or the effort; only the user does, in Kettu.

[`packages/plugin-api/sample-channel/`](../packages/plugin-api/sample-channel/) is a complete channel with everything below.

#### The smallest channel

A channel works with no roles and no keys. Declare it, with the credentials each Bot needs:

```json
"permissions": ["bots.bridge", "network:chat.example.com"],
"botChannels": [
  {
    "id": "example-chat",
    "title": { "en": "Example Chat" },
    "capabilities": { "direct": true, "group": true },
    "connection": {
      "ownerIdentity": "platform",
      "fields": [{ "key": "token", "type": "secret", "title": "Bot token", "required": true }]
    }
  }
]
```

Then answer four events and pass on what people write to the bot (`listen`, `stopListening`, `whoAmI` and `send` are yours):

```js
kettu.on('botChannel.test', async ({ connection }) => ({
  ok: true,
  identity: await whoAmI(connection.id), // { id, label }
}))
kettu.on('botChannel.start', ({ connection }) => void listen(connection.id))
kettu.on('botChannel.stop', ({ connection }) => stopListening(connection))
kettu.on('botChannel.reply', ({ connection, chatId, payload }) =>
  send(connection, chatId, payload.body),
)

// In `listen`, for every message to the bot:
await kettu.call('bots.inbound', {
  channel: 'example-chat',
  connection,
  dedupId: message.id,
  chatId: message.room,
  senderId: message.from.id,
  senderLabel: message.from.name,
  isDirect: message.private,
  text: message.text,
})
```

The user pairs their own account by sending the bot `/pair` with the code Kettu shows, and is then its owner. Everyone else is `other` and gets no answer unless the owner allows it. Each private chat is one session, and so is each group.

#### One session per topic: `key`

Give a message a `key` when a group holds more than one conversation: a topic, a thread, an issue. `keyTitle` names the session.

```js
key: `${repo}#${issue.number}`,
keyTitle: `#${issue.number} ${issue.title}`,
```

| Message                         | Session                                                         |
| ------------------------------- | --------------------------------------------------------------- |
| With a `key`                    | One for the key, also when its messages come from several chats |
| Without one, in a group         | One for the group                                               |
| Without one, in a private chat  | One for that chat                                               |
| In the owner's own private chat | Always one of its own, whatever its `key`                       |

A key has at most 200 characters, and a longer one fails the call. Keys are compared as they are, so put in all that makes one unique, such as the repository. When `keyTitle` changes, Kettu renames the session, unless the user named it.

#### Who may do what: `roles`

List the roles people have on the service and suggest what each may do, then name the sender's `role` with every message:

```json
"roles": [
  { "id": "member", "title": { "en": "Team members" }, "default": "ask" },
  { "id": "guest", "title": { "en": "Guests" }, "default": "ignore", "choices": ["ignore", "ask"] }
]
```

| `default` | What the role gets                                                                 |
| --------- | ---------------------------------------------------------------------------------- |
| `ignore`  | No answer                                                                          |
| `ask`     | An answer, with every change waiting for the owner                                 |
| `act`     | The work done without asking, within what the owner lets the Bot do in the project |

- **The owner decides.** A new connection starts at your suggestions, and the owner may change each, also for a single group. `choices` limits what they can pick, and must include `default`.
- **A role you add in an update changes nothing by itself.** People with it get no answer until the owner agrees to it. A role the channel does not list never gets one. Only a connection from before roles on a channel with `"pairing": false` differs: it answered everyone, so its other roles are at `ask` until the owner chooses.
- **`owner` is reserved.** With pairing, only a paired account is the owner, whatever `role` says, and a sender without a role is `other`; list `other` if you leave some senders without one. With `"pairing": false`, Kettu believes the plugin, so send `"role": "owner"` with the owner's messages. One without a role is `other`, and the owner's only where the channel lists no roles.
- **Do not filter by role yourself.** Pass every message on with its role, or the owner's choice has no effect.
- **Roles only the service or the user's server knows** go in `roles` of the `botChannel.test` answer or of `bots.channelStatus`. They replace the manifest's for that connection; an empty list goes back to the manifest's.
- **Answers** to the owner and to roles at `act` are sent at once. The owner sees an answer to a role at `ask` first, unless they turn that off; `"replyReview": false` suggests it off.

An id has lowercase letters, digits and hyphens, at most 40. A channel lists at most 24 roles, with titles of up to 40 characters and descriptions of up to 200.

#### Other bots

Pass a bot's message on with `fromBot: true`. Kettu drops it, so two bots in one group never answer each other. It also drops messages from its own bots on the channel, which it knows by the `identity` each connection reports.

#### On an older Kettu

`bots.list` answers `roles: true` on a Kettu that reads `key`, `keyTitle`, `role` and `fromBot`. An older one ignores all four and would answer another bot. Ask once when a connection starts and, without `roles: true`, pass on only what the plugin passed on before it had roles, and no messages of bots:

```js
const { roles } = await kettu.call('bots.list', { channel: 'example-chat', connection })
if (!roles && message.from.bot) return
```

To test this, load the plugin in the [test harness](../packages/plugin-api/README.md#local-sandbox-testing-kettuaiplugin-apitesting) with `olderKettu: true`.

#### Every hook and call

Declare one or more chat integrations under `botChannels` with capabilities (`direct`, `group`, `pairing`, `replyModes`, `scopes`, `sharedApp`, `proactiveSend`, `outboundFiles`) and optional per-Bot `connection` credential schemas (`fields`, `ownerIdentity: 'platform' | 'connection'`).

- Handle `botChannel.start`, `botChannel.stop`, `botChannel.reply`, `botChannel.send` (optional hook returning `{ ok, messageId?, error?, code? }` for host-initiated proactive outbound push to paired targets; declare `proactiveSend: true` with it, or no Routine can report to the channel), and `botChannel.test`.
- Call `bots.inbound` to deliver normalized external messages (including optional `network.download` file handles), `bots.list` to inspect routed Bots, `bots.channelStatus` to report connection status, and `bots.credentials` to fetch a Bot connection's keychain credentials. Inbound messages take up to 16,000 characters of text and up to 5 files of 10 MB each; omitted files or cut text are noted to the Bot and sender.
- A private message (`isDirect: true`) may carry `chatTitle`, such as the sender's name: Kettu cleans it and uses it as the title of the chat it opens, instead of the default one. It never renames an open chat, and changes neither pairing nor permissions.
- With `outboundFiles`, a reply or proactive message the Bot sends files with carries `payload.files` on `botChannel.reply` and `botChannel.send`: at most 5 of `{ handle, name, size, mimeType, kind: 'image' | 'file' }`, each up to 10 MB. Send each on with `network.upload({ url, method?, headers?, timeoutMs?, file: { handle, field?, name?, contentType? }, fields? })`, which follows the address rules of `network.fetch` and returns what it returns: `file.field` makes it a `multipart/form-data` request with `fields` as text parts, and without it the file's bytes are the whole body. The bytes never enter the sandbox. A handle works only for the plugin it was given to, as often as needed, until the listener settles or runs out of its 115 seconds, so await every upload before returning.
- Without `outboundFiles`, or in a plugin version that does not know files yet, the text arrives as before with one line added that says how many files could not be sent.
- A plugin may hold as many WebSockets as its connections need; open the next socket of a dropped connection yourself.
- `bots.inbound` uses Kettu's Bot router and guardrails independently of the limits the user sets for `sessions.start`.

## 9. Tier 3 Native Plugins

Any plugin can bring a program of its own with the permission `native` and `native.programs` in its manifest. Kettu downloads it from a GitHub release, checks its SHA-256, starts and stops it with the plugin, and passes JSON lines between it and the plugin's script. [A program of your own](./plugin-api/native.md) is the page on it.

Kettu's own native plugins, such as the overlay around the macOS notch, need more than that: a stream for frames and rights of their own in the host. They have another manifest form (`native: true`, or an object without `programs`), which the Marketplace takes from nobody else, and come over Kettu's signed release channel:

- Release channel manifests are verified with Kettu's Ed25519 release signing keys, and every downloaded binary is verified by SHA-256 before activation.
- Helper processes spawn with a minimal sanitized environment (no user shell env, agent credentials, or cloud tokens), communicate control frames over bounded `<= 1 MiB` stdio JSON lines, and use per-launch `0600` Unix domain sockets / Windows named pipes authenticated by a 32-byte one-time token for binary streaming.
- Native helpers share a 3-crashes-per-minute circuit breaker so a helper crash never destabilizes Kettu.

Remote Desktop was such a plugin until it became part of the app. Its program still talks to Kettu over the same kind of channel, but it ships with the app and is turned on in **Settings › Remote control**, not installed.

## 10. External Quota Sources (`quotaSource`)

A Tier 2 plugin can supply read-only plan quota cards to **Usage › Plan quota**, the sidebar plan ring, and Model Provider session composer limit notices by declaring `extensions["sh.kettu"].quotaSource` in `plugin.json`:

```json
{
  "extensions": {
    "sh.kettu": {
      "api": 1,
      "script": "sh.kettu/main.js",
      "permissions": ["network.custom", "providers.read"],
      "settings": [
        { "key": "baseUrl", "type": "url", "title": { "en": "Gateway URL" } },
        { "key": "token", "type": "secret", "title": { "en": "Read-only token" } }
      ],
      "quotaSource": {
        "id": "my-gateway",
        "title": { "en": "My Gateway" },
        "minRefreshSeconds": 60
      }
    }
  }
}
```

- **Hook**: Register `kettu.on('quota.read', async ({ reason, locale }) => ({ version: 1, cards: [...] }))`. The host activates the script on demand (10 s deadline) and validates/clamps every card.
- **Invalidation**: Call `kettu.call('quota.invalidate')` to ask Kettu to refresh your source immediately (throttled to once every 5 s per plugin).
- **Provider matching**: Requesting `"providers.read"` grants `kettu.call('providers.list')`, which returns sanitized provider summaries (`id`, `name`, `kind`, `presetId`, `isLocal`, `endpoints`, `models`) without API keys or custom headers. Populate `card.route = { providerId, active }` so Kettu can surface quota notices when a session routes through that Model Provider.
- **Zero-PII deduplication**: For single-account cards (not `pooled`), set `accountIdentityHash` to the lowercase hex SHA-256 digest of `"kettu:quota-account:v1\0" + canonicalBrand + "\0" + email.trim().toLowerCase()` (using `kettu.call('crypto.sha256', ...)`). Kettu merges matching accounts across native subscriptions and all external sources automatically, displaying the newest reading without duplicating cards.
- **Boundary**: External quota sources are strictly read-only plan limits/balances and never write to Kettu's Usage statistics database. Model Providers that expose the same v1 JSON payload directly over HTTP `GET /v1/kettu/quotas` can also be configured in **Settings › Model APIs** without a plugin.

## 11. Local Development and Verification

### With an agent

Ask an agent in Kettu for the plugin. Its `kettu-plugins` skill has it read this guide first and gives it three tools:

| Tool            | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `create_plugin` | Writes a plugin that already works into a new folder inside the session's: manifest, script, test, `AGENTS.md`, and the types and test harness of this version of Kettu under `node_modules/@kettuai/plugin-api`. In a folder that holds a plugin it only writes the types and harness again                                                                                                                                                                                                                                                                             |
| `reload_plugin` | Loads an installed plugin from its folder again, starts its script and returns its state and what it logged. When the folder now asks for more permissions, has a new script or MCP server, or holds a high-risk permission, or when a skill, command, role or workflow in it is new or changed (from 0.1.99), the user agrees first in the card of `install_extension`, unless the session's mode lets installs through. Outside Full access it loads only a folder inside the session's (from 0.1.99); for any other, the user presses **Reload** on the plugin's page |
| `check_plugin`  | Returns a plugin's state, what it still needs and its log. For one loaded from a folder, `view` returns what that view shows and `action` runs a Search action; both need a session that may act without asking (for `view` from 0.1.99)                                                                                                                                                                                                                                                                                                                                 |

An MCP client outside Kettu can read a plugin's state with `check_plugin`, but it has no session: it cannot create, reload or try a plugin (trying a view is refused from 0.1.99).

### By hand

1. Start from the template: `node packages/plugin-api/create.mjs my-plugin` in a checkout of this repository, or make a folder with `plugin.json` (and `sh.kettu/main.js` for Tier 2).
2. For completion and type checks of `kettu.call`, `kettu.on` and the hooks, add [`@kettuai/plugin-api`](../packages/plugin-api) as a development dependency, or copy its `index.d.ts` and `files.d.ts` and name them with `/// <reference path="..." />`.
3. In Kettu, open **Marketplace > Installed** and add the local plugin folder. Local plugins are marked as **Dev**. `node_modules`, version control and caches in the folder are left out, as they are when it is published; a link anywhere else refuses the folder.
4. After editing files in the folder, click **Reload** on the plugin's page (which re-reads the manifest/script and resets any crash circuit breaker). The page shows the plugin's recent output, which is also in Kettu's logs under `plugin:<pluginId>`.
