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
| `url`     | `streamable-http`, `sse` | `https:`, or `http:` to this computer                                       |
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
    headers: { Authorization: 'Bearer ${TRACKER_TOKEN}' },
  })
}
kettu.on('settings.changed', connect)
connect()
```

`${TRACKER_TOKEN}` is a variable of the user's environment. Kettu keeps only its name and fills it in when it connects, so tell the user which variable to set.

Sessions that start afterwards get the server; one that is running keeps the servers it started with.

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

- Putting a secret in `args`, `env` or `headers`, such as what `settings.secret` gives. They are kept as plain text in Kettu's settings on this computer. Name a variable of the user's environment instead, as above.
- Adding what never changes. Put it in the package: it then shows before the user installs the plugin.
- Removing and adding an item to change it. Add it again under its name; the user's choices stay.
- Forgetting one that is no longer needed. What the script added is still there the next time it runs, so compare with `extensions.list` and remove the rest.
- Updating the plugin to a version without `extensions.register`, or without the program a `./` server runs. What no longer fits is dropped with the update.
