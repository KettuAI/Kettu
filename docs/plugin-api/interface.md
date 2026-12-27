# The interface: notices, views, badges, items and going somewhere

Calls that let a script say something to the user or take them somewhere. None needs a permission: they read nothing, and none takes the screen unasked. To add pages and buttons, see [slots](slots.md).

| Call                                 | When it works            | Answers               |
| ------------------------------------ | ------------------------ | --------------------- |
| [`ui.toast`](#uitoast)               | Always                   | `null`                |
| [`ui.setBadge`](#uisetbadge)         | Always                   | `null`                |
| [`ui.setItem`](#uisetitem)           | Always                   | `null`                |
| [`ui.openView`](#uiopenview)         | Always; opens on a click | `{ opened: boolean }` |
| [`ui.focusSession`](#uifocussession) | Only on a click          | `null`                |
| [`ui.openArtifact`](#uiopenartifact) | Only on a click          | `null`                |
| [`ui.compose`](#uicompose)           | Only on a click          | `null`                |

`ui.postMessage`, which talks to a page of the plugin's own, is described with [custom views](./custom-views.md#uipostmessage).

## The answer to a click

A script never moves the user on its own. `ui.focusSession`, `ui.openArtifact` and `ui.compose` work only as the answer to a user's click, and `ui.openView` opens at once only then. A click is the user running one of the plugin's actions: in a slot (`slot.run`), an item or a result that asks the script included, in one of its views (`view.action`) or from Search (`action.run`). In a [page of its own](./custom-views.md) it is a click or a key just before the page's message (`ui.message`).

- It lasts from the click until **5 seconds after your listener answered**, and never longer than **30 seconds after the click**.
- It is good for **one** jump of any kind, which also uses up any click before it.
- What opens, opens in the window the user clicked in, on the computer or phone browser it is on.
- Nothing else counts: not an event such as `session.turnEnded`, a timer, a message from another device or an agent calling one of the plugin's tools.

At any other time the call fails with an error that says so. When something happens while the user is elsewhere, tell them with `ui.toast` or a badge, or offer a view with `ui.openView`.

An action's answer can already open a view and show a notice, so most scripts need neither call:

```js
kettu.on('slot.run', async ({ text }) => ({
  notice: 'Saved',
  open: { view: 'saved', params: { start: text.slice(0, 50) } },
}))
```

## `ui.toast`

`await kettu.call('ui.toast', text, tone?)`

Shows a short notice, with the plugin's name under it.

| Argument | Type                                                        | Meaning                                                    |
| -------- | ----------------------------------------------------------- | ---------------------------------------------------------- |
| `text`   | `string`                                                    | Plain text, 1 to 300 characters; line breaks become spaces |
| `tone`   | `'neutral' \| 'info' \| 'success' \| 'warning' \| 'danger'` | `neutral` when left out                                    |

- While the script answers a click, only the window that was clicked in shows it. At other times every open window does.
- A plugin has one notice on screen. A new one takes the place of the one before, and of several within a second only the last is shown.
- It fails for an empty or longer text and for another tone.

```js
kettu.on('session.turnEnded', async ({ session, outcome }) => {
  if (outcome === 'error') {
    await kettu.call('ui.toast', `${session.title ?? 'A session'} stopped with an error`, 'warning')
  }
})
```

This example needs `"events": ["session.turnEnded"]` and the permission `sessions.summary`. For something the user must see even when Kettu is not in front of them, declare a notification channel instead.

## `ui.setBadge`

`await kettu.call('ui.setBadge', entry, value)`

Puts a badge on one of the plugin's pages in the sidebar.

| Argument | Type                     | Meaning                                                                                     |
| -------- | ------------------------ | ------------------------------------------------------------------------------------------- |
| `entry`  | `string`                 | The `id` of one of the plugin's `sidebar.page` entries                                      |
| `value`  | `number \| true \| null` | A whole number from 1 to 999,999, `true` for a dot without a number, `null` or `0` for none |

- It stays until the next call. It is gone when the script stops: when the plugin is turned off, updated or reloaded, when it crashes and when Kettu quits. Set it again when the script starts.
- A script starts only when something wakes it. A badge that should follow events needs those events under `events`.
- With the plugin on several computers, the page shows their numbers added up.
- Use it for what waits for the user, not for how much there is.
- It fails for an `entry` that is not a page of the plugin and for any other `value`.

```js
let waiting = 0

kettu.on('session.needsUser', async () => {
  waiting += 1
  await kettu.call('ui.setBadge', 'inbox', waiting)
})

kettu.on('view.data', async ({ view }) => {
  if (view !== 'inbox') return
  waiting = 0
  await kettu.call('ui.setBadge', 'inbox', null)
  return { rows: [], empty: { title: 'Nothing waits for you' } }
})
```

## `ui.setItem`

`await kettu.call('ui.setItem', entry, item, options?)`

Says what one of the plugin's entries in `statusbar.item`, `board.status`, `tray.widget` or `island.item` shows.

| Argument                 | Type                        | Meaning                                                                                                       |
| ------------------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `entry`                  | `string`                    | The `id` of the entry                                                                                         |
| `item`                   | `object`, a list, or `null` | One [item](slots.md#items-uisetitem-and-slotitem), up to 50 of them for `board.status`, or `null` for nothing |
| `options.session`        | `string`                    | Only in this session, for `statusbar.item` and `board.status`. Needs the permission `sessions.summary`        |
| `options.refreshSeconds` | `number`                    | Ask `slot.item` this many seconds later, while the entry is on screen: 15 to 86,400                           |

- Without `session` it shows in every session that was given nothing of its own by `ui.setItem`.
- It takes the place of what `slot.item` answered before, in every language: in that session, or without `session` in all of them. Before Kettu 0.1.105 a session that had an answer kept it when the item was set without `session`.
- It stays until the next call. When the script stops, windows keep the last line and ask `slot.item` when they next show the entry.
- `null` hides the entry, and it is not asked for: a line with nothing to say takes no room.
- It fails for an entry that shows no items, for a field that is too long, and for a session `sessions.get` does not know.

```js
kettu.on('session.turnEnded', async ({ session, durationMs }) => {
  const item = { text: 'Last turn', value: `${Math.round(durationMs / 1000)} s` }
  await kettu.call('ui.setItem', 'turn', item, { session: session.id })
})
```

This example needs `"events": ["session.turnEnded"]` and the permission `sessions.summary`.

## `ui.openView`

`const { opened } = await kettu.call('ui.openView', view, params?)`

Opens one of the plugin's own views.

| Argument | Type                     | Meaning                                                                           |
| -------- | ------------------------ | --------------------------------------------------------------------------------- |
| `view`   | `string`                 | The `id` of a view under `views` that is not marked `page`                        |
| `params` | `Record<string, string>` | What `view.data` is told as `params`: at most 8 entries of at most 200 characters |

- As the answer to a click it opens at once and `opened` is `true`: on its page when it is one of the sidebar's, else beside the session in view, else on a page of its own.
- At any other time the user gets a notice, "Clippings has something to show", with a button that opens the view, and `opened` is `false`.
- It fails for a view that is not declared, or is marked `page`.

```js
kettu.on('session.pullRequestChanged', async ({ pullRequest }) => {
  if (pullRequest.state === 'merged') {
    await kettu.call('ui.openView', 'merged', { url: pullRequest.url })
  }
})
```

## `ui.focusSession`

`await kettu.call('ui.focusSession', sessionId)`

Takes the user to a session, by the `id` that `sessions.list` and events give. Only as [the answer to a click](#the-answer-to-a-click). It fails for a session `sessions.get` does not know, which leaves the click for another jump.

```js
kettu.on('view.action', async ({ action, row }) => {
  if (action === 'go') await kettu.call('ui.focusSession', row)
})
```

## `ui.openArtifact`

`await kettu.call('ui.openArtifact', artifactId)`

Opens an artifact, by the `id` that `slot.run` gives for `artifact.action`. Same rule and errors as `ui.focusSession`.

## `ui.compose`

`await kettu.call('ui.compose', options?)`

Opens New session in the clicked window and prefills its composer draft without sending anything. Only as [the answer to a click](#the-answer-to-a-click).

| Option       | Type             | Meaning                                                                                                                                                                     |
| ------------ | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`       | `string`         | Plain text to prefill into the composer draft, 1 to 100,000 characters; never auto-sent even with line breaks or slash commands                                             |
| `project`    | `string \| null` | Target project by `projectKey` (as `workspace.projects` returns it), or a registered folder path with `projects.paths`; `null` for No project; omit for the current project |
| `workflowId` | `string`         | Approved, enabled library workflow `id` (as `workspace.workflows` returns it) to preselect in New session; cannot be combined with `project: null`                          |
| `focus`      | `boolean`        | Whether to focus the composer after opening; `true` when left out                                                                                                           |

- Kettu never starts a session or sends the text automatically: the user can edit the draft, choose the agent, model, and permission mode, and send when ready.
- If the target draft already has unsent text or attachments, Kettu leaves it untouched and shows a notice offering **Append** (or **Insert** when only attachments are present) and **Replace** (with Undo), or the user can dismiss it to cancel.
- It fails without using up the click when `project` is unknown, archived, or its folder is missing, or when `workflowId` is missing, disabled, broken, unapproved, or workflows are turned off in Settings.

```js
kettu.on('view.action', async ({ action, row }) => {
  if (action !== 'start') return
  await kettu.call('ui.compose', {
    project: taskProjectKey(row),
    workflowId: 'bugfix',
    text: `Fix #${row}: ${taskSummary(row)}`,
  })
})
```

## Mistakes to avoid

- **Working first and jumping last.** A click is over 30 seconds after it was made, however long your listener takes. Go there first, or answer with a notice and offer the view when the work is done.
- **Two jumps for one click.** The second fails. Open the one place the user asked for.
- **A toast for what the user just did.** Return `notice` from the listener instead.
- **A badge that never goes away.** Take it off when the user opens the page.

## Testing

`@kettuai/plugin-api/testing` keeps what a script did, and gives it a click when you emit one of the four events:

```js
import { loadPlugin } from '@kettuai/plugin-api/testing'

const plugin = loadPlugin('./my-plugin')
await plugin.emit('slot.run', { slot: 'message.action', id: 'clip-text', locale: 'en', text: 'Hi' })
plugin.toasts // [{ text, tone }]
plugin.badges.get('clippings') // 1
plugin.items.get('build') // { text: 'Build 1284', progress: 68 }, by `id/session` for one session
plugin.opened // [{ kind: 'view', view, params, clicked }, { kind: 'session', id }]
```
