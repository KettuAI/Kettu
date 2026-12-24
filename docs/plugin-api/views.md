# Views

What a plugin shows in Kettu: a list, a detail, a form, a set of buttons, or a page of figures, charts, tables and forms. The script answers with data and Kettu draws it with its own parts, so a view follows the user's theme, light and dark, text size and language, and works the same in the desktop app and in a browser. No code of the plugin runs in a window. For what these parts cannot draw, a plugin can bring a page of its own, see [custom views](./custom-views.md).

## Permission

None. A view can only show what the script gives it. With `sessions.summary` it is also told which session and project it stands beside, see [what a view is shown beside](#what-a-view-is-shown-beside).

## Declaring a view

```json
{
  "extensions": {
    "sh.kettu": {
      "format": 1,
      "script": "./sh.kettu/main.js",
      "api": 1,
      "views": [
        {
          "id": "deploys",
          "kind": "page",
          "title": { "en": "Deploys", "zh-CN": "部署" },
          "icon": "rocket",
          "pane": true
        }
      ]
    }
  }
}
```

| Field         | Meaning                                                                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`          | Lowercase letters, digits and `-`, at most 40. The script is told it as `view`.                                                                                                                                                |
| `kind`        | `list`, `detail`, `form`, `actions`, `page` or [`custom`](./custom-views.md). It cannot change with the data.                                                                                                                  |
| `title`       | A text, or one for each language.                                                                                                                                                                                              |
| `description` | The same, optional.                                                                                                                                                                                                            |
| `icon`        | One of the [names](../../packages/plugin-api/index.d.ts) of `ViewIcon`.                                                                                                                                                        |
| `pane`        | `true` lists it in the side panel of every session.                                                                                                                                                                            |
| `page`        | `true` draws it on the plugin's own page in the Marketplace. Not together with `pane`. A view with neither is shown as a [page of the sidebar](./slots.md) when an entry of `slots` names it, or opens from an action: `open`. |

## Answering

`view.data` asks for a view's data when it opens and whenever it is read again. `view.action` says that a button of it was clicked. The first listener that returns something answers.

```js
kettu.on('view.data', async ({ view, params, locale }) => {
  if (view !== 'deploys') return
  const deploys = (await kettu.call('storage.get', 'deploys')) ?? []
  return {
    refreshSeconds: 60,
    blocks: [
      { type: 'stats', items: [{ label: 'Deploys', value: deploys.length }] },
      { type: 'buttons', actions: [{ id: 'clear', label: 'Clear', destructive: true }] },
    ],
  }
})

kettu.on('view.action', async ({ view, action }) => {
  if (action !== 'clear') return { error: `No action ${action}` }
  await kettu.call('storage.set', 'deploys', [])
  return { notice: 'Cleared' }
})
```

`view.data` is told:

| Field     | Type                     | Meaning                                                                                                                   |
| --------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `view`    | `string`                 | The view's id.                                                                                                            |
| `params`  | `Record<string, string>` | What it was opened with, from an action's `open.params`. `{}` for one opened by the user.                                 |
| `locale`  | `string`                 | [The language of the app that asks](#the-language-of-the-app-that-asks). A view is read again when the user changes it.   |
| `context` | `object`                 | Only with `sessions.summary`, see below.                                                                                  |
| `subject` | `object`                 | For a view in a [slot](./slots.md#views-in-slots) such as a card or a file preview: what it is shown for.                 |
| `tables`  | `object`                 | For a page with tables that have `paging`, see [tables whose rows the script pages](#tables-whose-rows-the-script-pages). |

`view.action` is told the same, and:

| Field    | Type                        | Meaning                                                             |
| -------- | --------------------------- | ------------------------------------------------------------------- |
| `action` | `string`                    | The action's `id`.                                                  |
| `block`  | `string`                    | The `id` of the block of a page it is in, when that block has one.  |
| `row`    | `string`                    | The row whose action it is, in a list or a table.                   |
| `values` | `Record<string, FormValue>` | The values of the form the action is in, by the keys of its fields. |

It answers with one of these, or with nothing when it went well:

| Field    | Meaning                                                                                 |
| -------- | --------------------------------------------------------------------------------------- |
| `notice` | A short text shown after it, at most 300 characters.                                    |
| `error`  | It did not work, in the script's own words. What the user typed stays.                  |
| `open`   | `{ view, params }`: goes to another view of the plugin, with a Back button to this one. |

Without `open` the view is read again. An action that carries `open` itself goes there without asking the script.

### The language of the app that asks

One computer can be open in several apps at once: its own window, a browser, a phone. Each may show another language, so what an app asks for carries its language as `locale`: `view.data`, `view.action`, `ui.message`, `action.run`, `slot.run`, `slot.item`, `slot.search`, `slot.export`, `mention.search`, `mention.content` and `link.card`. Answer in it, and do not keep it for another call: the next one may come from another app.

It is the language set on the computer when no app asked, as when an agent opens a view, and for an older app that does not say its own. [`app.locale`](../plugins.md) is always that one, both the call and the event. Use it for what no app asked for, such as a notice of a schedule.

Before Kettu 0.1.105 `locale` was always the language set on the computer.

### Actions

A button, or what a click on a row does:

| Field         | Meaning                                                                                                   |
| ------------- | --------------------------------------------------------------------------------------------------------- |
| `id`          | What the script is told.                                                                                  |
| `label`       | At most 60 characters.                                                                                    |
| `icon`        | A `ViewIcon`.                                                                                             |
| `description` | At most 200 characters, where there is room for it.                                                       |
| `primary`     | The main one of its group. One at most in a group.                                                        |
| `destructive` | Red, and confirmed before it runs. `confirm` is the question, at most 300 characters.                     |
| `disabled`    | Shown and not clickable.                                                                                  |
| `open`        | `{ view, params }`: another view of this plugin. Up to 8 `params`, each a text of at most 200 characters. |

## Keeping a view current

A script that knows when something changed says so with `views.refresh`, and every open view it names is read again:

```js
kettu.on('session.turnEnded', async ({ session }) => {
  const count = (await kettu.call('storage.get', 'turns')) ?? 0
  await kettu.call('storage.set', 'turns', count + 1)
  await kettu.call('views.refresh', { view: 'deploys' })
})
```

| Option   | Meaning                                                                                         |
| -------- | ----------------------------------------------------------------------------------------------- |
| `view`   | The view to read again. Every view of the plugin when left out.                                 |
| `params` | Only the ones opened with exactly these `params`, such as the detail of one item. Needs `view`. |

It gives `null`. Call it as often as something changes: the first call is told at once and those that follow within a quarter of a second are told together. Where nothing is open nothing happens.

A script that cannot know, because what it shows is somewhere else, puts `refreshSeconds` in the data of any kind of view: from 5 to 86,400. The view is read that often while it is on screen, and once when it comes back to the screen.

Neither of the two disturbs the user. The scroll position, the focus, the tab they are on, what they opened, the page of a table and what they typed all stay, and only what changed is drawn again. When a read like this fails, the view stays with a line that says it is not current.

## What a view is shown beside

With `sessions.summary` every `view.data`, `view.action` and `action.run` has a `context`:

```js
kettu.on('view.data', ({ context }) => {
  const session = context?.session
  const project = context?.project
  return {
    blocks: [
      { type: 'heading', text: project?.projectName ?? 'No project', level: 1 },
      { type: 'text', text: session ? `Beside **${session.title}**.` : 'No session is open.' },
    ],
  }
})
```

| Field     | Meaning                                                                                                                |
| --------- | ---------------------------------------------------------------------------------------------------------------------- |
| `session` | The session in front, as [`sessions.get`](./sessions.md) gives it to the same plugin.                                  |
| `project` | `projectKey`, `projectName`, and `projectPath` with `projects.paths`. On its own while a new session is being written. |

Each is left out when there is none: on the plugin's own page and on a page of the sidebar there is neither, and a Bot's private work is never named. A pane starts over when another session comes to the front.

## The kinds

### `list`

```js
const list = {
  scope: ['shop', 'This week'],
  groups: [
    { id: 'now', title: 'Running', end: '1' },
    { id: 'done', title: 'Finished' },
  ],
  rows: [
    {
      id: '4212',
      group: 'now',
      title: 'web #4212',
      subtitle: 'Uploading the bundle',
      icon: 'play',
      progress: { done: 71 },
      since: Date.now() - 154000,
      actions: [{ id: 'stop', label: 'Stop', destructive: true }],
    },
    {
      id: '4211',
      group: 'done',
      title: 'worker #4211',
      badges: [{ text: 'Failed', tone: 'danger' }],
      end: '4 m',
      actions: [
        { id: 'open', label: 'Details', open: { view: 'deploy', params: { id: '4211' } } },
        { id: 'retry', label: 'Run again', icon: 'reload' },
      ],
    },
  ],
  empty: { title: 'Nothing has run yet' },
}
```

| Field of a row | Meaning                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------- |
| `id`, `title`  | `id` is unique in the list.                                                                        |
| `subtitle`     | At most 300 characters. Line breaks are kept, up to three lines. `mono` draws it in the code face. |
| `icon`         |                                                                                                    |
| `badges`       | At most 4 of `{ text, tone }`; a tone is `neutral`, `info`, `success`, `warning` or `danger`.      |
| `end`          | A figure at the row's end.                                                                         |
| `since`        | A time in milliseconds. The row's end counts on from it, second by second, without the script.     |
| `progress`     | `{ done, total, tone }`, `total` being 100 when left out: a thin bar under the text.               |
| `group`        | The `id` of one of the list's `groups`. Rows of no group come first.                               |
| `actions`      | At most 4. The first runs when the row is clicked and all are in its menu.                         |

A list has up to 5,000 rows; only those near the screen are drawn. An app that does not know long lists gets the first 200.

### `detail`

```js
const detail = {
  title: 'web #4212',
  subtitle: 'Shipped by mira',
  icon: 'rocket',
  badges: [{ text: 'Healthy', tone: 'success' }],
  fields: [
    { label: 'Region', value: 'eu-central' },
    { label: 'Image', value: 'registry.example.com/web:4212', mono: true },
  ],
  body: 'Rolled out to **everyone** at 14:20.',
}
```

`fields` are at most 50, and `body` is Markdown of at most 20,000 characters without HTML.

### `form`

```js
const form = {
  fields: [
    { type: 'text', key: 'name', label: 'Name', required: true },
    { type: 'text', key: 'notes', label: 'Notes', lines: 4 },
    { type: 'switch', key: 'notify', label: 'Tell the team', value: true },
    {
      type: 'choice',
      key: 'channel',
      label: 'Channel',
      options: [
        { value: 'beta', label: 'Beta' },
        { value: 'stable', label: 'Stable' },
      ],
    },
  ],
  submit: { id: 'save', label: 'Save' },
}
```

A view of this kind has the three types above. The [form of a page](#form) has all of them.

### `actions`

```js
const actions = {
  text: 'Send the digest to the webhook.',
  actions: [{ id: 'post', label: 'Post now', description: 'About 2 KB', primary: true }],
}
```

One to 12 buttons, each on a line of its own.

### `page`

`{ blocks: [...] }`: the blocks under each other, in the order they are given. The rest of this document is about them.

## Blocks

Every block has a `type` and may have an `id`. **Give an `id` to every block the user can do something in**: a form, tabs, a disclosure, a table. The page keeps what they did there by the id. Without one it is kept by the block's place, and is lost when a block appears before it.

A block that does not fit, or that the user's Kettu does not know yet, is left out and the rest of the page is drawn. The plugin's log, on its page in the Marketplace, names each: `View deploys left out blocks[3].series[0].values must have a value for each of the 14 points`.

### Values

Where a block takes a `value` it is a text, shown as it is, or a number, written in the user's language as `format` says:

| `format`   | The number              | Reads as                          |
| ---------- | ----------------------- | --------------------------------- |
| `number`   | Any; the default        | 1,284                             |
| `compact`  | A large one             | 1.3K                              |
| `percent`  | A share, 1 being all    | 3.4%                              |
| `bytes`    | Bytes                   | 48.2 MB                           |
| `duration` | Milliseconds            | 12 m 34 s                         |
| `currency` | With its code as `unit` | $412.50                           |
| `date`     | Milliseconds since 1970 | Dec 22, 2026                      |
| `time`     | The same                | 2:20 PM                           |
| `dateTime` | The same                | Both                              |
| `ago`      | The same                | 41 min ago, counting on by itself |

`unit` follows a `number` or a `compact` one: `{ value: 120, unit: 'ms' }`. Give numbers as numbers rather than as text you formatted: they are then aligned, sorted and written in the user's language.

### `heading`

```js
const heading = {
  type: 'heading',
  text: 'checkout-api',
  level: 1,
  icon: 'rocket',
  badges: [{ text: 'Healthy', tone: 'success' }],
  description: 'The service behind the cart.',
}
```

`level` 1 names the page, 2 a part of it (the default) and 3 a part of that.

### `text`

```js
const text = {
  type: 'text',
  text: 'Stops by itself when **more than 1 %** fail. See [the runbook](https://example.com/runbook).',
}
```

Markdown: emphasis, lists, quotes, tables, code and links. HTML and pictures are not drawn; use an [`image`](#image). `muted: true` makes it quieter. At most 20,000 characters, and 200,000 on a page.

### `stats`

```js
const stats = {
  type: 'stats',
  items: [
    { label: 'Deploys', value: 1284, icon: 'rocket', change: { text: '+12 %', tone: 'success' } },
    { label: 'Time to ship', value: 754000, format: 'duration', note: 'median of 14 days' },
    { label: 'Failed', value: 0.034, format: 'percent' },
    { label: 'Cache', value: 48.2e6, format: 'bytes', progress: { done: 48, total: 64 } },
  ],
}
```

At most 12 tiles. They stand beside each other as far as there is room.

### `progress`

```js
const progress = [
  { type: 'progress', label: 'Rollout', done: 62, note: 'Next step at 80 %' },
  { type: 'progress', label: 'Files', done: 340, total: 1200 },
  { type: 'progress', label: 'Build running', since: Date.now() - 154000 },
  { type: 'progress', label: 'Freeze ends in', since: Date.now(), until: Date.now() + 1200000 },
]
```

Either `done` of `total`, or a time. `since` counts on by itself in the window, so a running clock needs no refresh; with `until` the bar fills up to that time and the figure is what is left.

### `chart`

```js
const day = 86400000
const days = Array.from({ length: 7 }, (_, i) => Date.now() - (6 - i) * day)

const chart = {
  type: 'chart',
  chart: 'line',
  title: 'Response time',
  description: 'By day',
  unit: 'ms',
  times: days,
  series: [
    { name: 'p50', values: [120, 118, 131, 125, null, 119, 122] },
    { name: 'p95', values: [310, 322, 402, 350, null, 318, 330] },
  ],
}
```

| Field            | Meaning                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------- |
| `chart`          | `line`, `area`, `bar`, `stacked-bar` or `donut`.                                              |
| `labels`         | The names of the points, or                                                                   |
| `times`          | when they were, in milliseconds and in order. A line then leaves the right room between them. |
| `series`         | At most 6, each with one value for every point. `null` is a gap, not a zero.                  |
| `format`, `unit` | As for [values](#values).                                                                     |
| `size`           | `small`, `medium` (the default) or `large`.                                                   |

At most 400 points. The colours come from the user's theme, a legend is drawn from two series on, and every value is read by pointing at it or with the arrow keys. A `stacked-bar` and a `donut` take no negative values. A `donut` has one series, whose `labels` name its slices, and draws the smallest past five as one.

```js
const donut = {
  type: 'chart',
  chart: 'donut',
  title: 'Where time goes',
  format: 'duration',
  labels: ['Tests', 'Build', 'Image'],
  series: [{ name: 'in all', values: [312000, 204000, 96000] }],
}
```

### `table`

```js
const table = {
  type: 'table',
  id: 'services',
  title: 'Services',
  columns: [
    { key: 'name', label: 'Service', sortable: true },
    { key: 'state', label: 'State' },
    { key: 'commit', label: 'Commit', mono: true },
    { key: 'took', label: 'Took', format: 'duration', sortable: true },
  ],
  sort: { column: 'took', descending: true },
  rows: [
    {
      id: 'web',
      cells: {
        name: { value: 'web', note: 'by a Routine', icon: 'rocket' },
        state: { value: 'Shipped', tone: 'success' },
        commit: 'a1b2c3',
        took: 90000,
      },
      actions: [{ id: 'open', label: 'Open' }],
    },
  ],
  empty: { title: 'No services yet' },
}
```

A cell is a value, or `{ value, note, icon, tone }`: `note` is a second line and `tone` draws the value as a badge. A column of amounts stands at its end by itself; `align` says otherwise. A `sortable` column sorts by its values when its heading is clicked. `sort` says which order the rows are given in. A click on a row runs its first action. At most 16 columns and 1,000 rows, and 5,000 rows in all tables and lists of a page.

#### Tables whose rows the script pages

For more rows, give one page of them and `paging`. Kettu draws the buttons, and asks for another page or order through `tables` of `view.data`:

```js
const PER_PAGE = 50

kettu.on('view.data', async ({ tables }) => {
  const { page = 1, sort = { column: 'at', descending: true } } = tables?.runs ?? {}
  const all = (await kettu.call('storage.get', 'runs')) ?? []
  const sorted = [...all].sort(
    (a, b) => (sort.descending ? -1 : 1) * (a[sort.column] - b[sort.column]),
  )
  return {
    blocks: [
      {
        type: 'table',
        id: 'runs',
        columns: [
          { key: 'name', label: 'Run' },
          { key: 'at', label: 'When', format: 'ago', sortable: true },
        ],
        rows: sorted
          .slice((page - 1) * PER_PAGE, page * PER_PAGE)
          .map((run) => ({ id: run.id, cells: { name: run.name, at: run.at } })),
        sort,
        paging: { page, pages: Math.ceil(all.length / PER_PAGE), total: all.length },
      },
    ],
  }
})
```

Such a table needs an `id`. Give `more: true` instead of `pages` when you know only that there is another one. A new order starts at page 1.

### `list`

The rows, `groups` and `empty` of the [kind `list`](#list), with a `title`. At most 1,000 rows.

```js
const list = {
  type: 'list',
  id: 'alerts',
  title: 'Alerts',
  rows: [{ id: 'a1', title: 'Disk almost full', icon: 'alert', end: '92 %' }],
}
```

### `fields`

```js
const fields = {
  type: 'fields',
  title: 'Service',
  items: [
    { label: 'Owner', value: 'Mira Holt' },
    { label: 'Memory', value: 734003200, format: 'bytes' },
    { label: 'Image', value: 'registry.example.com/web:4212', mono: true },
    { label: 'State', value: 'Running', tone: 'success' },
  ],
}
```

At most 50.

### `image`

```js
const image = {
  type: 'image',
  src: 'assets/map.png',
  alt: 'The regions the service runs in',
  caption: 'Regions',
}
```

`src` is one of:

- a file of the plugin's package, by its path from the package's top;
- a `data:` address of at most 256 KB, for a picture the script made;
- an `https://` address of a domain the plugin has a `network:` permission for. Kettu fetches it, without cookies, and keeps it for a while.

PNG, JPEG and WebP, at most 512 KB each and 24 on a page. `alt` is required. A picture that cannot be read shows its `alt` text, and the log says why.

### `code`

```js
const code = {
  type: 'code',
  title: 'release.json',
  language: 'json',
  code: '{ "steps": [10, 50, 100] }',
}
```

At most 50,000 characters, and 200,000 on a page.

### `notice`

```js
const notice = {
  type: 'notice',
  tone: 'warning',
  title: 'Two migrations wait for this release',
  text: 'They lock the orders table for about a minute.',
  actions: [{ id: 'plan', label: 'See the plan' }],
}
```

For what the user should see first. A `title`, a `text` of at most 1,000 characters, or both.

### `tabs`

```js
const tabs = {
  type: 'tabs',
  id: 'work',
  tabs: [
    { id: 'runs', label: 'Runs', icon: 'play', blocks: [{ type: 'text', text: 'Nothing runs.' }] },
    { id: 'about', label: 'About', blocks: [{ type: 'text', text: 'Made by the team.' }] },
  ],
}
```

At most 8. The blocks of every tab are in the answer, so switching asks nothing of the script.

### `columns`

```js
const columns = {
  type: 'columns',
  columns: [
    { width: 2, blocks: [{ type: 'text', text: 'Twice as wide.' }] },
    { blocks: [{ type: 'text', text: 'Beside it.' }] },
  ],
}
```

At most 4, `width` being a share from 1 to 4. In a narrow pane they stand under each other, the first on top.

### `form`

```js
const form = {
  type: 'form',
  id: 'release',
  title: 'Next release',
  fields: [
    { type: 'text', key: 'name', label: 'Name', required: true },
    { type: 'number', key: 'machines', label: 'Machines', value: 4, min: 1, max: 32 },
    {
      type: 'choices',
      key: 'regions',
      label: 'Regions',
      options: [
        { value: 'eu', label: 'Europe' },
        { value: 'us', label: 'America' },
      ],
      value: ['eu'],
    },
    { type: 'url', key: 'hook', label: 'Tell this address', placeholder: 'https://' },
    { type: 'secret', key: 'code', label: 'Deploy code' },
  ],
  submit: { id: 'save', label: 'Schedule' },
  actions: [{ id: 'try', label: 'Try without shipping' }],
}
```

| `type`    | Its own fields                                           | What `values` has                           |
| --------- | -------------------------------------------------------- | ------------------------------------------- |
| `switch`  | `value`                                                  | `true` or `false`                           |
| `choice`  | `options`, `value`                                       | The option's `value`                        |
| `choices` | `options`, `value` as a list                             | A list of values, in the options' order     |
| `text`    | `value`, `placeholder`, `maxLength`, `lines`, `required` | The text                                    |
| `number`  | `value`, `min`, `max`, `step`, `unit`, `required`        | A number, or `null` for an empty field      |
| `url`     | `value`, `placeholder`, `required`                       | An `http://` or `https://` address, or `''` |
| `secret`  | `placeholder`, `maxLength`, `required`                   | What was typed, once                        |

Each also has a `key`, a `label` and an optional `description`. `submit` runs with the button or with Return, and only once everything required is filled in and every number and address fits. It and `actions` both send the values; the form starts over when `submit` went well, and keeps what was typed otherwise. Check the values again in the script.

A `secret` field is for something used once, such as a one-time code: Kettu neither keeps nor shows it. A key the plugin keeps belongs in a `secret` [setting](../plugins.md), where it is encrypted.

### `buttons`, `disclosure`, `divider` and `empty`

```js
const rest = [
  { type: 'buttons', actions: [{ id: 'ship', label: 'Ship now', icon: 'rocket', primary: true }] },
  {
    type: 'disclosure',
    id: 'advanced',
    title: 'Advanced',
    note: '1',
    blocks: [{ type: 'text', text: 'Shown when it is opened.' }],
  },
  { type: 'divider' },
  {
    type: 'empty',
    icon: 'bell',
    title: 'No alerts',
    description: 'Alerts of this service show here.',
    actions: [{ id: 'alert', label: 'Add an alert', icon: 'plus' }],
  },
]
```

`open: true` opens a disclosure when the page is first shown.

## Limits

| What                         | At most                                                  |
| ---------------------------- | -------------------------------------------------------- |
| One answer                   | 1 MB of JSON, and 30 seconds                             |
| Blocks of a page             | 300, those inside tabs, columns and disclosures included |
| Blocks inside blocks         | 5 deep                                                   |
| Charts of a page             | 40                                                       |
| Rows of all tables and lists | 5,000                                                    |
| Fields of all forms          | 300                                                      |
| Pictures of a page           | 24                                                       |
| Views a plugin declares      | 16                                                       |

A text over its limit is cut and rows over theirs are dropped, which the view says. Any other list over its limit leaves its block out.

## Older apps

An app that draws no pages, such as an older version of the desktop app that is connected to this computer or a phone, gets the same page as a detail: its figures and fields as labels with values, the rest as text, and its first buttons. Nothing has to be done for it.

## Common mistakes

- **Calling `views.refresh` from `view.data`.** The answer makes the view ask again, once a second for as long as it is on screen. Refresh when something changed, not when it was read.
- **Formatting numbers.** `'1,284'` is a text: it is not aligned, not sorted as a number, and wrong in another language. Give `1284`.
- **Leaving out `id`** on a form or tabs, so that a new `notice` above it empties the form.
- **Waiting for a slow server in `view.data`.** Answer with what is in `storage`, fetch elsewhere, and call `views.refresh` when it is there.
- **Zero for unknown.** A day without data is `null` in a chart.
- **One text for every language.** `locale` says which one the user reads: go by the one of the event at hand, and keep texts in `storage` without a language, or one for each.
