# Use and limits

What the user's agents used, in numbers, and how much of each subscription is left. Nothing here says what was asked or answered, and nothing asks a provider for anything: it is what Kettu has stored.

## Permission

`usage.read`, normal risk. The user reads: "See how many tokens your agents used and what that cost by estimate, for each model and project, and how much of each subscription is left. No conversations, email addresses or credentials."

Accounts and this computer are named by keys made with a one-way hash: `accountKey` and `hostId` are the same each time and say nothing by themselves. A project is named by `projectKey`, the same key as in [sessions](./sessions.md#projects-are-named-by-a-key).

## `sessions.usage(id)`

Requires both `usage.read` and `sessions.summary`. Pass a session id as for `sessions.get`. The same sessions are visible. The call reads the latest numbers Kettu has, even after the session closes. It never starts the agent or reads the conversation.

- `context` gives `used` and `size` in tokens. While a fresh count is pending after compaction, `context` is null.
- `tokens` gives session totals and `lastRequest` gives the latest request. Count `input`, `cacheRead` and `cacheWrite` once each for all input. `output` can still be null during a request.
- `speed` gives the composer's `rate` in output tokens per second, its `scope` (turn or latest request), `approx`, `requests`, `tokens` and up to twelve `recent` readings. `last.ms` includes the wait for the first token. `last.generationRate` measures output tokens per second after the first token, or is null when Kettu cannot measure that interval. When `firstToken` is present, divide `firstToken.ms` by `firstToken.requests` for the mean wait.

Missing readings are null. In custom views, `kettu.composer.indicators` tells which indicators the user wants to see.

## `usage.buckets.list(options)`

What was used in each quarter of an hour, by agent, model and project, oldest first.

| Option       | Type               | Meaning                                                                                                  |
| ------------ | ------------------ | -------------------------------------------------------------------------------------------------------- |
| `from`, `to` | `number`           | Required. Times in milliseconds; a quarter hour belongs to the range it starts in, and `to` is left out. |
| `agentId`    | `string`           | One agent, such as `codex` or `codex~work`.                                                              |
| `projectKey` | `string`           | One project, its worktrees included.                                                                     |
| `source`     | `'kettu' \| 'log'` | Only what Kettu recorded, or only what the agents' own logs say. Both when left out.                     |
| `limit`      | `number`           | Rows on a page: 500 when left out, at most 2,000.                                                        |
| `cursor`     | `string`           | The last answer's `nextCursor`, with the other options unchanged. Left out or null: the first page.      |

It gives `{ hostId, buckets, nextCursor }`. A page never ends inside a quarter hour, so it can hold a few rows more than `limit`; read on until `nextCursor` is null.

| Field of a bucket    | Type               | Meaning                                                                                             |
| -------------------- | ------------------ | --------------------------------------------------------------------------------------------------- |
| `quarterMs`          | `number`           | When the quarter hour starts.                                                                       |
| `source`             | `'kettu' \| 'log'` | Where the numbers come from.                                                                        |
| `counted`            | `boolean`          | Kettu's Usage page counts this row. See below.                                                      |
| `agentId`            | `string`           | The agent.                                                                                          |
| `harnessId`          | `string`           | The kind of agent: `codex` for `codex~work`.                                                        |
| `accountKey`         | `string`           | The account the agent is signed in to now. An older row does not keep the account it was made with. |
| `projectKey`         | `string \| null`   | Null for a session without a project, and for what a plugin asked with `models.ask`.                |
| `model`              | `string`           | Empty when the agent did not say.                                                                   |
| `rows`               | `number`           | How many records were added up.                                                                     |
| `turns`              | `number`           | How many of the user's turns.                                                                       |
| `inputTokens`        | `number`           | Input that was neither read from the prompt cache nor written to it.                                |
| `outputTokens`       | `number`           |                                                                                                     |
| `reasoningTokens`    | `number`           | For an agent that reports them on their own; they are then not in `outputTokens`.                   |
| `cacheReadTokens`    | `number`           | Input read from the prompt cache.                                                                   |
| `cacheWriteTokens`   | `number`           | Input written to it.                                                                                |
| `cacheWrite1hTokens` | `number`           | The part of `cacheWriteTokens` kept for an hour.                                                    |
| `estUsd`             | `number \| null`   | At API prices, or what the log says. Null when no price is known: not the same as free.             |

**Count each request once.** A turn run in Kettu can be in both sources: Kettu records it, and the agent writes it to its own log. Add up only the rows with `counted`, which gives what the Usage page shows, or only one `source`.

```js
// How much of the input of the last 7 days came from the prompt cache, by model.
async function cacheShare() {
  const to = Date.now()
  const from = to - 7 * 24 * 60 * 60 * 1000
  const models = new Map()
  let cursor
  do {
    const page = await kettu.call('usage.buckets.list', {
      from,
      to,
      limit: 2000,
      ...(cursor ? { cursor } : {}),
    })
    for (const row of page.buckets) {
      if (!row.counted) continue
      const sum = models.get(row.model) ?? { cached: 0, all: 0 }
      sum.cached += row.cacheReadTokens
      sum.all += row.cacheReadTokens + row.cacheWriteTokens + row.inputTokens
      models.set(row.model, sum)
    }
    cursor = page.nextCursor
  } while (cursor)
  for (const [model, { cached, all }] of models) {
    if (all > 0) console.log(`${model || 'unknown'}: ${Math.round((100 * cached) / all)}% cached`)
  }
}
```

## `usage.limits.list(options?)`

The limits of each account as Kettu read them last: `{ hostId, accounts }`. `{ agentId }` asks for one agent. It never asks the provider, so what it gives is as old as `updatedAt` says; null there means that nothing was read yet.

| Field of an account                    | Meaning                                                                                                                |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `accountKey`, `hostId`                 | The keys above.                                                                                                        |
| `agentId`, `harnessId`, `agentName`    | The agent the account belongs to.                                                                                      |
| `planLabel`, `planTier`, `accountKind` | The plan, such as `Claude Max` and `5x`, and the kind of sign-in. Each may be null.                                    |
| `status`                               | `ok`, `warning`, `reached`, `unavailable` or `unknown`.                                                                |
| `windows`                              | Each limit: `usedPercent`, `remainingPercent`, `resetsAt`, `state`, `updatedAt` and, for one of some models, `models`. |
| `updatedAt`                            | When the account was read last.                                                                                        |

```js
async function showTight() {
  const { accounts } = await kettu.call('usage.limits.list')
  const tight = accounts.filter((account) => account.status !== 'ok' && account.windows.length > 0)
  for (const { agentName, windows } of tight) {
    const least = Math.min(...windows.map((item) => item.remainingPercent ?? 100))
    console.log(`${agentName}: ${least}% left`)
  }
}
```

## A turn's numbers

`session.turnEnded` carries `usage` for a plugin that holds both `sessions.summary` and `usage.read`. It has the fields above for the whole turn, and:

| Field                | Type             | Meaning                                                                          |
| -------------------- | ---------------- | -------------------------------------------------------------------------------- |
| `model`              | `string \| null` | The one that took the most of the turn.                                          |
| `requestCount`       | `number \| null` | How many requests the turn sent to the model.                                    |
| `peakContextTokens`  | `number \| null` | The most input one request had, cached input included: how full the context got. |
| `cacheWrite1hTokens` | `null`           | Not known as a turn ends; the buckets of `source: 'log'` have it.                |

```js
kettu.on('session.turnEnded', ({ session, usage }) => {
  if (!usage || usage.peakContextTokens === null) return
  if (usage.peakContextTokens > 150000) {
    console.warn(`${session.title}: the context holds ${usage.peakContextTokens} tokens`)
  }
})
```

## Mistakes to avoid

- Adding up every row: turns run in Kettu are then counted twice. Look at `counted`.
- Showing `estUsd: null` as $0. Say that the price is not known.
- Reading a year at once and holding every row. A script has 64 MB: add up page by page, and keep sums in `storage`.
