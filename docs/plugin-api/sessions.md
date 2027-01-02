# Reading sessions

What the user's agents are doing, and what was said and done in a session: a list of sessions, one session, a conversation page by page, a search in one, and events as things happen. Starting a session or writing in one needs other permissions and is not part of this page.

## Permissions

| Permission         | Risk    | The user reads                                                                                                           |
| ------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `sessions.summary` | normal  | See each session's title, project, agent, model, branch, pull requests, state and progress, but not what was said in it. |
| `sessions.content` | high    | Read everything said in your sessions, and what agents write and run as it happens.                                      |
| `projects.paths`   | caution | See where your projects are on this computer.                                                                            |

[`usage.read`](./usage.md) beside `sessions.summary` adds what a turn took to `session.turnEnded`.

Ask for `sessions.content` only when the plugin has to read. Most of what a dashboard, a notifier or a time tracker needs is in `sessions.summary`: which tool runs is there by its kind, and how far the plan is by its count. The title of a tool call, its command, its output and the text of a plan's step are content, and are left out without `sessions.content`; nothing says that they were, so look for the field itself (`activity.title === undefined`).

**Which sessions a plugin sees.** Every session of the user's, whoever started it, by its `origin`. Never one a Bot does in private, nor anything under such a session, nor what Kettu runs for itself, such as the request that writes a title. `sessions.get`, `sessions.plan`, `sessions.read` and `sessions.search` fail for those with `No session <id>`, as they do for an id that does not exist.

## Projects are named by a key

Everything that belongs to a project carries two fields:

| Field         | Type             | Meaning                                                                                                                                                                            |
| ------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projectKey`  | `string \| null` | The project, the same on each of the user's computers and the one a memory provider gets. Keep what belongs to a project by it. No path, though it can hold the folder's own name. |
| `projectName` | `string \| null` | What Kettu calls it. For people to read; the user may change it.                                                                                                                   |

Both are `null` for a session started without a project. A plugin that needs the folder asks for `projects.paths` and reads `projectPath`. The older `project` field, which holds the folder too, stays in version 1 of the plugin API and is deprecated: write new plugins without it.

## The session a call and an event give

`sessions.list`, `sessions.get` and every event with a `session` give the same object, `SessionInfo`:

| Field                       | Type                                                                                  | Meaning                                                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                        | `string`                                                                              | The session, for the other calls.                                                                                                                                                  |
| `title`                     | `string \| null`                                                                      | Null until it has one.                                                                                                                                                             |
| `projectKey`, `projectName` | `string \| null`                                                                      | Its project, as above.                                                                                                                                                             |
| `projectPath`               | `string`, only with `projects.paths`                                                  | The folder it works in.                                                                                                                                                            |
| `project`                   | `string`                                                                              | Deprecated: the same folder.                                                                                                                                                       |
| `agent`                     | `string`                                                                              | The agent's id, such as `claude-code` or `codex~work`.                                                                                                                             |
| `origin`                    | `'user' \| 'subagent' \| 'routine' \| 'task' \| 'bot_main' \| 'bot_work'`             | Who it is for: the user, an agent's subagent, a Routine's run, a step of a workflow task, a Bot's own chat, work a Bot started.                                                    |
| `parentId`                  | `string \| null`                                                                      | The session that started it.                                                                                                                                                       |
| `state`                     | `SessionState`                                                                        | `ready` waits for a message, `running` works, `failed`, `closed`, and the states on the way. `index.d.ts` lists them all.                                                          |
| `doing`                     | `SessionPhase \| null`                                                                | What a running turn does now: `thinking`, `writing`, `executing` and others. Null between turns.                                                                                   |
| `activity`                  | `{ entry, kind, startedAt, title?, detail? } \| null`                                 | The tool call that runs now. `kind` is one of `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `other`. `title` and `detail` only with `sessions.content`. |
| `plan`                      | `{ done, total, current, step? } \| null`                                             | How far its plan got. `current` counts from 1. `step`, its text, only with `sessions.content`; [`sessions.plan`](#sessionsplanid) gives every step.                                |
| `background`                | `{ commands, subagents, monitors, workflows, scheduled, other, reportsBack } \| null` | What it left running, in numbers. Null when nothing is.                                                                                                                            |
| `attention`                 | `'none' \| 'permission' \| 'unread' \| 'error'`                                       | What it asks of the user.                                                                                                                                                          |
| `waiting`                   | `number`                                                                              | How many requests and questions wait for an answer.                                                                                                                                |
| `model`, `effort`, `mode`   | `string \| null`                                                                      | By the agent's own ids; null when not known.                                                                                                                                       |
| `branch`                    | `string \| null`                                                                      | The branch that was checked out when its last turn ended.                                                                                                                          |
| `pullRequests`              | `{ url, owner, repo, number, state, failing }[]`                                      | The ones it opened, then its branch's.                                                                                                                                             |
| `turnStartedAt`             | `number \| null`                                                                      | When the running turn began.                                                                                                                                                       |
| `lastTurn`                  | `{ outcome, endedAt, durationMs, changedFiles } \| null`                              | How the last turn ended. Null while one runs.                                                                                                                                      |
| `createdAt`, `updatedAt`    | `number`                                                                              | Times are milliseconds since the epoch.                                                                                                                                            |
| `archived`                  | `boolean`                                                                             |                                                                                                                                                                                    |

All of it is what Kettu shows in the session's row already, so asking is cheap.

## Calls

### `sessions.list(options?)`

Needs `sessions.summary`. Gives `{ sessions: SessionInfo[] }`, the latest changed first.

| Option             | Type       | Meaning                                                             |
| ------------------ | ---------- | ------------------------------------------------------------------- |
| `projectKey`       | `string`   | Only this project's sessions, those in its worktrees included.      |
| `project`          | `string`   | The same by folder. Give one of the two.                            |
| `origins`          | `string[]` | Which kinds. `['user']` when left out; with `parentId`, every kind. |
| `includeSubagents` | `boolean`  | Subagents too, beside `origins`.                                    |
| `parentId`         | `string`   | Only what this session started, one level down.                     |
| `includeArchived`  | `boolean`  | Archived ones too.                                                  |
| `limit`            | `number`   | 50 when left out, at most 200.                                      |

```js
// What needs the user now, whatever started it.
async function showWaiting() {
  const { sessions } = await kettu.call('sessions.list', {
    origins: ['user', 'routine', 'task', 'bot_main', 'bot_work'],
    limit: 200,
  })
  const waiting = sessions.filter((session) => session.attention === 'permission')
  await kettu.call('status.set', waiting.length > 0 ? `${waiting.length} waiting for you` : null)
}
```

### `sessions.get(id)`

Needs `sessions.summary`. Gives one `SessionInfo`.

```js
async function describe(id) {
  const session = await kettu.call('sessions.get', id)
  const plan = session.plan ? `${session.plan.done} of ${session.plan.total} steps` : 'no plan'
  console.log(`${session.title ?? 'Untitled'}: ${session.doing ?? session.state}, ${plan}`)
}
```

### `sessions.plan(id)`

Needs `sessions.content`. Gives every step of the plan of the session's latest turn, in order, as `{ steps: { text, status }[] }`, or `null` when that turn has no plan. `status` is `pending`, `in_progress` or `completed`, and `text` holds at most 1,000 characters. It can be read until the next turn starts: while the turn runs, after it ended or was stopped, which leaves the steps as they were, and when the session is closed, for which `SessionInfo` has no `plan`. A closed session answers from what Kettu stored, without what was done in it outside Kettu since.

```js
async function checklist(id) {
  const plan = await kettu.call('sessions.plan', id)
  return (plan?.steps ?? []).map(({ text, status }) => `${status}: ${text}`).join('\n')
}
```

### `sessions.read(options)`

Needs `sessions.content`. Gives a page of a conversation, `{ turns, total, moreBefore }`. A turn is one message of the user's and all that the agent did about it. A page holds the latest turns, oldest first.

| Option       | Type      | Meaning                                                                                      |
| ------------ | --------- | -------------------------------------------------------------------------------------------- |
| `id`         | `string`  | The session.                                                                                 |
| `before`     | `number`  | Only turns before this one. Give the last answer's `moreBefore`.                             |
| `limit`      | `number`  | Turns on a page: 5 when left out, at most 20.                                                |
| `tools`      | `boolean` | Adds each turn's tool calls.                                                                 |
| `toolOutput` | `number`  | With `tools`: the most characters of one tool's output, 4,000 when left out, at most 64,000. |

| Field of a turn | Type                | Meaning                                                                                              |
| --------------- | ------------------- | ---------------------------------------------------------------------------------------------------- |
| `number`        | `number`            | Its place in the conversation, from 1.                                                               |
| `agent`         | `string`            | Who answered: a conversation can change agents.                                                      |
| `user`          | `string`            | What the user sent, cut to 24 KB.                                                                    |
| `assistant`     | `string`            | What the agent answered, cut to 24 KB; its last answer is always kept.                               |
| `tools`         | `SessionToolCall[]` | Only with `tools`: `{ id, title, kind, status, input, inputChars, output, outputChars }`, in order.  |
| `toolsOmitted`  | `number`            | How many of its first calls were left out. Only for a turn that made more than one answer can carry. |

`input` holds the start of what the tool was given, at most 8,000 characters. `output` keeps the start and the end of a long text, with a line between them that says how much is missing; `inputChars` and `outputChars` are the full lengths. A page with tools is kept under what may cross to a script at once: it holds fewer turns than `limit` when they are large, so always go on from `moreBefore` and never from a count of your own.

```js
// The commands of a whole session, from its first turn to its last.
async function commandsOf(id) {
  const commands = []
  let before
  do {
    const page = await kettu.call('sessions.read', {
      id,
      limit: 20,
      tools: true,
      toolOutput: 0,
      ...(before ? { before } : {}),
    })
    const found = page.turns.flatMap((turn) => turn.tools)
    commands.unshift(...found.filter((tool) => tool.kind === 'execute').map((tool) => tool.title))
    before = page.moreBefore
  } while (before)
  return commands
}
```

### `sessions.search(options)`

Needs `sessions.content`. Looks for words in one conversation: `{ id, text, limit? }`, with 2 to 200 characters of `text` and a `limit` of 20 when left out and at most 100. A message is found when it holds every word, whatever the case. It looks at what the user and the agent wrote, not at what tools printed. Gives `{ matches, more }`, the latest message first:

| Field of a match | Type                    | Meaning                               |
| ---------------- | ----------------------- | ------------------------------------- |
| `turn`           | `number`                | The turn it is in.                    |
| `role`           | `'user' \| 'assistant'` | Who wrote it.                         |
| `excerpt`        | `string`                | The text around the first word found. |
| `count`          | `number`                | How often the words are in it.        |

```js
async function planIn(id) {
  const { matches } = await kettu.call('sessions.search', { id, text: 'migration plan' })
  if (matches.length === 0) return null
  const before = matches[0].turn + 1
  const { turns } = await kettu.call('sessions.read', { id, before, limit: 1 })
  return turns[0].assistant
}
```

## Events

Name each event under `events` in the manifest: the event wakes the script, and one that is not named is never sent. A session is as it is when the event happens.

| Event                                    | Permission         | Payload beside `session`                                    | Sent for                |
| ---------------------------------------- | ------------------ | ----------------------------------------------------------- | ----------------------- |
| `session.created`                        | `sessions.summary` |                                                             | every origin            |
| `session.renamed`                        | `sessions.summary` | `previous`: the title it had, or null                       | every origin            |
| `session.archived`, `session.unarchived` | `sessions.summary` |                                                             | every origin            |
| `session.activityChanged`                | `sessions.summary` |                                                             | every origin            |
| `session.output`                         | `sessions.content` | no `session`: `{ sessionId, origin, chunks }`               | every origin            |
| `session.started`                        | `sessions.summary` |                                                             | the user's own sessions |
| `session.turnEnded`                      | `sessions.summary` | `outcome`, `durationMs`; `usage` only with `usage.read` too | the user's own sessions |
| `session.toolFinished`                   | `sessions.summary` | `kind`, `status`; `title` only with `sessions.content`      | the user's own sessions |

"Every origin" means the session's `origin` can be any of the six; check it when only the user's own matter.

### `session.activityChanged`

A tool started or ended, a step of the plan was done, the phase or the state changed, something began or stopped in the background, or a request came to wait. The first change comes at once. Those that follow within 400 ms come together, as one event with the session as it is by then, so a session sends at most about three a second and the last state always arrives. No event is only for the start of a turn: this one comes then, with `state` at `running` and `turnStartedAt` set. An event tells what is so now, not what happened: a tool that ran for 20 ms may never be seen. Use `session.toolFinished` to count tools.

```js
const working = new Map()
kettu.on('session.activityChanged', async ({ session }) => {
  if (session.state === 'running') working.set(session.id, session.activity?.kind ?? session.doing)
  else working.delete(session.id)
  await kettu.call('status.set', working.size > 0 ? `${working.size} working` : null)
})
```

### `session.output`

What the agent writes and its tools print, as it comes. It is gathered and sent about four times a second for each session.

| Field of a chunk | Type                              | Meaning                                                                                                   |
| ---------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `entry`          | `string`                          | The part of the conversation it belongs to. A tool's is the `id` in `sessions.read` and `activity.entry`. |
| `kind`           | `'reply' \| 'thinking' \| 'tool'` |                                                                                                           |
| `text`           | `string`                          | What to add to this entry, at most 64 KB.                                                                 |
| `replace`        | `true`                            | `text` stands in place of all this entry had.                                                             |
| `cut`            | `true`                            | More came than fits, so the start of `text` is missing.                                                   |

```js
// The replies of each turn, whole, once it ends.
const replies = new Map()
kettu.on('session.output', ({ sessionId, origin, chunks }) => {
  if (origin !== 'user') return
  const parts = replies.get(sessionId) ?? new Map()
  replies.set(sessionId, parts)
  for (const { entry, kind, text, replace, cut } of chunks) {
    if (kind !== 'reply') continue
    const had = replace ? '' : (parts.get(entry) ?? '')
    parts.set(entry, had + (cut ? '[...]' : '') + text)
  }
})
kettu.on('session.turnEnded', ({ session }) => {
  const parts = replies.get(session.id)
  replies.delete(session.id)
  if (parts) console.log([...parts.values()].join('\n'))
})
```

All of a turn's output comes before its `session.turnEnded`. A plugin that is slow gets more in one event, up to 256 KB, not more events.

### `session.turnEnded` with `usage`

A plugin that holds `usage.read` as well gets what the turn took: `{ model, accountKey, requestCount, peakContextTokens, inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens, cacheWrite1hTokens, estUsd }`. `usage` is `null` when the agent reports nothing, and a number inside it is `null` when the agent does not say that one: treat null as unknown, never as 0. The fields are explained in [Use](./usage.md).

## Limits

- One value that crosses to a script holds at most 1 MB as JSON. The calls keep their pages under it.
- A script that is more than 100 events behind misses the next ones, which Kettu's own log notes. Do little in a listener.
- Events are for what happens while the plugin is on. What happened before is in `sessions.list`.

## Mistakes to avoid

- Asking for `sessions.content` to show that a command runs. `activity.kind === 'execute'` says it.
- Calling `sessions.list` on a timer. Name `session.activityChanged` and the script sleeps until there is something to do.
- Collecting a plan's steps from `session.activityChanged`: one that passes within 400 ms never shows. While the plan shows, ask `sessions.plan` at each of these events; a step that is only reworded sends none of its own and comes with the next.
- Keeping data by `project` or `projectPath`. The same project has another folder on another computer; use `projectKey`.
- Taking a session's `updatedAt` for its last turn: other changes move it. Use `lastTurn.endedAt`.
- Adding up `session.output` chunks without looking at `replace`: a tool's output is sometimes sent again whole, put in order.
