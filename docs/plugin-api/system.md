# The system

Notifications of the system's, web pages and files opened in the user's own apps, the clipboard, and key combinations that work in every app.

## Permissions

| Permission         | Risk    | The user reads                                                                                          |
| ------------------ | ------- | ------------------------------------------------------------------------------------------------------- |
| `system.notify`    | normal  | Show system notifications under its name.                                                               |
| `system.open`      | normal  | After you click something of it, open web pages in your browser and files in the apps you use for them. |
| `system.clipboard` | caution | Read what you copied and put things on the clipboard.                                                   |
| `system.shortcuts` | caution | Answer keyboard shortcuts while another app is in front.                                                |

What the plugin showed, opened, read from the clipboard or registered is listed under its activity, never the texts themselves.

## Where there is no desktop

Kettu also runs as a daemon on a server, which has no notifications, browser or clipboard. Every call here then fails and says so. Ask first when the plugin can do without:

### `system.available()`

Needs no permission. Gives `{ notify, open, clipboard, shortcuts }`, each true when this Kettu can do it now. On a Linux desktop with Wayland only `shortcuts` is false.

```js
async function tell(title, body) {
  const can = await kettu.call('system.available')
  if (can.notify) await kettu.call('system.notify', { title, body })
  else await kettu.call('status.set', title.slice(0, 120))
}
```

## Notifications

### `system.notify(notice)`

Needs `system.notify`. Shows a notification with the plugin's name on it.

| Field     | Type     | Meaning                                                                                                                                                                                                                                                    |
| --------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`   | `string` | At most 120 characters.                                                                                                                                                                                                                                    |
| `body`    | `string` | At most 500 characters. May be left out.                                                                                                                                                                                                                   |
| `id`      | `string` | Your name for it, at most 64 characters. Another one with the same `id` replaces it. Left out, Kettu makes one up.                                                                                                                                         |
| `kind`    | `string` | Which of the plugin's kinds of notifications it is of: the `id` of a [`notice.kind`](./slots.md#noticekind-kinds-of-notifications) entry, which the user can turn off alone. One the manifest does not declare fails the call. Left out, it is of no kind. |
| `onClick` | any JSON | What `system.notificationClicked` gives back when the user clicks, at most 4,000 characters as JSON. Without it a click brings Kettu's window to the front.                                                                                                |

It gives `{ id, shown }`. `shown` is false when the user's settings kept it from showing: the notifications of plugins or of its `kind` are off, or its `kind` shows only while Kettu is not in front. That is the user's choice and no error, so do not send it again or look for another way.

A plugin that notifies of more than one thing should declare [kinds](./slots.md#noticekind-kinds-of-notifications), so the user can keep the ones they need.

### Event `system.notificationClicked`

Needs `system.notify`. The user clicked a notification that has an `onClick`. The script is loaded for it when it is not.

| Field     | Type             | Meaning                                                                                                  |
| --------- | ---------------- | -------------------------------------------------------------------------------------------------------- |
| `id`      | `string`         | The notification's.                                                                                      |
| `onClick` | any JSON or null | What you gave. Null when Kettu's background process was restarted since: then go by `id`, or do nothing. |

```js
// Needs system.notify, system.open and sessions.summary.
kettu.on('session.turnEnded', async ({ session }) => {
  const pull = session.pullRequests[0]
  if (!pull) return
  await kettu.call('system.notify', {
    id: pull.url.slice(-64),
    title: (session.title ?? 'A session is done').slice(0, 120),
    body: `Open pull request ${pull.number}`,
    onClick: { url: pull.url },
  })
})

kettu.on('system.notificationClicked', async ({ onClick }) => {
  if (onClick?.url) await kettu.call('system.open', onClick.url)
})
```

## Opening something

### `system.open(target)`

Needs `system.open`. `target` is one of:

| `target`            | What opens                                                                                                                                                                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A text              | An `http`, `https` or `mailto` address, in the browser or mail app. No other scheme, no address with a password in it, no `mailto` with an attachment.                                                                                                |
| `{ project, path }` | A file of a project, with the app the system opens it with. `project` is a `projectKey` or the project's folder, `path` the file relative to it. It has to be there, and [what is never reachable](./files.md#what-is-never-reachable) does not open. |

**Only for something the user just did.** Opening takes the user to another app, so it works while the plugin answers one of these and for 5 seconds after. It is good for one opening, which also uses up any click before it, as in [the interface](./interface.md#the-answer-to-a-click):

- a click in one of its views (`view.action`), on one of its actions (`action.run`) or in one of its [slots](./slots.md) (`slot.run`);
- a click on one of its notifications (`system.notificationClicked`);
- one of its key combinations (`system.shortcut`).

A click on another device, such as a phone, does not count, since the page would open on the computer. From a schedule, a session's event or a timer it fails; show a notification and open what it is about when that is clicked.

**Never a program.** A file the system would run, such as an app, a script, an installer or a shortcut to one, is refused, and so is a folder and anything outside the project, through a link too.

```js
// Needs system.open and sessions.summary. An action named "readme" in the manifest.
kettu.on('action.run', async ({ action }) => {
  if (action !== 'readme') return
  const { sessions } = await kettu.call('sessions.list', { limit: 1 })
  if (sessions.length === 0) return { error: 'There is no session yet' }
  try {
    const project = sessions[0].projectKey
    await kettu.call('system.open', { project, path: 'README.md' })
  } catch (error) {
    return { error: error.message }
  }
})
```

## The clipboard

### `system.clipboard.read()`

Needs `system.clipboard`. Gives the text on the clipboard, empty when it holds none. It fails for more than 500,000 characters, and on a Mac for what a password manager marked as secret.

### `system.clipboard.write(text)`

Needs `system.clipboard`. Puts at most 500,000 characters there, in place of what was there. Gives null.

```js
// Turns a copied title into a branch name. An action named "branch" in the manifest.
kettu.on('action.run', async ({ action }) => {
  if (action !== 'branch') return
  const text = await kettu.call('system.clipboard.read')
  const name = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
  if (!name) return { error: 'Copy a title first' }
  await kettu.call('system.clipboard.write', name)
  return { notice: `Copied ${name}` }
})
```

Read it only when the user asks for something that needs it. People copy passwords and private messages, and every read is on the plugin's page.

## Key combinations for every app

### `system.shortcuts.register(accelerator)`

Needs `system.shortcuts`. Holds a combination, which then sends `system.shortcut` whatever app is in front. Gives the combination as Kettu writes it, which is how the event names it.

Written as `Mod+Shift+K`: at least two of `Mod`, `Ctrl`, `Alt` and `Shift` with a key, or one of them with a function key, such as `Alt+F9`. `Mod` is Cmd on a Mac and Ctrl elsewhere.

It fails when the system, another app, Kettu itself or another plugin has the combination, and says which. Let the user pick another: a [`shortcut` setting](./settings.md#types) records one.

The plugin holds it until it stops. Turning the plugin off, updating it, a crash and a restart of Kettu all free it, so register each time the script loads. To have it whenever Kettu runs, start with Kettu (`"background": { "start": true }`, [Running in the background](./background.md)). The plugin's page lists what it holds.

### `system.shortcuts.unregister(accelerator)`

Needs `system.shortcuts`. Gives it back: `true`, or `false` when the plugin does not hold it.

### Event `system.shortcut`

Needs `system.shortcuts`. `{ accelerator }`: the user pressed it.

```js
// Needs system.shortcuts, system.notify and background with start.
// A `shortcut` setting named "keys", by default Mod+Shift+J.
let held = null

async function hold() {
  if (held) await kettu.call('system.shortcuts.unregister', held)
  held = null
  const keys = await kettu.call('settings.get', 'keys')
  if (!keys) return
  try {
    held = await kettu.call('system.shortcuts.register', keys)
    await kettu.call('status.set', null)
  } catch (error) {
    await kettu.call('status.set', error.message.slice(0, 120))
  }
}

kettu.on('settings.changed', ({ key }) => {
  if (key === 'keys') return hold()
})
kettu.on('system.shortcut', () => kettu.call('system.notify', { title: 'You pressed it' }))
hold()
```

## Mistakes to avoid

- **A notification for everything.** Users turn off the ones of a plugin that is loud. Notify when they have to do something, use one `id` for news about the same thing, and give each sort of news a `kind`.
- **Opening a page from a wake or an event.** It is refused. Notify, and open it on the click.
- **Asking for `system.open` twice in one click.** The second fails: one click opens one thing.
- **Fixed key combinations.** Someone else has them. Use a setting, and say in the status line when it was refused.
