# Slots: pages and buttons in Kettu's interface

A slot is a place in Kettu's interface that holds a list of like things: the pages of the sidebar, the buttons on a message, the tools of the artifact viewer. A plugin adds an entry to a slot in its manifest, and Kettu draws it beside its own, in the same look, in the desktop app and in the web client.

An entry holds one of two things:

- **a view** of the plugin, which Kettu draws from the data its script gives ([views](./views.md)), or a [page of its own](./custom-views.md);
- **an action**, which the plugin's script answers when the user clicks it (`slot.run`).

Slots need no permission. Before installing, the user sees how many entries a plugin adds to each slot and what an action there is told. Everything a plugin adds is listed on its page under **Where it shows up**.

## The slots

| Slot              | Where                                                 | Holds  | Told when clicked                                                 |
| ----------------- | ----------------------------------------------------- | ------ | ----------------------------------------------------------------- |
| `sidebar.page`    | A page in the sidebar, among Kettu's own              | View   | —                                                                 |
| `message.action`  | A message's toolbar, and the bar over selected text   | Action | `text`: the selection, or the message's own text from its toolbar |
| `artifact.action` | The toolbar of the artifact viewer                    | Action | `artifact`: `{ id, title, type }`                                 |
| `browser.action`  | The bar of Kettu's browser, while it shows a web page | Action | `page`: `{ url, title }`                                          |

The user can move and hide a `sidebar.page` as any other page, in **Settings › Layout › Sidebar**. Where they put it is kept when the plugin is updated, turned off or installed again. The other slots show two buttons side by side, and the browser one; when plugins add more, all of them go into one menu.

## Declaring entries

Entries go into one list, `extensions["sh.kettu"].slots`, whatever their slot. The package needs a `script`.

| Field         | Type                               | Required           | Meaning                                                                                                                     |
| ------------- | ---------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `slot`        | `string`                           | Yes                | One of the slots above                                                                                                      |
| `id`          | `string`                           | Yes                | Unique among all of the plugin's entries: a lowercase letter, then lowercase letters, digits and `-`, at most 40 characters |
| `title`       | `string` or `Record<lang, string>` | Yes                | At most 60 characters. A button shows it in its tooltip and a page in the sidebar: two or three words                       |
| `description` | `string` or `Record<lang, string>` | No                 | At most 200 characters                                                                                                      |
| `icon`        | `string`                           | No                 | One of Kettu's icons, or an SVG file of the package; see [Icons](#icons)                                                    |
| `view`        | `string`                           | For `sidebar.page` | The `id` of a view under `views` that is not marked `page`                                                                  |
| `when`        | `object`                           | No                 | When the entry shows; see [Conditions](#conditions)                                                                         |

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

An entry without `when` always shows. With it, it shows only where every condition holds; a condition holds for any of its values.

| Slot              | Condition | Values                                                                                     |
| ----------------- | --------- | ------------------------------------------------------------------------------------------ |
| `message.action`  | `from`    | `user` for a message you wrote, `agent` for a reply                                        |
|                   | `on`      | `message` for the message's toolbar, `selection` for the bar over text selected in a reply |
| `artifact.action` | `types`   | `document`, `slides`, `sheet`, `canvas`, `page` for any HTML page                          |
| `browser.action`  | `hosts`   | A host such as `github.com`, or `*.example.com` for the hosts under one                    |

### Newer and older versions of Kettu

An entry for a slot this Kettu does not have is left out, and so is a condition, a field or an icon name it does not know; the plugin installs and its page says what was left out. What is wrong for a slot Kettu does have, such as a page without a view, refuses the package with the field's name. Set `kettu` to the versions you tested with when the plugin is of no use without a slot.

## `slot.run`: answering a click

```js
kettu.on('slot.run', async ({ slot, id, locale, text, cut, artifact, page, session }) => {})
```

Sent when the user clicks one of the plugin's actions, and at no other time. The script is started for it if it is not running; no entry under `events` is needed.

| Field      | Type                                          | Present                                                                                                                                |
| ---------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `slot`     | `string`                                      | Always                                                                                                                                 |
| `id`       | `string`                                      | Always: the entry's `id`                                                                                                               |
| `locale`   | `'en' \| 'zh-CN'`                             | Always                                                                                                                                 |
| `text`     | `string`                                      | For `message.action`. A selection as it reads on screen; a whole reply as Markdown                                                     |
| `cut`      | `true`                                        | When `text` was longer than 150,000 characters and its end is missing                                                                  |
| `artifact` | `{ id: string, title: string, type: string }` | For `artifact.action`; `type` as in [Conditions](#conditions)                                                                          |
| `page`     | `{ url: string, title: string }`              | For `browser.action`; `url` is `http` or `https`, with any name and password in it removed                                             |
| `session`  | `SessionInfo`                                 | Only with the permission `sessions.summary`, and when it was clicked in a session: what [`sessions.get`](./sessions.md) answers for it |

Nothing else is told: not the messages around the text, not the artifact's contents, not the page's.

The first listener that returns something answers. Returning nothing means it went well.

| Answer   | Type                                               | What the user sees                                                       |
| -------- | -------------------------------------------------- | ------------------------------------------------------------------------ |
| `notice` | `string`                                           | A short confirmation                                                     |
| `open`   | `{ view: string, params?: Record<string,string> }` | One of the plugin's views, any that is not marked `page`                 |
| `error`  | `string`                                           | A warning that names the action, with your words and a way to the plugin |

A view opens on its page when it is one of the sidebar's, else in a tab beside the session in view, else on a page of its own.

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

## Limits

- As many entries as the plugin needs. A feature should still take one slot: the user can hide a page, but not a button they never asked for twice.
- `text` is at most 150,000 characters. An answer is at most 1 MB of JSON; a `notice` and an `error` are short lines.
- An action runs once at a time from one place: a second click while it runs does nothing.
- Kettu's phone apps do not show slots yet.

## Mistakes to avoid

- **Waiting for the user before `slot.run` returns.** The button turns until the listener answers. Start long work, answer with a notice, and tell the user when it is done with [`ui.toast`](interface.md#uitoast).
- **Counting on `session` or `text`.** `session` is missing without `sessions.summary` and outside a session, and a click on another slot has no `text`. Look at `id` first.
- **One `id` for two entries.** They are one list: `clip` cannot be both a message's and a page's.
- **Writing the plugin's name into every title.** Kettu adds it wherever it is needed.
- **Sending what was clicked to a server without saying so.** The plugin needs `network:<domain>` for it, and the title should say it: "Send to the team wiki", not "Clip".
