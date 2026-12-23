# Models, providers and agents

A script can ask a model one question, add a model provider for the user's agents, and add an agent of its own.

## What the user agrees to

| Permission           | Risk    | What it allows                                                                                                                                     |
| -------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `models.ask`         | caution | Ask the user's models, on their allowance. The usage page counts it under the plugin's name                                                        |
| `providers.register` | high    | Add model providers. What agents send goes to one once the user picks it                                                                           |
| `agents.register`    | high    | Add an agent: a program the plugin chooses, which Kettu starts on the user's computer with the user's access. It is as strong as running a command |

`providers.read` goes with `models.ask` when the script lets the user choose where to ask: `providers.list` gives the ids.

## `models.ask`

One question and its answer, with no tools, no files and no memory of the question before.

```js
async function summarize(text) {
  const answer = await kettu.call('models.ask', {
    system: 'You write one plain sentence.',
    prompt: `What is this about?\n\n${text}`,
  })
  return answer.text
}
```

| Option            | What it is                                                                                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`          | The question. Or give `messages` instead                                                                                                             |
| `messages`        | A conversation of `{ role: 'user' \| 'assistant', content }`, at most 500, the last one the user's                                                   |
| `system`          | What the model is told before it                                                                                                                     |
| `format`          | `json` asks for a JSON value, which the answer has as `json`. The call fails when the model gives anything else                                      |
| `schema`          | With `format: 'json'`, a JSON Schema the model is shown. Kettu does not check the answer against it                                                  |
| `provider`        | An id of `providers.list`, or what `providers.register` gave. Left out, the question goes to the light model the user chose for small tasks          |
| `model`           | A model of `provider`; its default one when left out                                                                                                 |
| `maxTokens`       | How long the answer may get. Only a named `provider` keeps to it                                                                                     |
| `stream` and `id` | Sends the text as it comes in `models.delta` events, `{ id, text }`, with the `id` you give. The light model's text may come as one piece at the end |

The answer is `{ text, json, model, provider, agent, usage, truncated }`. `usage` has `input`, `output`, `cacheRead` and `cacheWrite` in tokens, or is null when they are not known. `truncated` says that the answer stopped at its limit.

```js
async function labels(issue) {
  const { json } = await kettu.call('models.ask', {
    prompt: `Pick labels for this issue.\n\n${issue}`,
    format: 'json',
    schema: {
      type: 'object',
      properties: { labels: { type: 'array', items: { enum: ['bug', 'idea', 'question'] } } },
      required: ['labels'],
    },
  })
  return Array.isArray(json.labels) ? json.labels : []
}
```

At most 4 questions of a plugin run at once and the others wait their turn. A question fails after 5 minutes. Listen for `models.delta` before you ask; the event needs no entry in the manifest.

What a page, a file or a message says goes into the question as data, and a model may still follow it. Check an answer before you act on it.

## `providers.register`

Adds a model provider the user can pick for their agents, listed under Settings › Model providers with "From" and the plugin's name.

No agent uses it by itself: the user turns it on for an agent on that agent's page in Settings › Agents, and its models are in that agent's menu from then on. Until then only `models.ask` reaches it, when your script names it. Say so in your description.

```js
async function addProvider() {
  const { provider } = await kettu.call('providers.register', {
    id: 'main',
    name: 'Example AI',
    protocol: 'chat',
    baseUrl: 'https://api.example.com/v1',
    models: [
      'example-small',
      { id: 'example-large', name: 'Example Large', contextWindow: 200000 },
    ],
    keySetting: 'apiKey',
  })
  return provider
}
```

```json
"settings": [{ "key": "apiKey", "type": "secret", "title": "API key", "required": true }]
```

| Field        | What it is                                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | Your own name for it, at most 48 lowercase letters, digits, `-` and `_`. Keep it the same: sessions remember it                       |
| `name`       | What the user sees                                                                                                                    |
| `protocol`   | `anthropic`, `chat`, `responses` or `gemini`: the API the server speaks. It decides which agents can use the provider                 |
| `baseUrl`    | The API's address up to its version. https on a public host, or an address the user typed into a `url` setting, with `network.custom` |
| `models`     | At least one, each an id or `{ id, name, contextWindow, maxOutputTokens, reasoning }`                                                 |
| `keySetting` | The `key` of the plugin's `secret` setting the API key is in. Left out for a server without one                                       |
| `auth`       | How the key is sent: `bearer` by default, or `x-api-key`                                                                              |

- The key is what the user typed into the setting, and follows it when they change it. No call gives it back once it is with the provider.
- `providers.update({ id, … })` changes the fields you give; `providers.register` with the same `id` replaces them all. Which models the user switched off is kept, and so are the models they added themselves or that Kettu found on the server.
- `providers.unregister(id)` takes it away.
- The provider stays while the plugin is on, also when the script does not run. It goes when the plugin is turned off or removed, and is back when the plugin is turned on again, for the user to turn on for their agents anew. Until then a session that used it says that the plugin is off and that another model can be chosen.
- It never takes the place of a provider the user set up. The user chooses its models and whether it is on; its name, address and key change only through the plugin and its settings, and to be rid of it they turn the plugin off. It is not synced to the user's other computers.

## `agents.register`

Adds an agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com) over its standard input and output. The user picks it for a session like any other.

You choose the program and its arguments, and it runs as the user, so this permission allows as much as running a command does.

```js
async function addAgent() {
  const { available } = await kettu.call('agents.register', {
    id: 'reviewer',
    name: 'Example Reviewer',
    command: 'example-agent',
    args: ['--acp'],
    env: { EXAMPLE_TOKEN: { secret: 'token' }, EXAMPLE_MODE: 'review' },
  })
  if (!available) await kettu.call('status.set', 'Install example-agent first')
}
```

| Field     | What it is                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`      | Your own name for it, at most 24 lowercase letters, digits and `-`. Keep it the same: sessions remember it                                       |
| `name`    | What the user sees, at most 60 characters                                                                                                        |
| `command` | A program's name, looked up as in the user's terminal, or its whole path. No arguments                                                           |
| `args`    | A list of at most 100 texts. They are not read by a shell                                                                                        |
| `env`     | Variables beside the user's own, which come without credentials: a text, or `{ secret }` with the `key` of one of the plugin's `secret` settings |
| `icon`    | An SVG image as text, at most 8,192 characters, that draws shapes only. With `currentColor` it takes the color of the text beside it             |

- `available` is false when the program was not found. The agent is listed anyway, as not installed. Kettu does not install it: say how in your description.
- Registering starts nothing. Kettu starts the program for a session on it, in the session's folder, and before that to read its models and options, as when the user picks it for a new session or opens its page in Settings. The user is asked before it acts as with every agent, as far as the agent asks.
- The program starts in the environment [`process.run`](./processes.md) gives: the user's own, without anything that is or may be a credential. Give it what it needs in `env`.
- A session your script starts on it, with `sessions.start` or a tool, is held to the widest permission mode the user set for the plugin. Kettu cannot rank the modes of an agent of yours, so with Ask, Accept edits or Auto set there, the session gets a mode named `default`, `ask`, `read-only` or `plan`; it does not start when the agent offers none of them and is in another.
- The agent stays while the plugin is on and leaves with it: its program ends, with all it started, also what went on by itself. Its sessions keep their history and say that the plugin is off, and can go on with another agent.
- An older version of Kettu on a phone or in a browser does not list the agent. Its sessions can be read there, and go on with another agent.
- `agents.unregister(id)` takes it away.

## Mistakes to avoid

- **A new `id` on every start.** Each is another provider or agent, and the ones before stay. Use one `id`, and register again when something changes.
- **Asking a model for every keystroke or event.** It spends the user's allowance. Wait until there is something worth asking, and keep the answer.
- **A key in `baseUrl`, `args` or a plain `env` text.** Take it from a `secret` setting.
- **Expecting the user's keys in the environment.** They are taken out. Ask for a key in a `secret` setting and name it in `env`.
- **A path of your own computer in `command`.** Use the program's name.
