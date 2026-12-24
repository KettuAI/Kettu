# Steering sessions

Starting sessions, writing to them, and doing with a session what the user can do from the sidebar: stop it, archive it, rename it, change what it runs on, fork it, and look after its queue. Changing a message before it is sent, choosing the account of a turn and answering permission requests are on [Messages and approvals](./messages-and-approvals.md).

## Permissions

| Permission         | Risk | The user reads                                                                                                                                                                                                           |
| ------------------ | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sessions.start`   | high | Start sessions and send messages to them. They work no more freely than your own new sessions, unless you allow it on the plugin's page.                                                                                 |
| `sessions.control` | high | Send messages to any of your sessions, stop, archive, rename or fork them, and change their agent, model and permission mode, no wider than you allow on the plugin's page. What it sends says it came from this plugin. |

A plugin that only writes to the sessions it started needs `sessions.start` alone. Ask for `sessions.control` when it has to reach the user's own.

**Which sessions a plugin reaches.** The ones the sidebar lists as the user's, sub-sessions included. Never a session Kettu keeps for itself, a Bot's chat or work, a Routine's run or a workflow step. For those every call fails with `No session <id>`, as it does for an id that does not exist.

**What the user sees.** A message a plugin sent stands in the thread as a card headed by the plugin's name, which opens its page. It never looks as if the user wrote it. The agent reads the text as it is, so say in it what the agent should know of where it comes from. Every call that changes a session is in the plugin's activity, by the name of the session's project, never by its title or anything said in it.

## What the user sets, and a plugin cannot

On the plugin's page, under **What it may do on its own**:

| Setting                | Default                 | What it does                                                                                                                                                              |
| ---------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sessions at once       | No limit                | How many sessions the plugin started may work at the same time. `sessions.start` and `sessions.fork` fail while that many do.                                             |
| Sessions a day         | No limit                | How many it may start in any 24 hours, forks included.                                                                                                                    |
| Widest permission mode | Same as my new sessions | How freely the sessions it starts or changes may work: Ask, Accept edits, Auto, Full access, or whatever mode the user's own new sessions start in, Full access included. |

A plugin that was installed before this could be chosen keeps what the user agreed to then: **Like mine, Auto at most**, which is the mode of the user's own new sessions and never more than Auto, until they pick another mode or install it anew. A script gets no more by Kettu's update than it had.

There is no other limit. A plugin reads all of it with `sessions.limits` and changes none of it. All of it holds for [Kettu's own tools](./kettu-tools.md#how-far-it-goes) as well: a session `start_session` starts counts with the others, and a Routine or a Bot goes no further than a session.

## Calls

### `sessions.start(options)`

Needs `sessions.start`. Starts a session with a first message and gives its `SessionInfo`.

| Option    | Type     | Meaning                                                                                                                                                   |
| --------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`  | `string` | The first message, at most 100,000 characters.                                                                                                            |
| `project` | `string` | The folder of a project the user has in Kettu. Left out, the session gets an empty folder of its own.                                                     |
| `agent`   | `string` | An agent's id, which names the account too, such as `codex` or `codex~work`. The user's default when left out.                                            |
| `mode`    | `string` | `ask`, `accept-edits`, `auto`, `full-access`, or the agent's own name for a mode. Left out, the mode of the user's new sessions. A wider one is narrowed. |
| `title`   | `string` | At most 120 characters. Kettu writes one when left out.                                                                                                   |

```js
kettu.on('action.run', async ({ action }) => {
  if (action !== 'nightly') return
  const session = await kettu.call('sessions.start', {
    title: 'Nightly check',
    prompt: 'Run the tests and tell me what fails.',
    mode: 'auto',
  })
  await kettu.call('storage.set', 'nightly', session.id)
})
```

### `sessions.send(options)`

Needs `sessions.start` for a session the plugin started, `sessions.control` for any other. Gives `{ id, delivered }`.

| Option | Type      | Meaning                                                                                            |
| ------ | --------- | -------------------------------------------------------------------------------------------------- |
| `id`   | `string`  | The session.                                                                                       |
| `text` | `string`  | The message, at most 100,000 characters.                                                           |
| `now`  | `boolean` | Do not wait for what the session does now, which may stop it. Left out, the message stops nothing. |

| `delivered`   | Meaning                                                                              |
| ------------- | ------------------------------------------------------------------------------------ |
| `sent`        | It started a turn.                                                                   |
| `queued`      | It waits: the session works, waits for the user, or its queue is paused.             |
| `steered`     | It joined the running turn.                                                          |
| `interrupted` | With `now`: the agent takes no message during a turn, so the turn was stopped first. |

A message never answers what a session asks. One that waits for an approval, an answer to a question or a sign-in gets the message after the user has answered, `now` or not. To relay the user's own answer from a chat app, see `requests.answer`.

Without `now`, a message never cuts short what the agent does. It also waits until a call the user has just allowed has ended. Then it joins the running turn between two steps, with an agent that can read it there (Claude Code, Codex, OpenCode and Pi), or goes after the turn. With `now`, it can stop the call that runs, one the user has just allowed too.

```js
// Asks for a summary once a session has been idle for a while.
async function wrapUp(id) {
  const { delivered } = await kettu.call('sessions.send', {
    id,
    text: 'Please sum up what is done and what is left.',
  })
  if (delivered === 'queued') console.log('It is still working; the message waits.')
}
```

### `sessions.limits()`

Needs `sessions.start`, `sessions.control`, `automation`, `bots.manage` or `settings.write`. Gives what the user set and how far the plugin is.

| Field          | Type             | Meaning                                                                                                                                                    |
| -------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `atOnce`       | `number \| null` | Sessions at once; null for no limit.                                                                                                                       |
| `perDay`       | `number \| null` | Sessions in 24 hours; null for no limit.                                                                                                                   |
| `working`      | `number`         | Sessions it started that work now.                                                                                                                         |
| `startedToday` | `number`         | Sessions it started in the last 24 hours.                                                                                                                  |
| `widestMode`   | `string`         | `ask`, `accept-edits`, `auto`, `full-access`, `default` for the mode of the user's new sessions, or `default-to-auto` for that mode with Auto as the most. |

```js
async function roomForOne() {
  const { atOnce, perDay, working, startedToday } = await kettu.call('sessions.limits')
  return (atOnce === null || working < atOnce) && (perDay === null || startedToday < perDay)
}
```

### Stopping and carrying on

All need `sessions.control`.

| Call                      | Gives             | What it does                                                                                                                                                                                               |
| ------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions.stop({ id })`   | `{ id, stopped }` | Stops the turn, its background work and its sub-sessions. What waited in the queue leaves it first; what the user wrote there goes back to their composer. `stopped` is false for a session that was idle. |
| `sessions.resume({ id })` | `{ id, resumed }` | Carries on a session that a restart of Kettu cut off, or one whose queue is paused. `resumed` is false when there was nothing to carry on.                                                                 |

```js
kettu.on('action.run', async ({ action }) => {
  if (action !== 'stop-all') return
  const { sessions } = await kettu.call('sessions.list', { limit: 200 })
  for (const { id, state } of sessions) {
    if (state === 'running') await kettu.call('sessions.stop', { id })
  }
})
```

The example also needs `sessions.summary`, for the list.

### Keeping the sidebar in order

All need `sessions.control` and give the session's `SessionInfo` afterwards.

| Call                             | What it does                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| `sessions.archive({ id })`       | Archives it. Fails for one that works: stop it first.                                    |
| `sessions.unarchive({ id })`     | Brings it back.                                                                          |
| `sessions.rename({ id, title })` | At most 120 characters. `title: null` gives back the title Kettu writes.                 |
| `sessions.pin({ id, pinned })`   | Pins it, or with `pinned: false` unpins it. A sub-session follows the one it belongs to. |

```js
kettu.on('session.turnEnded', async ({ session, outcome }) => {
  if (outcome === 'end_turn' && !session.title?.startsWith('Done: ')) {
    const title = `Done: ${session.title ?? 'Untitled'}`.slice(0, 120)
    await kettu.call('sessions.rename', { id: session.id, title })
  }
})
```

### `sessions.setAgent(options)`

Needs `sessions.control`. Changes what an idle session runs on. Name at least one of the four besides `id`.

| Option   | Type     | Meaning                                                                                                             |
| -------- | -------- | ------------------------------------------------------------------------------------------------------------------- |
| `id`     | `string` | The session.                                                                                                        |
| `agent`  | `string` | Another agent, or another account of the same one. The conversation goes along, which costs the new one its tokens. |
| `model`  | `string` | One of the agent's models, by its id.                                                                               |
| `effort` | `string` | One of the model's efforts.                                                                                         |
| `mode`   | `string` | As for `sessions.start`. One wider than the user allows the plugin fails, unless the session is in it already.      |

Gives the `SessionInfo` with `mode`, `model` and `effort` as they are now, null for what the agent does not have. It fails while the session works, for an archived session, and for a model or an effort the agent does not have; the error lists the ones it has.

```js
async function thinkHarder(id) {
  const { model, effort } = await kettu.call('sessions.setAgent', { id, effort: 'high' })
  console.log(`Now on ${model} at ${effort}`)
}
```

### `sessions.fork(options)`

Needs `sessions.control`. Starts a session that carries on from another one and gives its `SessionInfo`. With `entry`, the id of a message, it carries on from there; left out, from the latest. The fork counts as a session the plugin started, for the limits and for the widest mode, and it is idle until something is sent to it.

```js
async function tryAnotherWay(id) {
  const fork = await kettu.call('sessions.fork', { id })
  await kettu.call('sessions.send', { id: fork.id, text: 'Try it without the new dependency.' })
}
```

### The queue

Both need `sessions.control`.

`sessions.queue({ id })` gives `{ paused, items }`. While `paused`, nothing goes out until the user or `sessions.resume` carries on.

| Field of an item | Type                                         | Meaning                                                      |
| ---------------- | -------------------------------------------- | ------------------------------------------------------------ |
| `id`             | `string`                                     | For `sessions.clearQueue`.                                   |
| `at`             | `number`                                     | When it was queued, in milliseconds since the epoch.         |
| `from`           | `'user' \| 'plugin' \| 'session' \| 'kettu'` | Who wrote it. `session` is another session's agent or a Bot. |
| `own`            | `boolean`                                    | Whether this plugin sent it.                                 |
| `text`           | `string \| null`                             | Null without `sessions.content`.                             |

`sessions.clearQueue({ id, items })` takes out the messages `items` names by id, or all of them, and gives `{ id, cleared }`. What the user wrote is not lost: it goes back to the session's composer. What Kettu itself waits to send stays.

```js
// Takes back what this plugin queued and the session has not started yet.
async function takeBack(id) {
  const { items } = await kettu.call('sessions.queue', { id })
  const mine = items.filter((item) => item.own).map((item) => item.id)
  if (mine.length > 0) await kettu.call('sessions.clearQueue', { id, items: mine })
}
```

## Common mistakes

- **Asking for `full-access` and counting on it.** `sessions.start` narrows a wider mode without an error, because the user's setting is not the script's business. Read `widestMode` when the difference matters.
- **Sending twice because of `queued`.** The message is in the queue and will go out. Do not send it again.
- **Sending to answer a question.** It waits until the user has answered. Nothing a plugin sends counts as an answer.
- **Treating a limit as a failure.** The error of a limit says which one. Try again when one of the plugin's sessions ends, or look at `sessions.limits` first.
- **Two plugins that react to each other.** A message from one plugin starts a turn whose end the other hears. Check `sessions.limits` or keep a note in storage before answering `session.turnEnded` with a message.
