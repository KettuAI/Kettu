# Adding extensions

A package can hold MCP servers, skills and slash commands. A script can also add them while it runs, when what to add depends on something only the script knows: a server whose address the user typed into a setting, a skill written from a team's own rules, a command for each saved search.

## What the user agrees to

All five calls need `extensions.register`. It shows in red: an MCP server is a program that runs on the user's computer, and a skill tells their agents what to do.

What the plugin adds is the plugin's, like what its package holds. It shows on the plugin's page, an MCP server with the command it runs. The user picks which agents get each server and skill and can switch it off, and what they picked is kept when you add the item again. It is off while the plugin is off, comes back when the plugin does, and is gone when the plugin is removed.

## `extensions.addMcpServer`

| Field     | For                      | What it is                                                                  |
| --------- | ------------------------ | --------------------------------------------------------------------------- |
| `name`    | every server             | Letters, digits, `.`, `_` and `-`, at most 64                               |
| `type`    | every server             | `stdio`, `streamable-http` or `sse`                                         |
| `command` | `stdio`                  | A program on the user's `PATH`, or a file of the package starting with `./` |
| `args`    | `stdio`, optional        | A list of texts                                                             |
| `env`     | `stdio`, optional        | Variables by name                                                           |
| `url`     | `streamable-http`, `sse` | `https:` to a public address, or `http:` to this computer (from 0.1.99)     |
| `headers` | the same, optional       | Headers by name                                                             |

It is the entry of a package's [`mcp.json`](../plugins.md#portable-mcpjson) with its name beside it, goes through the same check, and `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` in `args` and `env` are filled in the same way.

```js
async function connect() {
  const url = await kettu.call('settings.get', 'server')
  if (!url) return
  await kettu.call('extensions.addMcpServer', {
    name: 'tracker',
    type: 'streamable-http',
    url,
    headers: { Authorization: 'Bearer {{secret:token}}' },
  })
}
kettu.on('settings.changed', connect)
connect()
```

Sessions that start afterwards get the server; one that is running keeps the servers it started with.

### A server that needs a key

A value in `env` or `headers` can name where its key is, alone or after other text such as `Bearer `. Kettu keeps the name and fills in the key only when it starts the server or connects to it.

| Written as         | What it is                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `{{secret:token}}` | The plugin's own [setting](./settings.md) `token`, which has to be of the type `secret`. From Kettu 0.1.99 |
| `${TRACKER_TOKEN}` | The variable `TRACKER_TOKEN` of the user's environment, which the user has to set before Kettu starts      |

Use a `secret` setting for a key the user gives your plugin. A variable is for a key that is not the plugin's own, such as one the user has set for other tools already; tell them which.

With a `secret` setting:

- Until the user has filled it in, no agent gets the server. It shows as waiting for the setting, with a button that opens it.
- When the user changes it, the server restarts or connects again with the new key. The script has nothing to do.
- Only the plugin's own secrets can be named. A server that names a setting `plugin.json` does not declare, or one of another type, is refused with the reason, and so is a secret in `url`, `command`, `args` or `cwd`.
- An update of the plugin that no longer declares the setting as a `secret` drops the server the script added.
- Agents never get the key. They reach such a server through Kettu, also those that otherwise start servers themselves.
- For a header, spaces and line breaks around the key are left out, and a key that no header can carry, such as one of several lines, counts as not filled in.

The same form works in a package's [`mcp.json`](../plugins.md#portable-mcpjson). A Kettu before 0.1.99 sends `{{secret:token}}` as it is written, so say in [`kettu`](../plugins.md#3-manifest-reference-pluginjson) that the plugin needs 0.1.99.

## `extensions.addSkill`

Give the text of its `SKILL.md`, with any other files by their path, or name a folder of the package:

```js
await kettu.call('extensions.addSkill', {
  text: '---\nname: house-style\ndescription: How this team writes code.\n---\nUse tabs.\n',
  files: { 'references/names.md': '# Names\n' },
})
await kettu.call('extensions.addSkill', { folder: './more-skills/release' })
```

The skill goes by the `name` in its frontmatter and needs a `description`. A file that is not text is given as `{ base64 }`. A folder is the way for a skill that is larger than the 1 MB one call can carry.

## `extensions.addCommand`

```js
await kettu.call('extensions.addCommand', {
  name: 'standup',
  text: '---\ndescription: Write my standup note.\n---\nSummarize what I did since yesterday.\n',
})
```

`text` is the whole Markdown file, as in the package's `sh.kettu/commands/`. Commands go to every agent.

## What a skill or command must not have

An agent asks the user before it does what a skill or a command says, and what a script adds cannot change that. A text is refused, with the reason, when it has a field in its frontmatter that lets an agent act without asking, such as `allowed-tools`, `permissionMode` or `hooks`, a command that is run for its output, such as `` !`git status` ``, or a frontmatter that is not plain `key: value` lines. It is the same for [the file calls](./files.md#what-is-never-reachable). The user can add such a one themselves.

A skill or command in the package itself may have such a field. The install card and the plugin's page then list what it allows, and an update that adds to it, or widens it as from `Bash(git:*)` to `Bash(*)`, waits for the user as one with a new permission does. An update that narrows it or leaves it as it is does not. Where Kettu cannot tell, it asks: write the frontmatter as plain `key: value` lines, and name each tool on its own.

## `extensions.remove` and `extensions.list`

`extensions.remove({ kind, name })` takes back something the script added, `kind` being `mcp`, `skill` or `command`. It resolves to false when the plugin added nothing of that name. What the package holds cannot be removed this way.

`extensions.list({ kind })` gives what the plugin added, of one kind or of all.

| Field         | What it holds                                            |
| ------------- | -------------------------------------------------------- |
| `kind`        | `mcp`, `skill` or `command`                              |
| `name`        | Its name                                                 |
| `description` | A skill's or a command's description; empty for a server |
| `type`        | For a server, how it is reached                          |
| `runs`        | For a server, its command line or its URL                |
| `on`          | Whether the user has it on                               |
| `agents`      | `all`, or the ids of the agents the user gives it to     |

## What is refused

- a server, a skill or a command the package's own check would refuse, with the reason;
- a name that the package itself uses for an item of that kind;
- a skill whose name a skill from somewhere else already has, since agents keep only one of a name.

## Mistakes to avoid

- Putting a secret in `args`, `env` or `headers`, such as what `settings.secret` gives. They are kept as plain text in Kettu's settings on this computer. Name the setting as `{{secret:key}}` instead, [as above](#a-server-that-needs-a-key).
- Adding what never changes. Put it in the package: it then shows before the user installs the plugin.
- Removing and adding an item to change it. Add it again under its name; the user's choices stay.
- Forgetting one that is no longer needed. What the script added is still there the next time it runs, so compare with `extensions.list` and remove the rest.
- Updating the plugin to a version without `extensions.register`, without the program a `./` server runs, or without the secret a server names. What no longer fits is dropped with the update.
