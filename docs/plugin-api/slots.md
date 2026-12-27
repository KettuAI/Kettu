# Slots: a plugin's places in Kettu's interface

A slot is a place in Kettu's interface that holds a list of like things: the pages of the sidebar, the buttons on a message, the cards of the Usage page. A plugin adds an entry to a slot in its manifest, and Kettu draws it beside its own, in the same look, in the desktop app and in the web client.

An entry holds one of six things:

- **a view** of the plugin, which Kettu draws from the data its script gives ([views](./views.md)), or a [page of its own](./custom-views.md);
- **an action**, which the plugin's script answers when the user clicks it ([`slot.run`](#slotrun-answering-a-click));
- **an item**: a line its script sets, with a figure or how far something is ([items](#items-uisetitem-and-slotitem));
- **a source** of results in Search ([`slot.search`](#slotsearch-results-in-search));
- **a format** to export in ([`slot.export`](#slotexport-a-format-to-export-in));
- **a kind of notification** its script sends ([`notice.kind`](#noticekind-kinds-of-notifications)).

Slots need no permission, with two exceptions: `notice.kind` needs `system.notify`, and a session's menu `sessions.summary`. Before installing, the user sees how many entries a plugin adds to each slot and what it is told there. Everything a plugin adds is listed on its page under **Where it shows up**, with a switch for each entry.

## The slots

| Slot               | Where                                                                                               | Holds  | Told                                                                 |
| ------------------ | --------------------------------------------------------------------------------------------------- | ------ | -------------------------------------------------------------------- |
| `sidebar.page`     | A page in the sidebar, among Kettu's own                                                            | View   | —                                                                    |
| `overview.card`    | Overview was replaced by Inbox, so this card is no longer shown; use `usage.card` or `sidebar.page` | View   | —                                                                    |
| `usage.card`       | A card of the Usage page                                                                            | View   | —                                                                    |
| `statusbar.item`   | The row under the composer                                                                          | Item   | The session                                                          |
| `board.status`     | A session's board, under Status                                                                     | Items  | The session                                                          |
| `tray.widget`      | A tile of the menu bar's panel, on macOS                                                            | Item   | —                                                                    |
| `island.item`      | A line of the island, on macOS                                                                      | Item   | —                                                                    |
| `topbar.action`    | The window's top bar                                                                                | Action | —                                                                    |
| `message.action`   | A message's toolbar, and the bar over selected text                                                 | Action | `text`: the selection, or the message's own text from its toolbar    |
| `composer.action`  | The composer                                                                                        | Action | `text`: the draft; in New session, also `project` when one is chosen |
| `artifact.action`  | The toolbar of the artifact viewer                                                                  | Action | `artifact`: `{ id, title, type }`                                    |
| `browser.action`   | The bar of Kettu's browser, while it shows a web page                                               | Action | `page`: `{ url, title }`                                             |
| `menu.item`        | The menu of a session, a project or a message, or the composer's + menu                             | Action | What the menu is of                                                  |
| `thread.tool-card` | A call of one of the plugin's own tools                                                             | View   | `tool`: the call and its result                                      |
| `file.preview`     | The Files panel, for the files it names                                                             | View   | `file`: the file's contents                                          |
| `code.fence`       | A code block of a reply, in the languages it names                                                  | View   | `code`: the block                                                    |
| `export.format`    | The export menus of conversations and artifacts                                                     | Format | What the user exports                                                |
| `search.source`    | A group of its own in Search                                                                        | Source | What the user typed                                                  |
| `notice.kind`      | Settings › Notifications, beside Kettu's own                                                        | Kind   | —                                                                    |

Desktop-only slots show nothing in the web client and on other systems. "The session" is told only with the permission `sessions.summary`; `project` in New session's composer only with `workspace.read` or `sessions.summary`.

### Shown, or only offered

A feature takes one place. The user can put it in more, but a plugin does not take them on its own:

- `topbar.action`, `tray.widget` and `island.item` are always only offered: they show once the user turns them on, on the plugin's page, in **Settings › Layout** for the top bar, or in the panel's own **Edit**.
- Of several entries that lead to the same `view`, the page of the sidebar shows, else the first one; the others are offered.
- An entry with `of`, the `id` of another entry, says it is another way to the same thing, and is offered.

The user's choice is kept when the plugin is updated, turned off or installed again. They can hide any entry from its own menu, and move a page of the sidebar or a button of the top bar as any other.

When there are many: two buttons stand side by side on a message, in the composer and in the viewer, one in the browser, and two lines under the composer. When plugins add more, all of them go into one menu there. The first four rows of plugins stand on a board, and the rest under **More**.

## Declaring entries

Entries go into one list, `extensions["sh.kettu"].slots`, whatever their slot. The package needs a `script`.

| Field         | Type                               | Required              | Meaning                                                                                                                     |
| ------------- | ---------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `slot`        | `string`                           | Yes                   | One of the slots above                                                                                                      |
| `id`          | `string`                           | Yes                   | Unique among all of the plugin's entries: a lowercase letter, then lowercase letters, digits and `-`, at most 40 characters |
| `title`       | `string` or `Record<lang, string>` | Yes                   | At most 60 characters. A button shows it in its tooltip and a page in the sidebar: two or three words                       |
| `description` | `string` or `Record<lang, string>` | No                    | At most 200 characters                                                                                                      |
| `icon`        | `string`                           | No                    | One of Kettu's icons, or an SVG file of the package; see [Icons](#icons)                                                    |
| `view`        | `string`                           | Where it holds a view | The `id` of a view under `views` that is not marked `page`. For an item and `topbar.action`: the view a click opens         |
| `when`        | `object`                           | For some slots        | When the entry shows; see [Conditions](#conditions)                                                                         |
| `of`          | `string`                           | No                    | The `id` of the entry this is another way to; not for `sidebar.page` and `notice.kind`                                      |

An entry for a slot this Kettu does not have, or only for a menu it does not have, is left out, and the plugin's page says so. From Kettu 0.1.99 an entry whose `of` names one that was left out is left out with it. An `of` that names no entry of the manifest refuses the package.

A page's view needs neither `pane` nor `page`. With `pane: true` it can also be opened in the side panel of a session.

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "clippings",
  "version": "1.0.0",
  "description": "Keeps passages, artifacts and web pages you clip.",
  "extensions": {
    "sh.kettu": {
      "format": 1,
      "api": 1,
      "title": { "en": "Clippings", "zh-CN": "摘录" },
      "script": "./sh.kettu/main.js",
      "views": [{ "id": "all", "kind": "list", "title": { "en": "Clippings", "zh-CN": "摘录" } }],
      "slots": [
        {
          "slot": "sidebar.page",
          "id": "clippings",
          "title": { "en": "Clippings", "zh-CN": "摘录" },
          "icon": "./sh.kettu/clip.svg",
          "view": "all"
        },
        {
          "slot": "message.action",
          "id": "clip-text",
          "title": { "en": "Clip", "zh-CN": "摘录" },
          "icon": "./sh.kettu/clip.svg",
          "when": { "from": ["agent"] }
        },
        {
          "slot": "artifact.action",
          "id": "clip-artifact",
          "title": { "en": "Clip this artifact", "zh-CN": "摘录这个产物" },
          "icon": "./sh.kettu/clip.svg"
        },
        {
          "slot": "browser.action",
          "id": "clip-page",
          "title": { "en": "Clip this page", "zh-CN": "摘录这个网页" },
          "icon": "./sh.kettu/clip.svg"
        }
      ]
    }
  }
}
```

### Icons

Kettu's icons, by name: `alert`, `bell`, `branch`, `bug`, `calendar`, `chart`, `check`, `clock`, `code`, `comment`, `database`, `file`, `flag`, `folder`, `globe`, `info`, `link`, `list`, `lock`, `mail`, `play`, `plus`, `pull-request`, `reload`, `rocket`, `search`, `settings`, `sparkles`, `star`, `tag`, `tool`, `trash`, `user`.

A plugin's own icon is an SVG file in its package, named by a path that starts with `./`:

```xml
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
  <path d="M7 4h10v16l-5-4-5 4z" />
</svg>
```

- It is read as a drawing of one colour and drawn in the colour of the text around it, so it follows light and dark. Every paint in the file is replaced; a file with more than one colour is refused.
- It may hold `path`, `circle`, `ellipse`, `rect`, `line`, `polyline` and `polygon`, in `g` groups, with plain attributes. A script, a style, a link, an image, text, a gradient, a filter, `use` or anything that names an address is refused.
- It needs a `viewBox`, or a width and a height. Draw on 24 × 24 with lines 1.9 wide to match Kettu's own; other sizes are scaled to fit.
- At most 32 KB.

A page without an icon takes its view's; an entry with neither, or whose file is refused, shows a plugin's general icon, and the plugin's page says why.

### Conditions

An entry without `when` always shows. With it, it shows only where every condition holds; a condition holds for any of its values. The conditions in bold are required, since the entry would otherwise take everything.

| Slot               | Condition                     | Values                                                                                                                                                                |
| ------------------ | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message.action`   | `from`                        | `user` for a message you wrote, `agent` for a reply                                                                                                                   |
|                    | `on`                          | `message` for the message's toolbar, `selection` for the bar over text selected in a reply                                                                            |
| `artifact.action`  | `types`                       | `document`, `slides`, `sheet`, `canvas`, `page` for any HTML page                                                                                                     |
| `browser.action`   | `hosts`                       | A host such as `github.com`, or `*.example.com` for the hosts under one                                                                                               |
| `menu.item`        | **`in`**                      | `session`, `project`, `message`, `composer`. `session` needs the permission `sessions.summary`                                                                        |
| `thread.tool-card` | **`tools`**                   | Names of the plugin's own `tools`                                                                                                                                     |
| `file.preview`     | **`extensions`**, **`types`** | One of the two, or both. An extension such as `csv` or `tar.gz`; a type such as `text/csv`, or `image/*` for every type of a kind. With both, a file has to meet both |
| `code.fence`       | **`languages`**               | The language after the three backticks, such as `mermaid`                                                                                                             |
| `export.format`    | `of`                          | `conversation`, `artifact`                                                                                                                                            |
|                    | `types`                       | `document`, `sheet`, `page`: the artifacts it takes. A conversation has no type, so with `types` the format is for artifacts alone                                    |

### Newer and older versions of Kettu

An entry for a slot this Kettu does not have is left out, and so is a condition, a field or an icon name it does not know; the plugin installs and its page says what was left out. What is wrong for a slot Kettu does have, such as a page without a view, refuses the package with the field's name. Set `kettu` to the versions you tested with when the plugin is of no use without a slot.

## `slot.run`: answering a click

```js
kettu.on(
  'slot.run',
  async ({ slot, id, locale, text, cut, artifact, page, project, session }) => {},
)
```

Sent when the user clicks one of the plugin's actions, or an item or a result that leads nowhere by itself, and at no other time. The script is started for it if it is not running; no entry under `events` is needed.

| Field      | Type                                          | Present                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slot`     | `string`                                      | Always                                                                                                                                                                                                                                                                                                                                                                                   |
| `id`       | `string`                                      | Always: the entry's `id`                                                                                                                                                                                                                                                                                                                                                                 |
| `locale`   | `'en' \| 'zh-CN'`                             | Always: [the language of the app that asks](./views.md#the-language-of-the-app-that-asks)                                                                                                                                                                                                                                                                                                |
| `in`       | `string`                                      | For `menu.item`: the menu it was picked from, as in [Conditions](#conditions)                                                                                                                                                                                                                                                                                                            |
| `text`     | `string`                                      | For `message.action` and a message's menu: a selection as it reads on screen, or a whole reply as Markdown. For `composer.action` and the composer's menu: the draft, which may be empty                                                                                                                                                                                                 |
| `cut`      | `true`                                        | When `text` was longer than 150,000 characters and its end is missing                                                                                                                                                                                                                                                                                                                    |
| `artifact` | `{ id: string, title: string, type: string }` | For `artifact.action`; `type` as in [Conditions](#conditions)                                                                                                                                                                                                                                                                                                                            |
| `page`     | `{ url: string, title: string }`              | For `browser.action`; `url` is `http` or `https`, with any name and password in it removed                                                                                                                                                                                                                                                                                               |
| `project`  | `{ projectKey, projectName, projectPath? }`   | For a project's menu; and from Kettu 0.1.109 for `composer.action` and the composer's menu in New session when a project is chosen and the plugin has `workspace.read` or `sessions.summary`. Missing when no project is chosen, in an open session (use `session` there), or without those permissions — check before using it. `projectPath` only with the permission `projects.paths` |
| `item`     | `string`                                      | For an item or a result: the `id` the script gave it. Missing for an item without one                                                                                                                                                                                                                                                                                                    |
| `session`  | `SessionInfo`                                 | Only with the permission `sessions.summary`, and when it was clicked in a session or is about one: what [`sessions.get`](./sessions.md) answers for it                                                                                                                                                                                                                                   |

Nothing else is told: not the messages around the text, not the artifact's contents, not the page's.

The first listener that returns something answers. Returning nothing means it went well.

| Answer    | Type                                               | What the user sees                                                                       |
| --------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `notice`  | `string`                                           | A short confirmation                                                                     |
| `open`    | `{ view: string, params?: Record<string,string> }` | One of the plugin's views, any that is not marked `page`                                 |
| `error`   | `string`                                           | A warning that names the action, with your words and a way to the plugin                 |
| `insert`  | `string`                                           | Only for the draft, from `composer.action` or the composer's menu: the text at the caret |
| `replace` | `string`                                           | As `insert`, in place of the whole draft                                                 |

A view opens on its page when it is one of the sidebar's, else in a tab beside the session in view, else on a page of its own. A draft is never sent by a plugin: the user reads it and sends it. One undo takes your text back and leaves what the user typed.

A `replace` never takes the place of something you have not seen: from Kettu 0.1.102, when the user changed the draft after the click, it stays as it is and the user is asked whether to replace it. An `insert` goes to the caret either way.

The button shows that the action is running until the script answers, for at most 115 seconds. A script that throws, crashes or takes too long shows a warning at that button alone, with a way to the plugin's page. The rest of the bar and other plugins' entries are not touched.

### Example

`sh.kettu/main.js` of the manifest above:

```js
const read = async () => (await kettu.call('storage.get', 'clips')) ?? []

/** Keeps one clipping, newest first, and shows how many there are on the page. */
const keep = async (clip) => {
  const id = await kettu.call('random.bytes', 8)
  const clips = [{ id, ...clip }, ...(await read())].slice(0, 200)
  await kettu.call('storage.set', 'clips', clips)
  await kettu.call('ui.setBadge', 'clippings', clips.length)
}

kettu.on('slot.run', async ({ id, locale, text, cut, artifact, page }) => {
  const zh = locale === 'zh-CN'
  if (id === 'clip-text') {
    if (cut) return { error: zh ? '这段文字太长了' : 'This text is too long to clip' }
    await keep({ title: text.slice(0, 120), subtitle: text.slice(120, 400) })
  } else if (id === 'clip-artifact') {
    await keep({ title: artifact.title, subtitle: artifact.type })
  } else if (id === 'clip-page') {
    await keep({ title: page.title || page.url, subtitle: page.url })
  } else {
    return { error: `No action ${id}` }
  }
  return { notice: zh ? '已摘录' : 'Clipped' }
})

kettu.on('view.data', async () => ({
  rows: (await read()).map(({ id, title, subtitle }) => ({
    id,
    title: title.slice(0, 200),
    subtitle: subtitle.slice(0, 300),
    actions: [{ id: 'remove', label: 'Remove', icon: 'trash', destructive: true }],
  })),
  empty: { title: 'Nothing clipped yet' },
}))

kettu.on('view.action', async ({ action, row }) => {
  if (action !== 'remove') return { error: `No action ${action}` }
  const clips = (await read()).filter((clip) => clip.id !== row)
  await kettu.call('storage.set', 'clips', clips)
  await kettu.call('ui.setBadge', 'clippings', clips.length)
})
```

## Items: `ui.setItem` and `slot.item`

An entry of `statusbar.item`, `board.status`, `tray.widget` or `island.item` shows what the script says, in Kettu's own look.

| Field      | Type                                               | Meaning                                                                                |
| ---------- | -------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `text`     | `string`                                           | Required, at most 80 characters                                                        |
| `id`       | `string`                                           | At most 100 characters; a click brings it back as `item`                               |
| `detail`   | `string`                                           | At most 200 characters: a second line where there is room for one, else in the tooltip |
| `value`    | `string`                                           | A figure or a word at its end, at most 24 characters, such as `3` or `failed`          |
| `tone`     | `string`                                           | `neutral`, `info`, `success`, `warning` or `danger`                                    |
| `icon`     | `string`                                           | One of Kettu's [icons](#icons) by name; the entry's own when left out                  |
| `progress` | `number`                                           | How far it is, from 0 to 100, drawn as a bar                                           |
| `open`     | `{ view: string, params?: Record<string,string> }` | The view a click opens                                                                 |
| `url`      | `string`                                           | The web page a click opens                                                             |

A click goes to the item's `open` or `url`, else to the entry's `view`, else to `slot.run`. An item whose script listens to no click opens the plugin's page.

There are two ways to say it:

- **`ui.setItem`** at any time, such as from an event ([the call](./interface.md#uisetitem)). It takes the place of earlier answers to `slot.item`, and stays until the next call or until the script stops.
- **`slot.item`**, which Kettu asks when the entry comes on screen and nothing was set. It is told `slot`, `id`, `locale` and, for `statusbar.item` and `board.status` with `sessions.summary`, the `session`. It is asked once for each language that an open app shows, and an answer is shown in that language alone; what `ui.setItem` sets is shown in all of them. Answer with an item, with a list of up to 50 for `board.status`, or with `null` for nothing. `refreshSeconds` beside an item's fields, from 15 to 86,400, has it asked again that often while it is on screen. When the user changes the language, it is asked again at once. From Kettu 0.1.102 an entry that fails after it answered once keeps what it showed and is asked again after the same time, then after twice as long with each further failure, up to 10 minutes; an answer brings the usual time back.

An answer may take 30 seconds. A script that throws or answers badly shows "Build watch didn't answer" in that place alone, with a way to the plugin.

```json
"slots": [
  { "slot": "statusbar.item", "id": "build", "title": "Latest build", "icon": "rocket", "view": "builds" },
  { "slot": "board.status", "id": "jobs", "title": "Build", "icon": "rocket" },
  { "slot": "tray.widget", "id": "tile", "title": "Latest build", "icon": "rocket" }
]
```

```js
const jobs = [
  { id: 'types', text: 'Type check', value: 'passed', tone: 'success' },
  { id: 'tests', text: 'Tests', detail: '412 of 604', progress: 68, tone: 'info' },
]

kettu.on('slot.item', ({ slot }) =>
  slot === 'board.status'
    ? jobs
    : { text: 'Build 1284', detail: 'Tests, 412 of 604', progress: 68, refreshSeconds: 30 },
)

kettu.on('slot.run', ({ slot, item }) => {
  if (slot === 'board.status') return { notice: `Asked for the log of ${item}` }
  return { open: { view: 'builds' } }
})
```

## Views in slots

A card, a tool's call, a file and a code block are each shown by a view of the plugin, of any kind. Its script is asked for it as for any other ([`view.data`](./views.md)), and told what it is shown for as `subject`; `view.action` is told the same, and so is `ui.message` when the view is a [page of the plugin's own](./custom-views.md).

| Slot               | `subject` holds beside `slot` and `id`                                                                                                                                                                      |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `usage.card`       | Nothing (`overview.card` is kept for compatibility and is no longer shown)                                                                                                                                  |
| `file.preview`     | `file`: `name`, `path` in the folder that is open, `at` for `files.*`, `size`, and `text` for a text file or `base64` for another of up to 600,000 bytes. `cut` when the text was too long to cross         |
| `code.fence`       | `code`: `language` and `text`                                                                                                                                                                               |
| `thread.tool-card` | `tool`: `name` as in the manifest, `input`, `status` (`running`, `completed`, `failed` or `cancelled`), and once it ended `output`, what the agent got. `input` is empty when it is over 100,000 characters |

Usage shows the cards of the window's computers, each drawn by the first computer that has the plugin.

- **Cards** are as wide as the page gives them, at most 300 pixels high, and scroll past that.
- **A file** Kettu can show itself opens Kettu's way, and the user picks the plugin's from the panel's bar. One Kettu cannot show, for its kind or because it is too large, opens in the plugin's view. For one over 1 MB, or 10 MB for HTML, `subject` holds neither `text` nor `base64`: read it in parts with [`files.read`](./files.md). `subject.file.at` names the file as `files.*` take it, `{ session, path }` in a session's own worktree and `{ project, path }` in a project, so `kettu.call('files.read', subject.file.at)` reads the very file the user opened, on the computer it is on. `path` alone does not say which folder it is in. The calls still need `files.read` or `files.write`. `at` is there since Kettu 0.1.103, and left out where the plugin has no name for the folder: one that is in no project, or one the user added to a project, unless the plugin has `projects.paths`. Where several plugins show files of a kind, the one the user chose last opens, and Kettu keeps that choice. The view is given the file on disk, read again when it changes, and never what an agent keeps outside the user's projects.
- **A code block** is drawn once it is complete, in replies only, up to 200,000 characters. Its source stays one click away.
- **A tool's card** is only ever for the plugin's own tools, so no plugin can change how another's call or one of Kettu's looks. It stands in the row of the call, which opens as the user set it for tool calls, and what the agent sent and got stays one click away. It is asked for again when the call ends.

```json
"tools": [{ "name": "lookup", "description": "The latest build of a branch.", "inputSchema": { "type": "object", "properties": { "branch": { "type": "string" } }, "required": ["branch"], "additionalProperties": false } }],
"views": [{ "id": "call", "kind": "detail", "title": "Build" }, { "id": "table", "kind": "page", "title": "Table" }],
"slots": [
  { "slot": "thread.tool-card", "id": "build", "title": "Build", "view": "call", "when": { "tools": ["lookup"] } },
  { "slot": "file.preview", "id": "csv", "title": "Table", "view": "table", "when": { "extensions": ["csv"] } },
  { "slot": "code.fence", "id": "csv-block", "title": "Table", "view": "table", "when": { "languages": ["csv"] } }
]
```

```js
exports.lookup = async ({ branch }) => ({ build: 1284, branch, result: 'passed' })

kettu.on('view.data', ({ view, subject }) => {
  if (view === 'call') {
    const { input, output } = subject.tool
    const build = output ? JSON.parse(output) : null
    return {
      title: build ? `Build ${build.build}` : 'Looking it up',
      fields: [
        { label: 'Branch', value: input.branch },
        { label: 'Result', value: build?.result ?? '…' },
      ],
    }
  }
  const text = subject.file?.text ?? subject.code?.text ?? ''
  const [head = [], ...lines] = text
    .trim()
    .split('\n')
    .map((line) => line.split(','))
  return {
    blocks: [
      {
        type: 'table',
        columns: head.slice(0, 16).map((label, i) => ({ key: `c${i}`, label })),
        rows: lines.slice(0, 1000).map((cells, n) => ({
          id: `r${n}`,
          cells: Object.fromEntries(cells.slice(0, 16).map((cell, i) => [`c${i}`, cell])),
        })),
      },
    ],
  }
})
```

## `slot.search`: results in Search

Sent when the user pauses while typing in Search. It is told the entry's `id`, the `query` of at most 500 characters and the `locale`. Answer with a list of results, the best first; the first 20 are shown, in a group with the plugin's name. Search never waits: the user's own sessions show at once, and the plugin's group appears when it has answered.

| Field           | Type     | Meaning                                                               |
| --------------- | -------- | --------------------------------------------------------------------- |
| `id`            | `string` | Required, unique in the answer                                        |
| `title`         | `string` | Required, at most 200 characters                                      |
| `subtitle`      | `string` | At most 300 characters                                                |
| `icon`          | `string` | One of Kettu's icons by name                                          |
| `open` or `url` |          | Where a click leads, as for an item; else `slot.run` is told its `id` |

```js
const notes = [{ id: 'release', title: 'Release checklist', text: 'Notes, installers' }]

kettu.on('slot.search', ({ query }) =>
  notes
    .filter((note) => `${note.title} ${note.text}`.toLowerCase().includes(query.toLowerCase()))
    .map(({ id, title, text }) => ({ id, title, subtitle: text })),
)

kettu.on('slot.run', ({ item }) => ({ open: { view: 'note', params: { id: item } } }))
```

What the user types there goes to the script, so a plugin that sends it to a server should say so in its description.

## `slot.export`: a format to export in

Sent when the user picks the format from the menu of a session or an artifact.

| Field           | Type                           | Meaning                                                                                                 |
| --------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `id`, `locale`  | `string`                       | The entry, and [the language of the app that asks](./views.md#the-language-of-the-app-that-asks)        |
| `of`            | `'conversation' \| 'artifact'` | What is exported                                                                                        |
| `title`         | `string`                       | Its title                                                                                               |
| `type`          | `string`                       | For an artifact: `document`, `sheet` or `page`                                                          |
| `text`          | `string`                       | Markdown for a conversation and a `document`, CSV for the sheet of a `sheet` in view, HTML for a `page` |
| `part`, `parts` | `number`                       | A text over 400,000 characters comes in parts: which this is, from 1, and how many there are            |

Answer with a string, or with `{ text }`, `{ base64 }` for a file that is not text, `name` for the file's name with its extension, or `{ error }` to give up. With several parts, what each answer holds is put together in their order; a format that needs the whole text keeps the parts, returns nothing until the last, and then the file. Each answer may take 115 seconds. The user then says where the file is saved: a script never learns where.

```js
kettu.on('slot.export', ({ title, text }) => ({
  name: `${title}.txt`,
  text: text.replace(/[#*`_>]/g, ''),
}))
```

## `notice.kind`: kinds of notifications

A plugin that notifies of several things declares each as a kind, and names it when it calls [`system.notify`](./system.md#systemnotifynotice). The user then keeps the ones they want instead of turning off all of them. The package needs the permission `system.notify`. An entry has a `title`, a `description` that says when it comes, and no `view`, `when` or `of`.

```json
"permissions": ["system.notify"],
"slots": [
  {
    "slot": "notice.kind",
    "id": "build-failed",
    "title": { "en": "Build failed", "zh-CN": "构建失败" },
    "description": { "en": "A build of your branch did not pass.", "zh-CN": "你的分支有一次构建没有通过。" }
  },
  { "slot": "notice.kind", "id": "build-passed", "title": { "en": "Build passed", "zh-CN": "构建通过" } }
]
```

```js
async function failed(branch) {
  const { shown } = await kettu.call('system.notify', {
    kind: 'build-failed',
    id: `build-${branch}`.slice(0, 64),
    title: `The build of ${branch} failed`.slice(0, 120),
  })
  // Not shown is the user's choice: nothing to try again.
  if (!shown) console.log(`Kept to itself that ${branch} failed`)
}
```

**Settings › Notifications** in the desktop app lists the kinds of every plugin that is on, under the plugin's name. For each the user has:

- a switch, the same one as on the plugin's page. A kind is on when the plugin is installed;
- when it shows: always, or only while no Kettu window is in front;
- its sound, once Kettu plays sounds: the one of a finished turn, another of Kettu's, or none.

The switch **Plugins** above them turns off everything plugins notify of, with a kind or without. The choices are the user's alone: a script cannot read or change them, and learns only from `shown` that a notification did not show. They are kept when the plugin is off, removed or updated, also when an update drops a kind and a later one brings it back under the same `id`.

These are the plugin's own notifications on the user's computer. To pass Kettu's notices on to another service, declare a [channel](../plugins.md) under `channels`; the user picks what it is sent on the plugin's page.

## Limits

- At most 100 entries for all slots together (from Kettu 0.1.99); a package with more cannot be installed. A feature should still take one slot: more are offered with `of`.
- `text` of a click is at most 150,000 characters. An answer is at most 1 MB of JSON; a `notice` and an `error` are short lines.
- An action runs once at a time from one place: a second click while it runs does nothing.
- What `ui.setItem` sets reaches the windows at most four times a second, the last one always.
- Kettu's phone apps do not show slots yet, and get no notifications of plugins.

## Mistakes to avoid

- **Waiting for the user before `slot.run` returns.** The button turns until the listener answers. Start long work, answer with a notice, and tell the user when it is done with [`ui.toast`](interface.md#uitoast) or an item.
- **Counting on `session` or `text`.** `session` is missing without `sessions.summary` and outside a session, and a click on another slot has no `text`. Look at `id` first.
- **An item that says nothing new.** A line that is always there and never changes is noise: answer `null` until there is something to say.
- **The same feature in five places.** Pick the one where the user needs it, and name it with `of` in the others.
- **A new `id` for an old kind of notification.** The user's choice is kept by `id`, so a renamed kind is on again for someone who had turned it off.
- **One `id` for two entries.** They are one list: `clip` cannot be both a message's and a page's.
- **Writing the plugin's name into every title.** Kettu adds it wherever it is needed.
- **Sending what was clicked to a server without saying so.** The plugin needs `network:<domain>` for it, and the title should say it: "Send to the team wiki", not "Clip".
