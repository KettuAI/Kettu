# Running in the background

A script is normally loaded when something needs it: the user opens the plugin, an agent uses its tool, a session does something it listens for. With `background` it can also start with Kettu and stay loaded, or be woken on a schedule, with nobody at the computer.

## Permission

| Permission   | Risk    | The user reads                              |
| ------------ | ------- | ------------------------------------------- |
| `background` | caution | Start with Kettu, or wake up on a schedule. |

The plugin's page shows that it starts with Kettu, when it last woke and what is next. Everything here works the same where Kettu runs as a daemon on a server.

## In the manifest

```json
{
  "extensions": {
    "sh.kettu": {
      "format": 1,
      "script": "./main.js",
      "api": 1,
      "permissions": ["background"],
      "background": { "every": "15m" }
    }
  }
}
```

| Field       | Type                | Meaning                                                                                                                |
| ----------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `start`     | `boolean`           | Loads the script with Kettu and keeps it loaded. It is loaded after Kettu's own start-up work, so it never slows it.   |
| `every`     | `string`            | Wakes the script at this interval: minutes or hours, such as `"15m"` or `"2h"`, from `"1m"` on. Its name is `default`. |
| `schedules` | `{ name, every }[]` | Several intervals, each with a name of 1 to 64 letters, digits, `-`, `_` or `.` that starts with a letter or digit.    |

A list in place of the object is the same as `schedules`:

```json
{
  "background": [
    { "name": "check-mail", "every": "5m" },
    { "name": "clean-up", "every": "24h" }
  ]
}
```

Without the `background` permission the field is left out, with a warning when the plugin is installed.

### `start` or `every`

Most plugins want `every`. A woken script costs nothing until it is loaded, and Kettu loads it for you. Use `start` when the script has to be there all the time: it holds a [global shortcut](./system.md#systemshortcutsregisteraccelerator), keeps a WebSocket open, or counts something as it happens. A script with `start` that stops, because it crashed or Kettu's plugin process did, is loaded again a few seconds later, and more slowly each time that fails. One that crashes three times in a minute is turned off, as any plugin is, until the user turns it on again.

A script that was woken stays loaded afterwards, as after any other event. Do not count on it: Kettu may have restarted before the next wake. Keep what must last in `storage.*`.

## Events

### `background.wake`

Needs `background`. A schedule is due. The script is loaded for it when it is not.

| Field    | Type     | Meaning                                                                             |
| -------- | -------- | ----------------------------------------------------------------------------------- |
| `name`   | `string` | The schedule's. `default` for the one `every` in the manifest makes.                |
| `due`    | `number` | When it should have been, in milliseconds since the epoch.                          |
| `missed` | `number` | How many wakes of this schedule before this one were not sent. 0 almost every time. |

```js
// Remembers how many sessions were open at each wake. Needs background and sessions.summary.
kettu.on('background.wake', async ({ name, missed }) => {
  if (name !== 'default') return
  const { sessions } = await kettu.call('sessions.list', { limit: 200 })
  const history = (await kettu.call('storage.get', 'history')) ?? []
  history.push({ at: Date.now(), open: sessions.length })
  await kettu.call('storage.set', 'history', history.slice(-500))
  if (missed > 0) console.log(`${missed} wakes were missed`)
})
```

**Missed wakes are sent once.** While the computer sleeps, Kettu is closed or the plugin is off, nothing is sent. Afterwards a schedule that missed any number of wakes gets a single one, with `missed` saying how many came before it, and the next is a whole interval later. Do the work once for all of them, as above, not once for each.

A session, a Routine or a tool the script starts on a wake is held to the same [limits and widest permission mode](./session-control.md#what-the-user-sets-and-a-plugin-cannot) as at any other time.

The next wake does not wait for your listener. When the work may take longer than the interval, keep a flag and leave early while it is set.

## Calls

### `background.schedule(name, when)`

Needs `background`. Adds a schedule, or replaces the one of that name, one of the manifest's included. Give `when` one of the two:

| Field   | Type               | Meaning                                                                                                                                                   |
| ------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `every` | `string`           | An interval, as in the manifest. The first wake is one interval from now.                                                                                 |
| `at`    | `number \| string` | Once, at a moment from a minute to a year away: milliseconds since the epoch, or a text with its zone, such as `2026-12-31T09:00:00Z` or `…T09:00+08:00`. |

It gives the schedule:

| Field   | Type             | Meaning                                               |
| ------- | ---------------- | ----------------------------------------------------- |
| `name`  | `string`         |                                                       |
| `every` | `string \| null` | Null for one that wakes it once.                      |
| `next`  | `number`         | When it is next due, in milliseconds since the epoch. |

A schedule is kept across restarts of Kettu until it is cancelled. One with `at` is gone once it was sent.

```js
// The user picks the interval in a `number` setting named "minutes".
async function follow() {
  const minutes = await kettu.call('settings.get', 'minutes')
  if (minutes === null) await kettu.call('background.cancel', 'check')
  else await kettu.call('background.schedule', 'check', { every: `${minutes}m` })
}

kettu.on('settings.changed', ({ key }) => {
  if (key === 'minutes') return follow()
})
```

### `background.cancel(name)`

Needs `background`. Ends a schedule and gives `true`, or `false` when there is none of that name. One of the manifest's that was cancelled stays so until `background.schedule` sets it again.

### `background.list()`

Needs `background`. Gives `{ lastWoke, schedules }`: when the script was last woken or loaded by `start`, or null, and the schedules as above, the next one first.

```js
async function showNext() {
  const { schedules } = await kettu.call('background.list')
  const next = schedules[0]
  await kettu.call('status.set', next ? `Next: ${new Date(next.next).toISOString()}` : null)
}
```

## Limits

- An interval is at least one minute, and a wake may be some seconds late. This is no clock for a stopwatch.
- `every` counts from when it was set, not from the full hour. For a time of day, use `at` and set the next one when it was sent:

```js
// Every morning at 9 o'clock UTC.
async function nextMorning() {
  const at = new Date()
  at.setUTCHours(9, 0, 0, 0)
  while (at.getTime() < Date.now() + 60_000) at.setUTCDate(at.getUTCDate() + 1)
  await kettu.call('background.schedule', 'morning', { at: at.getTime() })
}

kettu.on('background.wake', async ({ name }) => {
  if (name !== 'morning') return
  await nextMorning()
  await kettu.call('status.set', 'Good morning')
})
```

- Turning the plugin off keeps its schedules for when it is turned on again. Removing it with its data removes them.

## Mistakes to avoid

- **`setTimeout` for something that is hours away.** The script may be unloaded by then, and a timer stands still while the computer sleeps. Use a schedule.
- **Setting a schedule from the top of the script each time it loads.** `background.schedule` starts the interval again, so a plugin that loads often never gets its wake. Put a fixed interval in the manifest, and set others only when a setting changes.
- **`start` only to run something once.** Use `every`, and look in `storage.*` whether there is anything to do.
