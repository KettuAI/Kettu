# What Kettu holds

The user's projects, tasks, workflows, Routines, artifacts, agents, MCP servers, commands, roles and Bots, as lists of names, states and ids. For a dashboard, a launcher, a report or a menu to choose from.

## Permission

`workspace.read`, normal risk. The user reads: "See the lists of your projects, tasks, Workflows, Routines, artifacts, agents, Bots, MCP servers, commands and roles, but not what is in them."

What is in a thing is never here: not a Routine's prompt, a workflow's steps, a file of an artifact, a Bot's role, the text a command expands to, a role's instructions, an MCP server's address, command or keys, or the account an agent is signed in to. Two names can come from what the user wrote, because that is what Kettu shows: a Routine without a name is called by the first line of its prompt, and a task by its goal.

Folders are named as in [sessions](./sessions.md#projects-are-named-by-a-key): by `projectKey` and `projectName`, and by `projectPath` only for a plugin that also holds `projects.paths` (caution: "See where your projects are on this computer"). A `sessionId` is null when plugins do not see that session.

## Calls

Each call gives an object with one list. `workspace.tasks` and `workspace.artifacts`, which can be long, come in pages.

### `workspace.projects(options?)`

`{ projects }` in the sidebar's order. `{ includeArchived: true }` adds the archived ones.

| Field                       | Type             | Meaning                                 |
| --------------------------- | ---------------- | --------------------------------------- |
| `projectKey`, `projectName` | `string`         |                                         |
| `projectPath`               | `string`         | Only with `projects.paths`.             |
| `missing`                   | `boolean`        | The folder is not there now.            |
| `pinned`, `archived`        | `boolean`        |                                         |
| `lastActivityAt`            | `number \| null` | Times are milliseconds since the epoch. |

### `workspace.tasks(options?)`

`{ tasks, nextCursor }`: the workflow tasks, the latest changed first. Options: `includeArchived`, `limit` (200 when left out, at most 1,000) and `cursor`.

| Field                               | Type                                              | Meaning                                                                         |
| ----------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------- |
| `id`, `title`                       | `string`                                          |                                                                                 |
| `projectKey`, `projectName`         | `string \| null`                                  | And `projectPath` with `projects.paths`.                                        |
| `workflowId`, `workflow`            | `string`                                          | The workflow it follows and its name.                                           |
| `state`                             | `'running' \| 'done' \| 'dropped' \| 'cancelled'` |                                                                                 |
| `end`                               | `'done' \| 'dropped' \| null`                     | Which end it reached.                                                           |
| `step`                              | `number \| null`                                  | The furthest step that started, from 1.                                         |
| `steps`                             | `{ id, name, state, agent, sessionId }[]`         | `state` is `not_reached`, `waiting`, `running`, `needs_you`, `error` or `done`. |
| `needsUser`, `failed`               | `boolean`                                         | Something waits for the user; a step failed.                                    |
| `branch`                            | `string \| null`                                  |                                                                                 |
| `archived`                          | `boolean`                                         |                                                                                 |
| `createdAt`, `updatedAt`, `endedAt` | `number`, `endedAt` may be null                   |                                                                                 |

```js
// Every task that waits for the user, however many tasks there are.
async function waitingTasks() {
  const waiting = []
  let cursor
  do {
    const page = await kettu.call('workspace.tasks', cursor ? { cursor } : {})
    waiting.push(...page.tasks.filter((task) => task.needsUser))
    cursor = page.nextCursor
  } while (cursor)
  return waiting
}
```

The cursor is the last task of the page before. When that one was deleted in between, the call fails with `The list changed since; read it again without a cursor`: start again.

### `workspace.workflows()`

`{ workflows }`, each `{ id, name, source, enabled, approval, usable }`. `source` says where it comes from: `user`, `agent`, `file`, `github`, `community` or `plugin`. `approval` is `approved`, `pending` or `changed`: only an approved one runs. `usable` is false when its file has a mistake or names something that is missing.

### `workspace.routines()`

`{ routines }`, each with `id`, `name`, its project, and:

| Field       | Type                                               | Meaning                                                                      |
| ----------- | -------------------------------------------------- | ---------------------------------------------------------------------------- |
| `state`     | `'on' \| 'off' \| 'done' \| 'paused'`              | `done` for one that was to run once and did.                                 |
| `agent`     | `string`                                           |                                                                              |
| `botId`     | `string \| null`                                   | The Bot it belongs to.                                                       |
| `nextRunAt` | `number \| null`                                   |                                                                              |
| `running`   | `RoutineRunState \| null`                          | How the run under way is: `queued`, `starting`, `running` or `waiting`.      |
| `lastRun`   | `{ state, startedAt, endedAt, sessionId } \| null` | `succeeded`, `failed`, `timed_out`, `cancelled`, `interrupted` or `skipped`. |

### `workspace.artifacts(options?)`

`{ artifacts, nextCursor }`, paged as tasks are, without those in the trash. Each has `id`, `title`, its project, `type` (such as `document`; null for a plain page), `version`, `pages`, `files`, `bytes`, `sessionId`, `createdAt` and `updatedAt`.

### `workspace.agents()`

`{ agents }`, each `{ id, name, harness, state, version, default }`. `state` is `ready`, `needs_sign_in`, `installing`, `not_installed` or `failed`. An agent the user added a second time has its own `id` and the same `harness`. One named after an email address is called by its harness instead.

### `workspace.mcpServers()`

`{ mcpServers }`, each `{ id, name, title, source, version, enabled, agents }`. `source` is `registry`, `manual`, `kettu` or `plugin`, and `agents` is `'all'` or the ids of the agents that get it. These are the servers set up in Kettu, not those in an agent's own configuration.

### `workspace.commands()` and `workspace.roles()`

`{ commands }`, each `{ name, source, plugin }`, and `{ roles }`, each `{ name, title, source, plugin }`. `source` is `user` or `plugin`, and `plugin` is the title of the plugin that brings it. An agent's own slash commands are not among them.

### `workspace.bots()`

`{ bots }`, each `{ id, name, handle, agent, state, unread, working, needsUser, sessionId }`. `state` is `needs_you`, `running`, `paused` or `idle`; `working` and `needsUser` count its requests; `sessionId` is its own chat, null before the first message.

## `workspace.changed`

Name it under `events` in the manifest. It says which lists changed, `{ lists: ['tasks', 'routines'] }`, by the names of the calls, at most once a second and only when something a call shows is different.

```js
let agents = null
kettu.on('workspace.changed', ({ lists }) => {
  if (lists.includes('agents')) agents = null
})
const readyAgents = async () => {
  agents ??= (await kettu.call('workspace.agents')).agents
  return agents.filter((agent) => agent.state === 'ready')
}
```

A command or a role whose file another program changed is not told; Kettu itself sees it the next time it reads them.

## Limits

- Names are cut to 200 characters.
- A page holds at most about 800 KB. It can then have fewer items than `limit`, and `nextCursor` says where it goes on.

## Mistakes to avoid

- Reading all lists again at every `workspace.changed`. Read those in `lists` that the plugin uses.
- Following a task here step by step. `task.stepStarted` and `task.stepEnded` tell each as it happens, with `sessions.summary`.
- Taking `projectName` for an id. Two projects can have one name; `projectKey` is the id.
