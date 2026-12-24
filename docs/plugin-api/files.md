# Files

Read, write, find and watch files in the user's projects and in what they chose in the plugin's settings, and with one more permission anywhere on their computer. The calls work on the computer Kettu runs on, so with a paired computer each one has its own plugin and its own files.

## Permissions

| Permission       | Risk | The user reads                                                                                                                                     |
| ---------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `files.read`     | high | Read, search and watch every file in your projects.                                                                                                |
| `files.write`    | high | Create, change, move and delete files in your projects. Deleted files go to the trash.                                                             |
| `files.anywhere` | high | Lets it reach files outside your projects too, wherever your account can. Kettu's own data and the places that keep keys and sign-ins stay closed. |

The user agrees once, when they install the plugin. `files.read` and `files.write` also reach what the user chooses in a `folder` or `file` setting of the plugin. Nothing asks again for each call, and the plugin's page shows which files it read and changed, never what is in them. `files.anywhere` only widens where the other two reach: it reads nothing and writes nothing by itself. `files.write` does not include `files.read`. Together with `git.write` it can have programs run: it can change a hook that is kept in the project, which Git then runs.

## Where a path starts

Every call takes one of these:

| Given                                      | What it means                                                                                                                                                                                             |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ project, path }`                        | A path in a project. `project` is the `projectKey` a session has, or the folder of the project or of one the user added to it.                                                                            |
| `{ session, path }`                        | A path in the folder a session works in: its project, its own worktree, or the folder of its own a session without a project has.                                                                         |
| `{ setting, path }`                        | What the user chose in one of the plugin's own [`folder` or `file` settings](./settings.md#a-folder-or-file-the-user-chose): `setting` is its key, `path` one in the folder. For a file leave `path` out. |
| `{ path }`, absolute or starting with `~/` | A file anywhere. Needs `files.anywhere`.                                                                                                                                                                  |

Keep `project` by its key: it is the same on each of the user's computers, while a folder is not. In the first three `path` is relative, its names are joined with `/` on every system, and `..` is refused. Where a call takes a folder, leaving `path` out means the project, the session's folder or the chosen folder itself.

A setting is looked at in each call, so the plugin only reaches what is in it now. The call fails, and says why, while nothing is chosen, for a `default` the user did not choose, for the home folder or a whole disk, and when what was chosen is gone or leads elsewhere.

An answer names a file the way you named it, so each `path` you get can be passed on with the same `project`, `session` or `setting`.

## What is never reachable

These stay closed whatever the plugin holds, also through a link, by another spelling, or in a project or a chosen folder that contains them:

- Kettu's own data, with the other plugins in it, and `~/.kettu`. A session's own folder and worktree are the exception, by `session` or `project`.
- The system's key stores, `~/.ssh`, `~/.gnupg`, and the files in which cloud tools and package managers keep a sign-in, such as `~/.netrc` or `~/.aws`.
- The sign-ins and settings of the user's agents, since settings hold API keys too: `~/.claude/settings.json`, `~/.codex/config.toml`, a `.env` in an agent's folder and the like. Transcripts, skills, commands, memory and instructions are open.
- The profiles of browsers.
- A repository's own folder: `.git`, and a bare repository, which can be read but not changed. Use [the Git calls](./git.md).

Others can be read but not changed, because a program would run that nobody started: the folders of programs that start with the computer (`~/Library/LaunchAgents`, `~/.config/autostart`, `~/.config/systemd`, the Startup folders of Windows), the startup files of shells in the home folder (`.zshrc`, `.bashrc`, `.profile`, the profiles of PowerShell and the like), the user's own Git settings, and the hooks, extensions, plugins, tools and command rules in the folder of an agent, such as `~/.claude/hooks`. A plugin that needs to change one of these uses [`process.run`](./processes.md). A project in which the user keeps such files to link to them stays open. The list is what the system, a shell, Git or an agent reads by itself; it cannot be complete, so a plugin with `files.write` and `files.anywhere` can still change a script that something of the user's runs.

The same goes for what an agent reads by itself in a project or a session's folder to decide what it may do, or to run something, without asking the user: its settings and servers, and its hooks, extensions, plugins, tools and command rules. These are `.claude/settings.json`, `.claude/settings.local.json`, `.claude/hooks`, `.codex/config.toml`, `.codex/rules`, `.mcp.json`, `opencode.json`, `.cursor/mcp.json` and their like for the other agents, in the project's folder and in every folder below it but `node_modules`. A plugin that could write them could allow what the user keeps from [the sessions it starts](./session-control.md). What an agent is told stays open: instructions such as `AGENTS.md`, memory, and skills, commands and roles.

A skill, a command or a role may say anything, but no call writes, copies or moves one to where an agent finds it when its header sets a field with which the agent acts without asking (`allowed-tools`, `hooks`, `permissionMode`, `mcpServers`, `permission` and `tools` where they allow something, and their like), or when an agent runs a line of it without asking, such as `` !`command` `` in a skill. The header must be plain `key: value` lines, since any other is refused as well; the error names the field, and the user can add it themselves.

A folder that holds one of all these cannot be moved or deleted as a whole, and neither can a link that leads to one. It cannot be copied when it holds something closed, or when the copy would have one of these in its new place, as that of a folder with a `.claude/settings.json` in it would. No link can be put among an agent's skills, commands and roles: copy what it leads to. A link inside a project or a chosen folder that leads out of it is listed with the kind `outside` and followed by no call. A plugin keeps its own data with `storage.*`, not here.

## Calls

### `files.stat(options)`

Needs `files.read`. What is at a path, or `null` when nothing is.

| Field        | Type                                         | Meaning                                                            |
| ------------ | -------------------------------------------- | ------------------------------------------------------------------ |
| `path`       | `string`                                     | To pass on.                                                        |
| `kind`       | `'file' \| 'folder' \| 'other' \| 'outside'` | Of a link: what it leads to. `outside` when that is not reachable. |
| `size`       | `number \| null`                             | In bytes, for a file.                                              |
| `modifiedAt` | `number`                                     | Milliseconds since the epoch.                                      |
| `link`       | `boolean`                                    | Whether the entry is a link.                                       |

```js
async function hasReadme(project) {
  const found = await kettu.call('files.stat', { project, path: 'README.md' })
  return found?.kind === 'file'
}
```

### `files.list(options)`

Needs `files.read`. Gives `{ entries, nextCursor, more }`.

| Option      | Type      | Meaning                                                                                                                                 |
| ----------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `recursive` | `boolean` | Every file below the folder, without what Git ignores, as `{ path, kind }`. Left out: what is directly in it, as `files.stat` gives it. |
| `limit`     | `number`  | 1,000 when left out, at most 5,000.                                                                                                     |
| `cursor`    | `string`  | The last answer's `nextCursor`. Left out or null: the first page.                                                                       |

`more` is true when a project has more files than Kettu lists, which is 50,000.

```js
async function everyFile(project) {
  const files = []
  let cursor = null
  do {
    const page = await kettu.call('files.list', {
      project,
      recursive: true,
      limit: 5000,
      ...(cursor ? { cursor } : {}),
    })
    files.push(...page.entries.filter((entry) => entry.kind === 'file').map((entry) => entry.path))
    cursor = page.nextCursor
  } while (cursor)
  return files
}
```

### `files.read(options)`

Needs `files.read`. A file, or a part of it.

| Option   | Type                 | Meaning                                                             |
| -------- | -------------------- | ------------------------------------------------------------------- |
| `as`     | `'text' \| 'base64'` | `'text'` when left out: UTF-8, and an error for a file that is not. |
| `offset` | `number`             | Where the part starts, in bytes. 0 when left out.                   |
| `length` | `number`             | The most bytes to give: 262,144 when left out, at most 524,288.     |

| Field             | Type             | Meaning                                                    |
| ----------------- | ---------------- | ---------------------------------------------------------- |
| `text` / `base64` | `string`         | The content, by `as`.                                      |
| `size`            | `number`         | The whole file, in bytes.                                  |
| `offset`          | `number`         | Where this part starts.                                    |
| `nextOffset`      | `number \| null` | Where the next one starts, or null at the end of the file. |
| `version`         | `string`         | Changes when the file does. `files.write` takes it.        |

A part of text never ends inside a character, so the parts join to the whole file. A `length` too short for the next character is an error; 4 or more never is, since no character takes more bytes. Check that `version` stays the same while you read them.

```js
async function readAll(project, path) {
  let whole = ''
  let offset = 0
  let version = null
  while (offset !== null) {
    const part = await kettu.call('files.read', { project, path, offset })
    if (version !== null && part.version !== version) return readAll(project, path)
    version = part.version
    whole += part.text
    offset = part.nextOffset
  }
  return whole
}
```

### `files.write(options)`

Needs `files.write`. Gives `{ path, size, version }`. The folders above the file are made when they are missing.

| Option            | Type                                | Meaning                                                                                                                     |
| ----------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `text` / `base64` | `string`                            | The content, one of the two.                                                                                                |
| `mode`            | `'replace' \| 'create' \| 'append'` | `'replace'` when left out: the whole file at once. `'create'` fails when something is there. `'append'` adds to the end.    |
| `version`         | `string`                            | The version you read. The call fails when the file is not that any more, so a change by the user or an agent is never lost. |

Pass `version` whenever you write back what you read:

```js
async function bump(project) {
  const file = { project, path: 'package.json' }
  const { text, version } = await kettu.call('files.read', file)
  const next = text.replace(/"version": "[^"]*"/, '"version": "2.0.0"')
  await kettu.call('files.write', { ...file, text: next, version })
}
```

Content over about 1 MB goes in parts. Each answer's `version` goes into the next call, so that nobody writes in between:

```js
async function writeLarge(project, path, parts) {
  let { version } = await kettu.call('files.write', { project, path, text: '' })
  for (const text of parts) {
    const done = await kettu.call('files.write', { project, path, text, mode: 'append', version })
    version = done.version
  }
}
```

### `files.mkdir`, `files.move`, `files.copy`, `files.delete`

| Call                                 | Needs                       | Gives               | Notes                                                                 |
| ------------------------------------ | --------------------------- | ------------------- | --------------------------------------------------------------------- |
| `files.mkdir({ …, path })`           | `files.write`               | `{ path, created }` | Makes the folders above it too. `created` is false when it was there. |
| `files.move({ from, to, replace? })` | `files.write`               | `{ path }`          | `to` is the new path itself, not a folder to put it in.               |
| `files.copy({ from, to, replace? })` | `files.write`, `files.read` | `{ path }`          | Leaves the `.git` folders in a folder behind.                         |
| `files.delete({ …, path })`          | `files.write`               | `{ deleted }`       | To the system's trash. `deleted` is false when nothing was there.     |

`from` and `to` are each a `{ project, path }`, `{ session, path }`, `{ setting, path }` or `{ path }`, so a file can go from one project to another. Something at `to` makes the call fail; `replace: true` lets a file take the place of a file, never of a folder. A link is moved, copied and deleted as the link it is.

```js
async function archive(project, path) {
  await kettu.call('files.move', {
    from: { project, path },
    to: { project, path: `archive/${path}` },
  })
}
```

### `files.search(options)`

Needs `files.read`. Gives `{ matches, nextCursor, more }`.

| Option   | Type                   | Meaning                                                                                                  |
| -------- | ---------------------- | -------------------------------------------------------------------------------------------------------- |
| `query`  | `string`               | Plain text on one line, not a pattern. Case is ignored.                                                  |
| `in`     | `'content' \| 'names'` | `'content'` when left out: lines, as `{ path, line, text }`. `'names'`: files by their path, `{ path }`. |
| `limit`  | `number`               | 200 when left out, at most 1,000.                                                                        |
| `cursor` | `string`               | The last answer's `nextCursor`. Left out or null: the first page.                                        |

What Git ignores is left out. `more` is true when not everything was looked through: matches past 10,000, or files over 1 MB outside a repository.

```js
async function todos(project) {
  const { matches } = await kettu.call('files.search', { project, query: 'TODO' })
  return matches.map(({ path, line, text }) => `${path}:${line} ${text.trim()}`)
}
```

### `files.watch(options)` and `files.unwatch({ watch })`

Need `files.read`. A watch covers a file, or everything below a folder, and gives `{ watch }`, its id. It lasts until `files.unwatch` or until the plugin stops: start it again when the script loads. One in a setting also ends when the user chooses something else there: start it again on [`settings.changed`](./settings.md#reading-them).

## Event: `files.changed`

Sent to the plugin that watches, while its script is loaded. It is not named under `events` in the manifest.

| Field                             | Type       | Meaning                                                                     |
| --------------------------------- | ---------- | --------------------------------------------------------------------------- |
| `watch`                           | `string`   | The id `files.watch` gave.                                                  |
| `project` / `session` / `setting` | `string`   | As the watch named it; none for an absolute path.                           |
| `paths`                           | `string[]` | What changed, was made or went away, at most 200. Each can be passed on.    |
| `more`                            | `boolean`  | Others changed too, or the system did not say which: list the folder again. |

Changes close together come as one event. What the plugin writes itself is among them.

```js
const app = { project: 'github.com/acme/shop' }
kettu.on('files.changed', async ({ paths, more }) => {
  if (!more && !paths.includes('CHANGELOG.md')) return
  const file = await kettu.call('files.stat', { ...app, path: 'CHANGELOG.md' })
  await kettu.call('status.set', file ? 'Changelog changed' : 'No changelog')
})
kettu.call('files.watch', app).catch((error) => console.error(error.message))
```

## Limits

- One answer or argument holds at most 1 MB as JSON. The calls keep their pages and parts under it.
- `files.list`, `files.search`, `files.move`, `files.copy` and `files.delete` are waited for up to 5 minutes, the others 30 seconds. A call that takes longer rejects, but what it began may still be done.
- On Windows a name the system reads as something else is refused: `con`, `a:b`, or one that ends in a dot or space. So are network and device paths, such as `\\server\share`.

## Mistakes to avoid

- Writing back without `version`. The user and their agents edit the same files while your script thinks.
- Asking for `files.anywhere` to reach a project the user could add, or a folder they could choose in a `folder` setting. The wider permission is the one people refuse.
- Reading every file to find a word. `files.search` does it in one call.
- Writing in a `files.changed` listener without checking what changed: your own write is sent back to you.
- Building a path with `\` or from a folder's absolute path. Use `project` and names joined with `/`.
