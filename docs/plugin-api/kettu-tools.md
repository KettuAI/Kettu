# Kettu's own tools

An agent in Kettu can open a terminal, drive the browser or a phone, keep an artifact, change a setting, set up a Routine and more, through tools Kettu gives it. A plugin's script calls the same ones: the same names, the same descriptions, the same arguments, the same answers.

```js
const { tools } = await kettu.call('tools.list')
const answer = await kettu.call('tools.call', 'list_routines', {})
```

## What the user agrees to

Every tool is under one permission, listed [below](#every-tool). The user agrees to it when they install the plugin, and that takes the place of the card an agent's session would show: a plugin with `ssh` runs a command on a server without another question. So ask only for what your plugin is about. All of them but `artifacts` show in red on the consent.

What the plugin did stays visible. The plugin's page lists each tool it used and what it was used on, never what it said or got; an artifact, a Routine, a memory or a session names the plugin as the one that made or changed it. A deleted artifact goes to Recently deleted, as an agent's does.

## `tools.list`

Gives `{ tools }`, the tools this plugin may call right now: those under its permissions, less the ones the user turned off in Settings and the ones this computer has nothing for, such as `computer_*` while computer use is off. Ask for it when the plugin runs rather than keeping it, since it changes.

| Field          | What it holds                                                                   |
| -------------- | ------------------------------------------------------------------------------- |
| `name`         | What `tools.call` takes                                                         |
| `title`        | A short name for people                                                         |
| `description`  | What the tool does and how to use it, as agents read it                         |
| `inputSchema`  | JSON Schema of its arguments                                                    |
| `group`        | The part of Kettu it belongs to, such as `terminal`                             |
| `permission`   | The permission it is under                                                      |
| `readOnly`     | It changes nothing                                                              |
| `needsSession` | It shows something in a session, so it runs only in a call that names a session |

## `tools.call`

`kettu.call('tools.call', name, input, options)` runs a tool and resolves once it ends.

| Option    | What it does                                                                                                                 |
| --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `project` | The project the tool works in: the folder of a project in Kettu, or its `projectKey`                                         |
| `asChild` | With `start_session`, `true` nests under an unarchived top-level user `session` (calling, started, or `sessions.control`)    |
| `session` | The session whose agent called your plugin's tool, while that call runs; see [Working for a session](#working-for-a-session) |

| Answer   | What it holds                                                         |
| -------- | --------------------------------------------------------------------- |
| `text`   | What the tool said, as an agent reads it                              |
| `data`   | The same as data, from a tool that gives it; otherwise null           |
| `failed` | The tool ran and could not do what it was asked; `text` says why      |
| `parts`  | What was too large to come along, each `{ id, kind, mimeType, size }` |

Start a build in a project and wait for it to end:

```js
async function build(project) {
  const run = { command: 'pnpm build', name: 'Build' }
  const started = await kettu.call('tools.call', 'terminal_run', run, {
    project,
  })
  if (started.failed) throw new Error(started.text)
  const { id: terminalId } = started.data.terminal
  for (;;) {
    const waited = await kettu.call('tools.call', 'terminal_wait', {
      terminalId,
    })
    if (waited.failed) throw new Error(waited.text)
    const { reason, output } = waited.data
    if (reason === 'ended' || reason === 'exited') return output
  }
}
```

Without a `project` a tool works in none. One that cannot, such as a terminal, says so in its answer.

A call rejects, and nothing runs, when the tool does not exist, is closed to plugins, is turned off, or needs a permission the plugin does not have. Some arguments need more than the tool's own permission:

- a `source` file of `create_artifact`, `create_artifact_from_type` or `update_artifact` needs `files.read`, and is in the folder the call works in;
- `browser_upload_file` needs `files.read` and `files.anywhere`, since a web page gets the file;
- the `readRoots` of a Routine need `files.read`, and `files.anywhere` as well outside the user's projects;
- an SSH server in a Bot's `grants` needs `ssh`;
- `install_extension` and `switch_extension` take skills and themes only, and no tool changes a plugin's settings or switches what a plugin brought. What plugins may do is for the user to change;
- `install_extension` takes a skill only by its Marketplace `id`, and none that Kettu asks the user about first: one of a publisher Kettu does not vouch for, or one with `allowed-tools`. [`extensions.addSkill`](./extensions.md) adds one of your own.

A tool finds such a file as [the file calls](./files.md#what-is-never-reachable) do, so what is closed to them is closed here too, such as Kettu's own data and where keys and sign-ins are. A folder that is read as a whole must not have one of these in it.

### What stays the user's to decide

A plugin asks nobody before it acts, so what keeps the user safe is closed to it, whatever its permissions are:

- **Settings.** `change_settings` refuses the ones that decide who reaches this computer (Remote and other hosts), what Kettu asks the user about (Strict permissions, passwords, browser sites and links, computer use), what plugins may do, and where updates come from. `find_settings` still lists them, with `change: 'no'` and the reason.
- **How far it goes.** The next section.

A call that asks for one of these changes nothing, not even the rest of what it asks for: it rejects or comes back `failed`, and says why. Take the user to the row with `open_settings` in a [call for a session](#working-for-a-session), or tell them where it is.

### How far it goes

The user sets the **widest permission mode** on your plugin's page: by default the mode their own new sessions start in, and otherwise Ask, Accept edits, Auto or Full access. It is one setting for the calls and for the tools, so `start_session` does what [`sessions.start`](./session-control.md) does. `sessions.limits` says what it is.

- **Sessions.** `start_session` narrows a wider `mode` and says so. `switch_session_agent` refuses one, unless the session worked as freely before. The two limits on how many sessions a plugin starts count `start_session` as well. On another computer of the user's, a session goes past Auto only when the user picked Full access for the plugin.
- **Routines.** `create_routine` and `update_routine` take a `permissionMode` up to that mode. Without one, the `scope` counts: `edit` as Accept edits, `commands` as Auto. Of a Routine that goes further already, a plugin changes only its name, when it runs and whether it is on, unless it narrows the Routine in the same call.
- **Bots.** A Bot that may do more than read in a project, a folder or on a computer works in Full access there, so a plugin gives a grant above `read` only where the user picked Full access for it. Of a Bot that has one, or a chat in Full access, any other plugin changes only the name, the handle, the picture, where its work shows and the grants, which it can narrow and not widen. A job you hand to a Bot is held to the same mode.
- **The start mode of an agent.** `change_settings` sets it up to that mode, and never past Auto, since the user's own sessions start in it. So a plugin that follows the user's own mode can lower it and not raise it.

When a setting sends the user's data somewhere, such as a proxy or a memory provider, your plugin's page names where.

## `tools.read`

One value that crosses to a script is at most 1 MB, so a screenshot or a very long answer waits in `parts`. Read it piece by piece: `next` is where to go on, and null at the end.

```js
async function screenshot() {
  const { parts, text } = await kettu.call('tools.call', 'browser_take_screenshot', {})
  const image = parts.find((part) => part.kind === 'image')
  if (!image) throw new Error(text)
  let base64 = ''
  for (let offset = 0; offset !== null;) {
    const piece = await kettu.call('tools.read', image.id, { offset })
    base64 += piece.data
    offset = piece.next
  }
  return { mimeType: image.mimeType, base64 }
}
```

A piece is at most 600,000 bytes of an image or audio, or 150,000 characters of a text. For an image, `offset` and `length` are multiples of three, so the base64 of the pieces joins as above. A part waits for 10 minutes.

## Working for a session

A script is not a session, so a tool that shows a card or asks something in one has nowhere to do it. When an agent calls a [tool of your plugin](../plugins.md#exporting-agent-tools-tools-permission), the function gets that session as its second argument. Name it, and Kettu's tool works in the session's folder, and may show something there:

```js
exports.check = async ({ url }, { session }) => {
  const page = await kettu.call('tools.call', 'browser_navigate', { url }, { session })
  if (page.failed) {
    const card = {
      kind: 'failed',
      title: `${url} did not open`,
      context: page.text,
    }
    await kettu.call('tools.call', 'post_inbox', card, { session })
  }
  return page.text
}
```

The session can be named until the function returns, not from a timer or an event later, and no other session can. With `start_session` and `asChild: true`, `session` may also name a session your plugin started, or (with `sessions.control`) one in the sidebar; in all three cases it must be an unarchived top-level user session on the same host and in the same project.

What your plugin does for such a call goes no further than the session that made it. When that session may do less than the user lets your plugin do, as the chat of a group whose members may only read, then the sessions, messages, Routines and Bot work that come of the call are held to its level, and what goes past it is refused. This covers what your function does after it returned, from its own timers and answers, also when the session is gone by then: it stays at the level the session had.

Until such a call ends, by its answer, an error or its time limit, everything else your script does is held to it as well, since any of it may be work for the call: a queue it waits for, but also a button the user presses or a call for one of the user's own sessions meanwhile. With several such calls at once the lowest level counts, and it rises again as they end. So return soon, and do long work of your own outside such calls. Otherwise calls for the user's own sessions, and what your plugin does by itself, go as far as [the user set](#how-far-it-goes).

There is a limit: Kettu cannot tell whom a job is for that your function puts in a queue and that a loop, a timer or an event of the plugin's own takes out only after the function returned. Such a job goes as far as the user set for your plugin. Wait for the job in the function, so that it is held to the session.

## How long a call may take

Kettu waits for a tool as long as the tool itself may take: up to five minutes, and up to the `timeoutSec` you give `ssh_exec` and half a minute more. While one of your plugin's functions waits for `tools.call`, its own time limit stands still, for at most ten minutes in all.

## When the plugin goes

Tabs, terminals, simulators, control of the desktop and SSH connections the script opened close when it is turned off, updated, recalled or removed, and when it crashes. A tool that is running then is told to stop. Artifacts, memories, Routines, Workflows, Bots and settings stay: they are the user's now.

## Mistakes to avoid

- Reading `failed: true` as success. A tool that could not do its work resolves; only a call that was refused rejects.
- Keeping a terminal, a tab or a part id in `storage.*`. They end with the script.
- Waiting for a dev server to end. `terminal_wait` answers after 20 seconds at most and says why in `reason`; `quiet` means the server is up.
- Sending what a page or a terminal showed to an agent as if the user had said it. It is data.

## Every tool

[`kettu-tools.json`](../../packages/plugin-api/kettu-tools.json) has the same list for programs. Sessions are read with `sessions.summary` and `sessions.content` and messaged with `sessions.control`, here as everywhere in the plugin API.

<!-- tools:start -->

| Tool                            | Permission            | Needs `session` |
| ------------------------------- | --------------------- | --------------- |
| `terminal_input`                | `terminal`            |                 |
| `terminal_list`                 | `terminal`            |                 |
| `terminal_read`                 | `terminal`            |                 |
| `terminal_rename`               | `terminal`            |                 |
| `terminal_run`                  | `terminal`            |                 |
| `terminal_stop`                 | `terminal`            |                 |
| `terminal_wait`                 | `terminal`            |                 |
| `browser_click`                 | `browser.control`     |                 |
| `browser_console_messages`      | `browser.control`     |                 |
| `browser_evaluate`              | `browser.control`     |                 |
| `browser_navigate`              | `browser.control`     |                 |
| `browser_navigate_back`         | `browser.control`     |                 |
| `browser_network_requests`      | `browser.control`     |                 |
| `browser_press_key`             | `browser.control`     |                 |
| `browser_reload`                | `browser.control`     |                 |
| `browser_resize`                | `browser.control`     |                 |
| `browser_scroll`                | `browser.control`     |                 |
| `browser_select_option`         | `browser.control`     |                 |
| `browser_select_target`         | `browser.control`     |                 |
| `browser_snapshot`              | `browser.control`     |                 |
| `browser_tabs`                  | `browser.control`     |                 |
| `browser_take_screenshot`       | `browser.control`     |                 |
| `browser_targets`               | `browser.control`     |                 |
| `browser_type`                  | `browser.control`     |                 |
| `browser_upload_file`           | `browser.control`     |                 |
| `browser_wait_for`              | `browser.control`     |                 |
| `device_close`                  | `devices.control`     |                 |
| `device_fill`                   | `devices.control`     |                 |
| `device_install_app`            | `devices.control`     |                 |
| `device_launch_app`             | `devices.control`     |                 |
| `device_list`                   | `devices.control`     |                 |
| `device_logs`                   | `devices.control`     |                 |
| `device_open`                   | `devices.control`     |                 |
| `device_open_url`               | `devices.control`     |                 |
| `device_press_button`           | `devices.control`     |                 |
| `device_rotate`                 | `devices.control`     |                 |
| `device_screenshot`             | `devices.control`     |                 |
| `device_scroll`                 | `devices.control`     |                 |
| `device_set_appearance`         | `devices.control`     |                 |
| `device_set_location`           | `devices.control`     |                 |
| `device_set_permission`         | `devices.control`     |                 |
| `device_snapshot`               | `devices.control`     |                 |
| `device_swipe`                  | `devices.control`     |                 |
| `device_tap`                    | `devices.control`     |                 |
| `device_terminate_app`          | `devices.control`     |                 |
| `device_type`                   | `devices.control`     |                 |
| `computer_click`                | `computer.control`    |                 |
| `computer_drag`                 | `computer.control`    |                 |
| `computer_get_window_state`     | `computer.control`    |                 |
| `computer_hotkey`               | `computer.control`    |                 |
| `computer_invoke_menu`          | `computer.control`    |                 |
| `computer_list_apps`            | `computer.control`    |                 |
| `computer_list_windows`         | `computer.control`    |                 |
| `computer_press_key`            | `computer.control`    |                 |
| `computer_screen_act`           | `computer.control`    |                 |
| `computer_screen_snapshot`      | `computer.control`    |                 |
| `computer_scroll`               | `computer.control`    |                 |
| `computer_type_text`            | `computer.control`    |                 |
| `create_artifact`               | `artifacts`           |                 |
| `create_artifact_from_type`     | `artifacts`           |                 |
| `delete_artifact`               | `artifacts`           |                 |
| `list_artifact_types`           | `artifacts`           |                 |
| `list_artifact_versions`        | `artifacts`           |                 |
| `list_artifacts`                | `artifacts`           |                 |
| `read_artifact`                 | `artifacts`           |                 |
| `read_artifact_data`            | `artifacts`           |                 |
| `read_artifact_type`            | `artifacts`           |                 |
| `read_comments`                 | `artifacts`           |                 |
| `reply_comment`                 | `artifacts`           |                 |
| `resolve_comment`               | `artifacts`           |                 |
| `restore_artifact_version`      | `artifacts`           |                 |
| `update_artifact`               | `artifacts`           |                 |
| `write_artifact_data`           | `artifacts`           |                 |
| `forget_memory`                 | `memory`              |                 |
| `list_memories`                 | `memory`              |                 |
| `read_memory`                   | `memory`              |                 |
| `remember`                      | `memory`              |                 |
| `update_memory`                 | `memory`              |                 |
| `create_routine`                | `automation`          |                 |
| `create_workflow`               | `automation`          |                 |
| `delete_routine`                | `automation`          |                 |
| `get_task`                      | `automation`          |                 |
| `get_workflow`                  | `automation`          |                 |
| `list_routines`                 | `automation`          |                 |
| `list_tasks`                    | `automation`          |                 |
| `list_workflows`                | `automation`          |                 |
| `run_routine`                   | `automation`          |                 |
| `update_routine`                | `automation`          |                 |
| `create_bot`                    | `bots.manage`         |                 |
| `delete_bot`                    | `bots.manage`         |                 |
| `get_bot`                       | `bots.manage`         |                 |
| `handoff_to_bot`                | `bots.manage`         |                 |
| `list_bots`                     | `bots.manage`         |                 |
| `read_bot_work`                 | `bots.manage`         |                 |
| `update_bot`                    | `bots.manage`         |                 |
| `ssh_exec`                      | `ssh`                 |                 |
| `ssh_forward_port`              | `ssh`                 |                 |
| `ssh_list_ports`                | `ssh`                 |                 |
| `ssh_list_servers`              | `ssh`                 |                 |
| `ssh_read_file`                 | `ssh`                 |                 |
| `ssh_stop_forward`              | `ssh`                 |                 |
| `change_settings`               | `settings.write`      |                 |
| `find_settings`                 | `settings.write`      |                 |
| `open_settings`                 | `settings.write`      | yes             |
| `check_mcp_server`              | `extensions.register` |                 |
| `install_extension`             | `extensions.register` |                 |
| `list_extensions`               | `extensions.register` |                 |
| `list_mcp_servers`              | `extensions.register` |                 |
| `read_mcp_server`               | `extensions.register` |                 |
| `search_marketplace`            | `extensions.register` |                 |
| `switch_extension`              | `extensions.register` |                 |
| `switch_mcp_servers`            | `extensions.register` |                 |
| `list_agents`                   | `sessions.start`      |                 |
| `list_targets`                  | `sessions.start`      |                 |
| `start_session`                 | `sessions.start`      |                 |
| `archive_completed_subsessions` | `sessions.control`    |                 |
| `archive_session`               | `sessions.control`    |                 |
| `mark_session_read`             | `sessions.control`    |                 |
| `rename_session`                | `sessions.control`    |                 |
| `send_message`                  | `sessions.control`    |                 |
| `stop_session`                  | `sessions.control`    |                 |
| `switch_session_agent`          | `sessions.control`    |                 |
| `unarchive_session`             | `sessions.control`    |                 |
| `list_sessions`                 | `sessions.summary`    |                 |
| `get_session`                   | `sessions.content`    |                 |
| `read_session_history`          | `sessions.content`    |                 |
| `post_inbox`                    | `tools`               | yes             |
| `render_ui`                     | `tools`               | yes             |
| `request_decision`              | `tools`               | yes             |
| `save_card`                     | `tools`               | yes             |

| Closed to plugins            | Since                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| `add_mcp_server`             | what it adds would stay after the plugin is gone; use `extensions.addMcpServer`    |
| `answer_work_request`        | it only does something for the agent of a session, in its own turn or conversation |
| `attach_reply_files`         | it only does something for the agent of a session, in its own turn or conversation |
| `browser_ask_user`           | it only does something for the agent of a session, in its own turn or conversation |
| `check_plugin`               | a plugin does not change what plugins may do                                       |
| `create_plugin`              | a plugin does not change what plugins may do                                       |
| `escalate_work_request`      | it only does something for the agent of a session, in its own turn or conversation |
| `link_issue`                 | it only does something for the agent of a session, in its own turn or conversation |
| `link_pull_request`          | it only does something for the agent of a session, in its own turn or conversation |
| `list_bot_channel_targets`   | it only does something for the agent of a session, in its own turn or conversation |
| `list_skills`                | it only does something for the agent of a session, in its own turn or conversation |
| `manage_task`                | it only does something for the agent of a session, in its own turn or conversation |
| `marketplace_check`          | it publishes or reports something under the user’s own name                        |
| `marketplace_convert`        | it publishes or reports something under the user’s own name                        |
| `marketplace_delete`         | it publishes or reports something under the user’s own name                        |
| `marketplace_mine`           | it publishes or reports something under the user’s own name                        |
| `marketplace_publish`        | it publishes or reports something under the user’s own name                        |
| `marketplace_unlist`         | it publishes or reports something under the user’s own name                        |
| `open_bot_chat`              | it only does something for the agent of a session, in its own turn or conversation |
| `pick_step_agents`           | it only does something for the agent of a session, in its own turn or conversation |
| `read_kettu_guide`           | it only does something for the agent of a session, in its own turn or conversation |
| `read_skill`                 | it only does something for the agent of a session, in its own turn or conversation |
| `register_project`           | it only does something for the agent of a session, in its own turn or conversation |
| `reload_plugin`              | a plugin does not change what plugins may do                                       |
| `report_delivery`            | it only does something for the agent of a session, in its own turn or conversation |
| `report_problem`             | it publishes or reports something under the user’s own name                        |
| `report_step`                | it only does something for the agent of a session, in its own turn or conversation |
| `request_bot_target_access`  | it only does something for the agent of a session, in its own turn or conversation |
| `request_file_access`        | it is the user’s own answer to whether something may happen                        |
| `revoke_workflow_suggestion` | it only does something for the agent of a session, in its own turn or conversation |
| `send_bot_channel_message`   | it only does something for the agent of a session, in its own turn or conversation |
| `set_plan`                   | it only does something for the agent of a session, in its own turn or conversation |
| `set_session_visibility`     | it only does something for the agent of a session, in its own turn or conversation |
| `ssh_request_access`         | it is the user’s own answer to whether something may happen                        |
| `suggest_next_message`       | it only does something for the agent of a session, in its own turn or conversation |
| `suggest_workflow`           | it only does something for the agent of a session, in its own turn or conversation |
| `unlink_issue`               | it only does something for the agent of a session, in its own turn or conversation |
| `unlink_pull_request`        | it only does something for the agent of a session, in its own turn or conversation |
| `unregister_project`         | it only does something for the agent of a session, in its own turn or conversation |

<!-- tools:end -->
