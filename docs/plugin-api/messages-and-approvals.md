# Messages and approvals

The moments at which a plugin may step in: a message before it is sent, a turn before it goes to an account, a tool before it runs, and a permission request before the user is asked. Each is a hook, an event whose listener may answer. Starting and steering sessions is on [Steering sessions](./session-control.md).

## How a hook works

Name the event under `events` in the manifest, ask for one of its permissions, and return an answer from the listener. Kettu waits 0.5 seconds for each plugin and no longer. A plugin that is late, throws or answers something Kettu cannot use changes nothing: the message is sent as it was, the turn stays where it was, and the request goes to the user. The first event after Kettu starts also has to load the script within that time, so keep the script small and what it needs in storage, and do not call the network from a hook.

Hooks are asked only about the user's own sessions, never about a Bot's, a Routine's, a workflow's or one Kettu keeps for itself.

## Permissions

| Permission        | Risk    | The user reads                                                                                                                                    | Lets a script                                                                |
| ----------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `prompt.attach`   | caution | Add text to a message before it is sent. What it adds shows on the message.                                                                       | answer `session.beforeSend` with `attach`                                    |
| `prompt.rewrite`  | high    | Rewrite a message you send, or hold it back. The message shows what changed, and you can put your own words back.                                 | answer `session.beforeSend` with `rewrite` or `hold`                         |
| `routing.choose`  | caution | Choose which account answers a message, among the ones you let take over from each other with the same model. What you pick yourself always wins. | answer `session.beforeRoute`                                                 |
| `requests.check`  | caution | Look at an agent's permission request, or a tool it is about to use, and stop it or leave it to you. It can never allow one.                      | answer `session.permissionRequested` and `session.beforeTool` with a refusal |
| `requests.decide` | high    | Approve or deny an agent's requests by rules you set in the plugin. Off until you allow it on the plugin's page; each answer names the plugin.    | also answer `session.permissionRequested` with an approval                   |

## `session.beforeSend`

Before a message the user wrote goes to the agent. Messages of other sessions, of plugins and of Kettu itself are not offered, nor are the agent's own commands, such as `/compact`. One that came over a chat channel can be attached to, but not rewritten or held.

| Field         | Type                               | Meaning                                                                                                             |
| ------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `sessionId`   | `string`                           | The session.                                                                                                        |
| `session`     | `SessionInfo`                      | Only with `sessions.summary`.                                                                                       |
| `text`        | `string`                           | What the user wrote. Only with `prompt.rewrite` or `sessions.content`; for the latter cut after 100,000 characters. |
| `command`     | `string \| null`                   | Only with `prompt.rewrite`: the command the user picked, such as `/review`.                                         |
| `attachments` | `{ kind: string; name: string }[]` | Only with `prompt.rewrite`: what goes with the message, by kind and name.                                           |

| Answer                 | Needs            | What it does                                                                                                                   |
| ---------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `attach: Attachment[]` | `prompt.attach`  | Adds up to 5 texts of 16,000 characters, 32,000 in all, after what the user wrote. The message shows them.                     |
| `rewrite: { text }`    | `prompt.rewrite` | Sends `text` in place of what the user wrote.                                                                                  |
| `hold: { reason }`     | `prompt.rewrite` | Does not send the message. It goes back to the composer with all it carried, and the thread says which plugin held it and why. |

```js
// Writes out the team's short names, and stops a message that holds a key.
kettu.on('session.beforeSend', async ({ text }) => {
  if (/\bsk-[A-Za-z0-9]{20,}/.test(text)) {
    return { hold: { reason: 'It seems to hold an API key.' } }
  }
  const names = (await kettu.call('storage.get', 'names')) ?? {}
  const next = text.replace(/\b[A-Z]{2,5}\b/g, (word) => names[word] ?? word)
  return next === text ? undefined : { rewrite: { text: next } }
})
```

**What a rewrite never touches.** `text` is the user's own words and nothing else. The command they picked, their files and images, and what they added from a session, a page or an artifact stay with the message whatever `text` says, and a plugin sees of them only `command` and `attachments`. A rewrite that would turn the message into a command is ignored.

**Several plugins.** They are asked one after another in the order they were installed, each with the text as the one before left it, and each has the 0.5 seconds to itself. The first that holds the message ends it. Plugins that only attach are asked after them, with the text that will be sent.

**What the user sees.** Under the message: which plugins changed it, their own text with what was taken out and put in, and **Send as I wrote it**, which sends the original again and asks no plugin to change it. Editing the message later starts from the original too.

## `session.beforeRoute`

Before a turn starts, when other accounts may take it. Needs `routing.choose`.

The accounts are only the ones the user lets take over from each other: the same agent signed in to another account, with the same model, while **When the quota runs out** is set to switch agents on that agent’s page in Settings › Agents (or while the legacy backup-account setting is on). With switching off, or with no such account, the hook is not sent. It is not sent either for a turn for which the user picked the agent, the model or a setting, for a session on a model provider, or for a message another session, a plugin or Kettu sent.

| Field        | Type             | Meaning                                                  |
| ------------ | ---------------- | -------------------------------------------------------- |
| `sessionId`  | `string \| null` | Null for a session that is about to start.               |
| `session`    | `SessionInfo`    | Only with `sessions.summary`, and not for a new session. |
| `current`    | `RouteAccount`   | The account the turn would run on.                       |
| `candidates` | `RouteAccount[]` | The ones that may take it.                               |

| Field of an account | Type                 | Meaning                                                                |
| ------------------- | -------------------- | ---------------------------------------------------------------------- |
| `agent`             | `string`             | The agent's id, as `usage.limits.list` names it, such as `codex~work`. |
| `name`              | `string`             | What the user calls it, without an email address.                      |
| `model`             | `string \| null`     | The model it would use.                                                |
| `running`           | `number`             | Sessions with a turn under way on it.                                  |
| `limits`            | `UsageLimitWindow[]` | How full its limits are. Only with `usage.read`.                       |

Answer `{ use, reason }`: the `agent` of one of them, and why, in at most 200 characters. The thread says which plugin sent the turn where, with the reason. Choosing `current` keeps the turn where it is and shows nothing. An unknown account or no reason changes nothing, and the first plugin that answers decides. The session stays on the account it was sent to; moving a conversation costs the new account its tokens, so do not move one without need.

```js
// Sends a turn to the account with the most room, counting the turns already on their way.
const used = ({ limits = [] }) => Math.max(0, ...limits.map((limit) => limit.usedPercent ?? 0))

kettu.on('session.beforeRoute', ({ current, candidates }) => {
  const cost = (account) => used(account) + account.running * 5
  const best = [current, ...candidates].sort((a, b) => cost(a) - cost(b))[0]
  if (cost(current) - cost(best) < 20) return
  return { use: best.agent, reason: `${best.name} has ${100 - used(best)}% left` }
})
```

`running` already counts what runs on an account across all sessions, so most routers need no bookkeeping of their own. One that wants to hold back an amount for a turn it just sent keeps the number in `storage` or in a variable when it answers, and lets it go on `session.turnEnded`:

```js
const held = {}

kettu.on('session.beforeRoute', ({ sessionId, current, candidates }) => {
  const taken = (agent) => Object.values(held).filter((one) => one === agent).length
  const best = [current, ...candidates].sort((a, b) => taken(a.agent) - taken(b.agent))[0]
  if (sessionId) held[sessionId] = best.agent
  if (best !== current) return { use: best.agent, reason: 'Fewer turns are held there' }
})

kettu.on('session.turnEnded', ({ session }) => {
  delete held[session.id]
})
```

## `session.permissionRequested`

An agent asks to use a tool, before Kettu or the user answers. Needs `requests.check` or `requests.decide`.

| Field        | Type                             | Meaning                                                                       |
| ------------ | -------------------------------- | ----------------------------------------------------------------------------- |
| `sessionId`  | `string`                         | The session.                                                                  |
| `session`    | `SessionInfo`                    | Only with `sessions.summary`.                                                 |
| `request`    | `{ tool, kind, command, paths }` | The tool's title, its kind, the command for one that runs one, and the files. |
| `canApprove` | `boolean`                        | Whether an approval of this plugin would count for this request.              |

| Answer              | Needs                                   | What it does                                                              |
| ------------------- | --------------------------------------- | ------------------------------------------------------------------------- |
| `{ deny: reason }`  | either                                  | Refuses. The thread says which plugin and why, in at most 500 characters. |
| `{ allow: 'once' }` | `requests.decide` and the user's switch | Allows this request, and nothing after it.                                |

```js
const SAFE = [/^git (status|diff|log)\b[^;&|<>`$]*$/, /^pnpm (test|lint)$/]

kettu.on('session.permissionRequested', ({ request, canApprove }) => {
  const command = request.command?.trim()
  if (!command) return
  if (/\bgit push\b.*--force\b/.test(command)) return { deny: 'Force pushes are not allowed here.' }
  if (canApprove && SAFE.some((rule) => rule.test(command))) return { allow: 'once' }
})
```

**When an approval counts.** All of these have to hold; otherwise the user is asked as always.

- The user turned on **Approve for me by its rules** on the plugin's page. It is off after an install, and off again after an update that asks for other permissions. A plugin with `requests.decide` alone is not asked while it is off.
- No plugin refuses. Any refusal wins over any approval, whichever comes first.
- Every plugin that was asked answered in time. One that is late might have refused.
- The request may be approved for the user at all. `canApprove` is false for a question, a plan, a sign-in, an MCP server's own form, anything Kettu itself asks to confirm, a command Kettu holds for destructive, what the user's own rules say to always ask about, and anything asked while the session works on a message of someone who may do less than the user.

Every approval is a line in the thread with the plugin's name, which leads to the switch, and is in the plugin's activity.

**Which requests are sent.** Every one an agent raises in a session of the user's, also when Kettu then answers it without asking anyone, as in Full access or for what the user has allowed for the rest of the session. A refusal stops the tool there too. An approval does nothing there, since nobody would have been asked, and leaves no line.

What is never sent is a tool the agent runs without raising a request: what its own settings and rules allow, reading a file in most of them, and in Full access nearly everything, since most agents stop asking there. For those there is `session.beforeTool`. A question, a plan and an MCP server's own form are no requests to use a tool, and what Kettu refuses by itself does not need a plugin's answer.

## `session.beforeTool`

A tool is about to run, whether or not it needs a permission. Needs `requests.check`.

**It works with Claude Code and Pi only.** Those two wait for Kettu before each tool. Every other agent tells Kettu of a tool once it has started it, or only when it asks for a permission, so for them use `session.permissionRequested`. The plugin's page says so to the user. A Pi session that is working when the plugin is turned on is watched from the turn after.

It has the same `sessionId`, `session` and `request` as above.

| Answer             | What it does                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `{ deny: reason }` | The tool does not run. The agent is told why, and the thread says which plugin stopped it.                   |
| `{ ask: reason }`  | The user is asked first with this reason, whatever the session's permission mode. A refusal of another wins. |

```js
// Asks before anything is written outside the project, also in Full access.
kettu.on('session.beforeTool', ({ session, request }) => {
  if (request.kind !== 'edit') return
  const outside = request.paths.find((path) => !path.startsWith(`${session.project}/`))
  if (outside) return { ask: `This writes to ${outside}, outside the project.` }
})
```

It runs for every tool, so decide from what is in the request and answer at once. The example also needs `sessions.summary`, for `session`.

## Common mistakes

- **Calling the network from a hook.** Half a second is over before most answers come. Fetch what you need on `session.started` or `session.turnEnded` and keep it in storage.
- **Taking a hook for a guarantee.** A script that is late or stopped lets the message, the turn or the tool through. A rule that must always hold belongs in the agent's own settings too.
- **Matching the start of a command only.** `git status; rm -rf .` starts with `git status`. Match the whole command, and leave everything with `;`, `&`, `|`, a redirect or a `$` to the user.
- **Returning `allow: true` or `allow: 'always'`.** Only `{ allow: 'once' }` is an approval. There is no answer that approves what comes later.
- **Rewriting what was not asked for.** The user sees every change next to their own words. Change what they turned the plugin on for and return nothing for all other messages.
