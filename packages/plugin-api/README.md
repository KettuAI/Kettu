# `@kettuai/plugin-api`

TypeScript definitions and a zero-dependency local sandbox test harness for Kettu plugins (API
version 1), published under the MIT license.

## Installation

```bash
npm install -D @kettuai/plugin-api
```

To start a plugin with a manifest, a script, a test and this package set up, run
`create-kettu-plugin my-plugin` from it, or ask an agent in Kettu for one.

In a plain JavaScript plugin script (`sh.kettu/main.js`), enable full editor completion and
`tsc --noEmit` checking with `// @ts-check`:

```js
// @ts-check
/// <reference types="@kettuai/plugin-api" />

exports.digest = async () => {
  const { sessions } = await kettu.call('sessions.list', { limit: 100 })
  return sessions.length
}
```

## Local sandbox testing (`@kettuai/plugin-api/testing`)

`@kettuai/plugin-api/testing` runs your plugin script inside an isolated `node:vm` context with no
Node or Web globals, enforces `plugin.json` permissions and network allowlists, clones values across
the host boundary as JSON, and provides a deterministic fake clock:

```mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadPlugin } from '@kettuai/plugin-api/testing'

test('posts working session digest', async () => {
  const plugin = loadPlugin('.', {
    sessions: [
      {
        id: 's1',
        title: 'Build',
        project: '/proj',
        agent: 'claude',
        state: 'running',
        doing: 'working',
        parentId: null,
        createdAt: 1766188800000,
        updatedAt: 1766188800000,
        archived: false,
      },
    ],
    fetch: () => ({ status: 204, body: '' }),
  })
  const reply = await plugin.hook('view.action', { action: 'post' })
  assert.equal(reply.notice, 'Posted, the webhook answered 204')
})
```

The harness reads a call's options with the functions Kettu itself uses, in `checks.mjs`, so a call
Kettu refuses fails in your test with the same words. [`CHANGELOG.md`](./CHANGELOG.md) says what
changed from one version of Kettu to the next.

You can also spin up inline plugins without files on disk using `loadPluginFromSource({ manifest, source }, options)`.

`files.*`, `process.*` and `git.*` work on a computer the test makes up. Nothing on yours is read or run:

```mjs
test('writes the changelog after the tests pass', async () => {
  const plugin = loadPlugin('.', {
    files: { projects: { app: { 'CHANGELOG.md': 'old' } } },
    processRun: ({ command }) => ({ exitCode: command === 'npm' ? 0 : 1 }),
    git: { 'git.log': { commits: [], nextCursor: null } },
  })
  await plugin.hook('action.run', { action: 'release' })
  assert.match(plugin.files.text({ project: 'app', path: 'CHANGELOG.md' }), /^## /)
  assert.equal(plugin.commands[0].command, 'npm')
  assert.equal(plugin.gitCalls.at(-1).call, 'git.commit')
})
```

`plugin.files.change(at, text)` changes a file as the user would, and `plugin.programs` holds what
`process.start` started, each with `output(text)` and `exit(code)` to speak for it. `plugin.native`
stands in for the plugin's own program: `start()` starts it as Kettu does, `sent` is what the script
told it, and `say(message)` and `exit(how)` speak for it.

A plugin script runs in its own sandbox on the host with one global, `kettu`: `kettu.call(name,
...args)` resolves with a call's result and `kettu.on(name, listener)` listens to an event. Nothing
else of Kettu is reachable. `index.d.ts` lists every call and event, and
[`docs/plugins.md`](../../docs/plugins.md) is the full plugin developer guide.

## Permissions

A manifest asks for permissions under `extensions["sh.kettu"].permissions`, and a script may use
only the calls of the permissions the user agreed to for the installed version. A call without its
permission fails with an error that names it. [`docs/plugin-api/`](../../docs/plugin-api/README.md) has
a page on each part, with examples.

| Permission                          | Risk    | Calls / Capabilities                                                                                                                                                                                                                             |
| ----------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| none                                |         | `api.version`, `app.locale`, `app.colorMode`, `settings.get`, `settings.secret`, `storage.*`, `random.bytes`, `crypto.sha256`, `crypto.hmacSha256`, `encoding.base64Encode`, `encoding.base64Decode`, `status.set`                               |
| `network:<domain>`, `network:*.<d>` | normal  | `network.fetch`, `network.open`, `network.start`, `network.download`, `network.upload` and `network.ws.*` for that host or its subdomains (default-port HTTPS/WSS only, no private networks)                                                     |
| `network:*`                         | high    | The same calls for any public address, any port and HTTP included                                                                                                                                                                                |
| `network.custom`                    | high    | Allows the same calls to reach origins saved by the user in `url` settings or Bot channel connection URL fields                                                                                                                                  |
| `network.listen`                    | high    | `network.listen` and the `network.request` event: an HTTP address on this computer that the script answers                                                                                                                                       |
| `models.ask`                        | caution | `models.ask` and `models.delta`: one question to the user's light model or a model provider, with no tools                                                                                                                                       |
| `providers.register`                | high    | `providers.register`, `providers.update`, `providers.unregister`: model providers that belong to the plugin                                                                                                                                      |
| `agents.register`                   | high    | `agents.register`, `agents.unregister`: agents that speak ACP, each a program the plugin chooses and Kettu starts on this computer with the user's access                                                                                        |
| `sessions.summary`                  | normal  | `sessions.list`, `sessions.get` and the session, workflow step and AutoFix events: state, progress, model, branch and pull requests, none of the conversation                                                                                    |
| `sessions.content`                  | high    | `sessions.read` with tool calls, `sessions.search`, `session.output`, message text in `session.beforeSend`, tool titles and plan steps, and session text in channel notices                                                                      |
| `sessions.start`                    | high    | `sessions.start`, `sessions.limits`, and `sessions.send` to sessions started by this plugin; the user may set how many, and how freely they work                                                                                                 |
| `sessions.control`                  | high    | `sessions.send` to any of the user's sessions, `sessions.stop`, `sessions.resume`, `sessions.archive`, `sessions.unarchive`, `sessions.rename`, `sessions.pin`, `sessions.setAgent`, `sessions.fork`, `sessions.queue` and `sessions.clearQueue` |
| `tools`                             | normal  | Exposes functions declared under `tools` on Kettu's MCP service for agents to call                                                                                                                                                               |
| `prompt.attach`                     | caution | `session.beforeSend` hook (attach context) and composer `@` mention sources (`mentions`)                                                                                                                                                         |
| `prompt.rewrite`                    | high    | `session.beforeSend` hook (rewrite the message, or hold it back)                                                                                                                                                                                 |
| `routing.choose`                    | caution | `session.beforeRoute` hook (choose the account a turn runs on, among the ones the user lets take over from each other)                                                                                                                           |
| `requests.check`                    | caution | `session.permissionRequested` hook (may deny an agent tool request, never allow) and `session.beforeTool` hook (stop a tool before it runs, with Claude Code and Pi)                                                                             |
| `requests.decide`                   | high    | `session.permissionRequested` hook (may also allow a request once, while the user lets it)                                                                                                                                                       |
| `requests.answer`                   | high    | `requests.answer` and permission request details in `channel.notice` (`allow_once` or `deny`)                                                                                                                                                    |
| `bots.bridge`                       | high    | `bots.list`, `bots.inbound`, `bots.channelStatus`, `bots.credentials`, and `botChannels` hooks                                                                                                                                                   |
| `kettu.connector`                   | high    | `connector.session` (Kettu Cloud Connector endpoint, host id, and bearer token)                                                                                                                                                                  |
| `remote.hosts`                      | normal  | `remote.hosts.list` (sanitized paired host summaries without IPs, keys, or tokens)                                                                                                                                                               |
| `remote.stream`                     | high    | `remote.inbox.status`, `remote.inbox.send`, `remote.stream.send`, `remote.message` events, and Tier 3 local stream bus channels                                                                                                                  |
| `remote.forward`                    | high    | `remote.forward.listPorts`, `remote.forward.open`, `remote.forward.close`, `remote.forward.list` (loopback-only tunnels)                                                                                                                         |
| `desktop.control`                   | high    | Desktop input injection and control mode for native remote-desktop plugins (verified at runtime by the host)                                                                                                                                     |
| `usage.read`                        | normal  | `usage.buckets.list`, `usage.limits.list` and a turn's numbers on `session.turnEnded` (opaque keys; no PII or extra provider requests)                                                                                                           |
| `providers.read`                    | normal  | `providers.list` (sanitized summaries of configured Model Providers on this host; never exposes API keys or custom headers)                                                                                                                      |
| `projects.paths`                    | caution | Adds `projectPath`, the folder, where the session, task and `workspace.*` calls and events name a project by `projectKey` and `projectName`                                                                                                      |
| `workspace.read`                    | normal  | `workspace.*` lists of projects, tasks, workflows, Routines, artifacts, agents, MCP servers, commands, roles and Bots by name and state, and `workspace.changed`                                                                                 |
| `projects.add`                      | caution | `projects.add` (asks the user in a confirmation card to add a local folder as a Kettu project; never adds without confirmation)                                                                                                                  |
| `files.read`                        | high    | Files of projects, sessions and what the user chose in a `folder` or `file` setting: `files.stat`, `files.list`, `files.read`, `files.search`, `files.watch`, `files.unwatch` and `files.changed`                                                |
| `files.write`                       | high    | Files of projects, sessions and what the user chose in a `folder` or `file` setting: `files.write`, `files.mkdir`, `files.move`, `files.copy` (with `files.read` too) and `files.delete` (to the trash)                                          |
| `files.anywhere`                    | high    | Lets the two above take an absolute path; Kettu's own data, other plugins, browsers' profiles and files with keys or sign-ins stay closed                                                                                                        |
| `process.run`                       | high    | `process.run`, `process.start`, `process.write`, `process.kill`, `process.list`, `process.output` and `process.exit`                                                                                                                             |
| `git.read`                          | caution | `git.status`, `git.branches`, `git.changes`, `git.diff`, `git.log`, `git.pullRequest` and `git.changed`                                                                                                                                          |
| `git.write`                         | high    | `git.commit`, `git.push`, `git.pull`, `git.fetch`, `git.switch`, `git.createBranch`, `git.discard`, `git.stash`, `git.createPullRequest`, `git.mergePullRequest`                                                                                 |
| `native`                            | high    | A program of the plugin's own, named under `native.programs`: `native.start`, `native.stop`, `native.send`, `native.message` and `native.exited`                                                                                                 |

## Tools, settings and storage

A plugin with the `tools` permission lists its tools in its manifest under `tools`: a name, a
description and the arguments each takes (strings, numbers, integers and booleans). The script
exports a function of the same name; Kettu lists the tool on its MCP service as `<plugin>__<tool>`
for every agent, asks about a call as it does for any tool, and answers the agent with an error
when the script throws, crashes or runs past its time limit. Tools go when the plugin is turned
off or removed.

The settings a manifest declares under `settings` (switches, choices, short texts, URLs and secrets) are
drawn on the plugin's page in the Marketplace and listed for agents, who may change all but the
secrets. Setting `title`, `description`, and `select` option `title` fields accept either a plain
string or a BCP-47 language map (such as `{ "en": "API token", "zh-CN": "API 令牌" }`). A script reads them with `settings.get` and `settings.secret`, and hears of a change as
`settings.changed`. A secret is kept in the system's key store and shown only as set or not set. A
text, URL or secret the plugin cannot work without is marked `"required": true`: while one is empty,
Kettu shows the plugin as needing setup and asks for it on the plugin's page.

```json
"settings": [{ "key": "token", "type": "secret", "title": "API token", "required": true }]
```

`status.set(text)` keeps one line about the plugin that the user sees under its name, such as
who it is signed in as or that a key was refused: plain text of at most 120 characters, with line
breaks and runs of spaces folded into one space; null or an empty text clears it. It needs no
permission and is kept until the script sets another, the plugin's state that Kettu judges (ready,
needs setup, off or stopped after crashing) never follows it.

Each plugin also has a small storage of its own, read and written with `storage.get`,
`storage.set`, `storage.delete` and `storage.keys`. It is removed with the plugin.

The sandbox has no source of randomness but `Math.random`, which is no good for a secret.
`random.bytes(length)` gives 1 to 256 bytes from the system's cryptographic source as lowercase
hex, so `2 * length` characters, and needs no permission.

For webhook signature verification, request signing (such as S3/WebDAV/HMAC tokens), and binary
payload encoding without bundling pure-JS polyfills, the host also exposes four zero-permission
primitives backed by Node's built-in `crypto` and `Buffer`, each capped at 1 MiB per call:

- `crypto.sha256({ data, encoding?: 'utf8' | 'base64' })` -> `{ hex, base64 }`
- `crypto.hmacSha256({ key, keyEncoding?: 'utf8' | 'base64' | 'hex', data, dataEncoding?: 'utf8' | 'base64' })` -> `{ hex, base64 }`
- `encoding.base64Encode({ data, urlSafe? } | { bytes, urlSafe? })` -> `{ base64, byteLength }`
- `encoding.base64Decode({ data, output?: 'utf8' | 'bytes' })` -> `{ text?, bytes?, byteLength }`

## Downloads

`network.fetch` hands back at most 256 KB of text; `network.open` and `network.read` give an answer
of any size in parts, as [Reaching the network](../../docs/plugin-api/network.md) shows. For a file,
such as a photo a chat message brings, `network.download(url, init)` sends a GET to an address
`network.fetch` could reach and keeps the body, up to 10 MB, on the host: the script gets `{ status,
headers, file }`, with `file` as `{ handle, size }` for a 2xx response, and passes `{ name, handle
}` in the `files` of `bots.inbound`, `{ hostId, handle, fileName }` to `remote.inbox.send`, or `{
handle }` as the `body` of another request. A handle works once, for the plugin that downloaded it,
for 5 minutes or until its script is unloaded, and a plugin holds at most 10 such files, 64 MB in
all. Small files may still go to `bots.inbound` as `{ name, base64 }`, within the 1 MB of JSON one
call carries.

## Uploads

A Bot may send files and images with its reply. A channel that declares `outboundFiles` in its
`capabilities` gets them in `payload.files` of `botChannel.reply` and `botChannel.send`, each as
`{ handle, name, size, mimeType, kind }` with `kind` as `image` or `file`: at most 5, of at most
10 MB each. The script never holds the bytes; it sends them on with `network.upload`, to an address
`network.fetch` could reach, and gets what `network.fetch` gives:

```js
kettu.on('botChannel.reply', async ({ chatId, payload }) => {
  for (const file of payload.files ?? []) {
    await kettu.call('network.upload', {
      url: 'https://api.example.com/upload',
      headers: { authorization: `Bearer ${token}` },
      // A multipart form; without `field`, the file's bytes are the whole body.
      file: { handle: file.handle, field: file.kind === 'image' ? 'photo' : 'document' },
      fields: { chat_id: chatId },
    })
  }
})
```

A handle works for this plugin alone, more than once if a platform wants a second try, and only
until the listener settles, so await every upload in it. A message with files gives the listener 115
seconds. A channel that does not declare `outboundFiles` gets the text as before, with one line
added that says how many files could not be sent.

## Bot channels

A plugin with `bots.bridge` connects a chat service to the user's Bots. It passes messages on with
`bots.inbound` and sends the answers of `botChannel.reply`. Two things are optional: a `key`, which
gives each topic or issue a session of its own, and `roles`, which say who may do what and leave the
last word to the Bot's owner. The [developer guide](../../docs/plugins.md) explains both, and
[`sample-channel/`](https://github.com/KettuAI/Kettu/tree/main/packages/plugin-api/sample-channel)
is a complete channel.

The test harness reads messages and roles as Kettu does and keeps them in `plugin.inbounds`. It
answers as a new connection would, with each role at what the plugin suggests. Load the plugin with
`{ olderKettu: true }` to see what it passes on to a Kettu that knows neither keys nor roles.

## When a script runs

The first thing that wakes a plugin loads its script into a sandbox: an event, view, Search action,
mention source, kind of link, tool or notification channel that its manifest declares. A load runs
the script from the top, so whatever is outside a listener runs again each time. Once loaded, the
sandbox stays loaded between calls, with its variables and its pending timers, until one of these:

- the plugin is turned off, removed, updated, rolled back or reloaded from its folder;
- the script passes a limit, which stops it: a call, listener or timer callback that runs too long
  without yielding (2 seconds, 500 ms for the two hooks that answer in 500 ms) or memory past
  64 MB. Three such stops in a minute turn the plugin off until the user turns it on again;
- Kettu's plugin host or agent host restarts, as when the app quits or is updated, or crashes.

Nothing unloads a script for being idle, and a timer neither keeps a script loaded nor drops it:
Kettu stops its plugin host only when no script is loaded. So a script that polls with
`setTimeout` can rely on staying loaded for as long as none of the above happens, and on nothing
more. Its timers and everything in memory go with the sandbox, which no listener can see coming,
and a script that was dropped runs again only when something it declares wakes it. A script that
must keep going therefore starts its timers from code a declared trigger runs, keeps what it needs
to resume in `storage`, and reads that when it loads. A script holds at most 256 pending timers
and 256 calls that have not been answered.

## Events

Besides `app.locale` and `app.colorMode`, Kettu sends its own events to the plugins that name them in
`extensions["sh.kettu"].events` and hold the permission each needs, and loads a plugin's script only
when one of them happens. Every event is listed in `index.d.ts` with its permission and payload.
Events come only from sessions the user works in, and a plugin never gets what was said in a
session without `sessions.content`.

Four events are hooks, whose listeners answer within 500 ms or are skipped: `session.beforeSend`
attaches content to a message, rewrites it or holds it back, `session.beforeRoute` picks the account
a turn runs on, `session.permissionRequested` denies a request for a tool or allows it once, and
`session.beforeTool` stops a tool before it runs. What each may answer depends on the plugin's
permissions; [Messages and approvals](../../docs/plugin-api/messages-and-approvals.md) has them all.

Files, programs and Git are reached only with their permissions, by the calls of
[`docs/plugin-api/`](../../docs/plugin-api/README.md): `files.*`, `process.*` and `git.*`. Whatever is
granted, no call asks for system permissions, gives an agent's or GitHub's credentials, reaches
another plugin's data or touches Kettu's window. A program run with `process.run` can do anything the
user can, which is what they are told before they agree.

## Views

A manifest declares views under `extensions["sh.kettu"].views`, each with an `id`, a `kind` (`list`,
`detail`, `form`, `actions`, `page` or `custom`), a `title` by language and optionally a `description` and an `icon`.
A plugin that declares views needs a script. Opening a view wakes the script, which answers the
`view.data` hook with the data of the declared kind, and an action the user runs reaches its
`view.action` hook. Neither needs a permission. Kettu checks the answer and draws it with its own
components, in the desktop app and in the web client, so a script only gives data and never
draws; an answer that does not fit, a script that throws or one that is not done in 30 seconds
shows as an error in that view and nothing else. A script that throws is shown its own message,
as plain text cut at 300 characters, so a thrown `Error` should say what the user can do. A request
that fails before it reaches the script says so, and not that plugins are not running.

| Kind      | Data                                                                                      |
| --------- | ----------------------------------------------------------------------------------------- |
| `list`    | `rows` with a title, subtitle, icon, badges, end figure and actions                       |
| `detail`  | a title, fields and a Markdown `body`                                                     |
| `form`    | switch, choice and text `fields` and a `submit` action                                    |
| `actions` | a line of text, whose line breaks are kept, and the buttons that run the script's actions |
| `page`    | `blocks`: figures, charts, tables, lists, forms and more                                  |

A `custom` view is a page of the plugin's own HTML, CSS and JavaScript in a frame of its own, with no
network and nothing of Kettu's window in reach. It and the script say JSON to each other, with
`kettu.postMessage` and `ui.message` one way and `ui.postMessage` and `kettu.onMessage` the other. See
[custom views](../../docs/plugin-api/custom-views.md).

Line breaks are kept in the text of an `actions` view, a row's `subtitle` (up to three lines), a
`detail` view's `subtitle` and the `value` of its fields; a `detail` view's `body` is Markdown and
follows Markdown's own rules.

Every kind may also carry a `scope` for its context bar and `actions` as buttons at its foot. An
action runs the script, or with `open` goes to another view of the plugin; a `destructive` one is
confirmed first. Texts are cut at their limits, rows past 5,000 are dropped, and any other list past
its limit is refused; `index.d.ts` states the limits. An unknown icon is left out, and a field a later
version adds is ignored.

## Panes and Search actions

A view with `"pane": true` is also a pane: the side panel lists it under its title, with the plugin's
icon, and opens it as a tab of the session's panel, drawn like any view. Opening one wakes the script
as `view.data` does, and a pane of a plugin that is turned off or removed shows that view's error.

A view with `"page": true` is drawn only on the plugin's own page in the Marketplace, never in a
session: one for the plugin's state, a test or whether it is connected. A view is never both a pane
and a page view. The plugin's page also lists its Search actions as buttons beside these views.

A manifest may declare `actions` for Search, each with an `id`, a `title` by language of at most 60
characters and optionally a `description` and an `icon`. Search lists them in a group of their own,
named for the plugin. Running one wakes the script and calls its `action.run` listener, which needs
no permission and answers like `view.action`: nothing means it went well, `notice` is shown, `error`
refuses it, and `open` names a pane of the plugin, which opens in the side panel of the session in
view. A plugin that declares actions needs a script.

```json
"views": [{ "id": "issues", "kind": "list", "title": "Issues", "icon": "list", "pane": true }],
"actions": [{ "id": "show-issues", "title": "Show my issues", "icon": "list" }]
```

## Mentions and links

A manifest may declare sources for the composer's `@` menu under `extensions["sh.kettu"].mentions`,
each with an `id`, a `title` by language and optionally an `icon`, and needs `prompt.attach` and a
script. Typing an `@` wakes the script, which answers `mention.search` with up to 20 items; the
menu shows them in a group of the plugin's own beside the project's files, and never waits for
them. A chosen item is written as `@word` and drawn as a chip. When the message is sent the script
answers `mention.content` with the text the agent reads, which the thread shows under the message
as the plugin's attachment; one that does not answer in time is said to the agent as left out, and
a message holds up to 10 items and 48,000 characters of them.

Under `links` a manifest declares kinds of link, each with an `id`, `patterns` and optionally an
`icon`. A pattern is `https://host/path` where a segment is a literal, `*` for any one segment,
`{name}` for one the script is told, and a last `**` for the rest; a host is a name or `*.name`. It
may name only hosts the plugin holds a `network:` permission for, so a plugin hears of addresses
only on hosts it may connect to. A link of a reply that a pattern names is drawn as a reference
once the script has answered `link.card` with a title and optional structured slots (`template`,
`label`, `end`, `subtitle`, `badges`, `fields`, `body`, `media`, `footer`); until then and when it
does not, the link stays as it was. `template` picks a layout (`summary`, `grid`, `media-row`,
`media-banner`, or `reference` for the compact issue/PR reference card style), defaulting to
`summary`. Images in `media.src` and `footer.image` may be base64 PNG/JPEG/WebP `data:` URLs (up to
512 KB) or `https://` URLs on hosts the plugin's network permissions cover, which Kettu fetches,
verifies by magic bytes and transcodes on the host; any image that fails checks is silently omitted
without failing the card. Neither answer needs a permission beyond those above. A script that throws
is shown its own message as plain text cut at 300 characters, under `@` for a source and on hover for
a link that stays plain.

## Notification channels

A plugin with a script may declare channels under `extensions["sh.kettu"].channels`: an `id`, a
`title` and an optional `description`. On the plugin's page in Settings the user picks which kinds
of Kettu's notices go to each channel, none by default. A notice reaches the script as the
`channel.notice` event, with its channel, kind and title. What a notice says, and the session it
names, come only with `sessions.content`; without it the title is a plain one for the kind.
From Kettu 0.1.99 a Routine's run that ended also has `fullText`: its whole answer, or the whole
error of one that failed, up to 64 KB, where `text` is its first line. A channel that sends less
cuts it and says so.
Delivery waits in the plugin's queue and is held to the time limit of a call, so a slow channel
never delays Kettu's own notice.

```json
"channels": [{ "id": "chat", "title": { "en": "Team chat", "zh-CN": "团队聊天" } }]
```

A plugin with `requests.answer` is also told what a permission request that waits asks for: its
`request` has the `id`, and the `tool`, `kind`, `command` and `paths` that `session.permissionRequested`
gives, and the notice's title is the session's. This permission therefore receives the commands an
agent asks to run, which Kettu says when the plugin is installed. The plugin may answer once with
`kettu.call('requests.answer', { request, decision, from })`. The decision is `allow_once` or `deny`,
never always allow, and the call fails for a request that no longer waits or that no notice told
the plugin of in this way. Questions and plans are never answered this way. The thread shows the
answer as given from `from` and relayed by the plugin.

## Memory backends

A plugin with a script may declare a pluggable memory storage backend under
`extensions["sh.kettu"].memoryBackend`: an `id` (`/^[a-z][a-z0-9-]{0,39}$/`), localized `title`
(and optional `description`), a non-empty unique subset of `layers` (`global`, `project`, `bot`),
and its `capabilities` (`semanticSearch`, `write`, `update`, `delete`, `sessionContext`).

```json
"memoryBackend": {
  "id": "example-memory",
  "title": { "en": "Example Memory", "zh-CN": "示例记忆" },
  "layers": ["global", "project", "bot"],
  "capabilities": {
    "semanticSearch": true,
    "write": true,
    "update": true,
    "delete": true,
    "sessionContext": true
  }
}
```

Kettu wakes the script on demand using the `memoryBackend:<id>` activation trigger and invokes
seven hooks:

- `memory.getStatus` (5,000 ms deadline): returns `{ healthy, summary?, counts?, quota? }`.
- `memory.getSessionContext` (1,500 ms hard fail-open deadline): returns `{ kind: 'entries', entries, total? }`
  or `{ kind: 'text', text, total? }` bounded for the session-start prompt. Timeouts or errors fail
  open so session startup is never blocked.
- `memory.list`: lists or semantically searches memories for `scope` (`offset`, `limit <= 100`, optional `query`).
- `memory.get`: reads a single entry by `id`, returning `MemoryBackendEntry | null`.
- `memory.create` / `memory.update` / `memory.delete`: mutates entries and returns `{ ok: true, ... }`
  or `{ ok: false, code, message }`.

Project scopes carry a portable cross-machine `projectKey` and `projectName` (never local
filesystem paths). Entry IDs must match `/^[A-Za-z0-9._:/-]{1,128}$/`, `title` is 1..80 chars,
`description` is 0..200 chars, `body` is 0..8,000 chars, and optional `externalUrl` must be an
`https://` URL up to 2,048 chars. Secret detection, confirmation policies, and `<kettu-memory>`
output bounding remain enforced by the host.

## Versions

A plugin names the API version it was written for in `api`. Kettu adds calls inside one version and
never changes or removes one; a change that would is a new version, and an older one keeps working
for as long as Kettu lists it.

## Sample

`sample/` is a complete plugin: a manifest and a script that counts the sessions that work and
posts the count to a webhook. `pnpm typecheck` checks its script against `index.d.ts`.

`sample-native/` brings a program of its own: a menu bar item for macOS, built with `build.sh`, that
shows the sessions that work and answers a permission request. The page on it is
[`docs/plugin-api/native.md`](../../docs/plugin-api/native.md).

## License

This package (`index.d.ts`, `checks.mjs`, `testing.mjs` and the `testing-*.mjs` files beside it,
`testing.d.ts`, this README, and the sample) is under the [MIT license](./LICENSE), so any plugin may
install or copy it freely. The rest of Kettu is under AGPL-3.0.
