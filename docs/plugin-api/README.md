# Plugin API

What a plugin's script can do with Kettu, one page for each part. [The developer guide](../plugins.md) covers the package, the manifest and the sandbox; [`capabilities.json`](../../packages/plugin-api/capabilities.json) lists every permission, call and event, and [`index.d.ts`](../../packages/plugin-api/index.d.ts) has their types.

Each page says which permission it needs and what the user sees before agreeing to it, then every call and event with an example that runs as written.

A script asks for something with `await kettu.call(name, ...args)`, which rejects with an error that says why when it cannot be done, and hears of something with `kettu.on(name, listener)`. A call without its permission is refused with the name of the permission. A script runs from top to bottom once, when something wakes it, and has no `await` outside a function: ask from a listener or from a function a listener calls.

| Page                               | What it covers                                                                                                      | Permissions                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| [Reading sessions](./sessions.md)  | Sessions and what they do now, conversations, their tool calls and output, and how a plugin is told of a project    | `sessions.summary`, `sessions.content`, `projects.paths` |
| [What Kettu holds](./workspace.md) | Projects, tasks, workflows, Routines, artifacts, agents, MCP servers, commands, roles and Bots                      | `workspace.read`                                         |
| [Views](./views.md)                | What a plugin shows: lists, details, forms, and pages of figures, charts, tables and forms                          | None; `sessions.summary` for the session beside it       |
| [Custom views](./custom-views.md)  | Pages of the plugin's own HTML, CSS and JavaScript in a frame without a network, and their messages with the script | None; `sessions.summary` for the session beside it       |
| [Use and limits](./usage.md)       | Tokens and cost by quarter hour, what a turn took, and what is left of a subscription                               | `usage.read`                                             |
| [Slots](./slots.md)                | A plugin's places in the interface: pages, cards, buttons, menu items, status lines, previews, exports, search      | None; `sessions.summary` adds the session                |
| [The interface](./interface.md)    | Notices, badges, items, and opening a view, a session or an artifact                                                | None                                                     |
