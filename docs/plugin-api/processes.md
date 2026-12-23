# Programs

Run a command and read what it printed, or keep a program going and talk to it: a linter, a build, a language server.

## Permission

| Permission    | Risk | The user reads                                                                                                                                                      |
| ------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `process.run` | high | Run any program or command on this computer. It can then do anything you can, including reading files that hold your sign-ins, and Kettu sees only what it started. |

That text is meant as it is written. Kettu shuts nothing away from a program: the files [the file calls](./files.md) never reach are open to it, and it has the user's own access to change what they do not. Ask for this permission only when no other call does what the plugin needs. To read a repository use [`git.*`](./git.md), to read files `files.*`, to reach a service `network.*`; the user can judge those.

The user agrees once, when they install the plugin. Nothing asks again for each command. The plugin's page lists each command line it ran, with what looks like a secret masked, and never what went in or came out.

## What to run

`process.run` and `process.start` take the same options:

| Option                | Type                     | Meaning                                                                                                                                            |
| --------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`             | `string`                 | A program a terminal finds, such as `npm`, or its path. With `shell`, a whole line.                                                                |
| `args`                | `string[]`               | One entry for each argument, passed on as it is. Nothing has to be quoted.                                                                         |
| `project` / `session` | `string`                 | Run in this project or session, named as for [the file calls](./files.md#where-a-path-starts).                                                     |
| `cwd`                 | `string`                 | A folder below the project or session, or an absolute path. Left out: the project or session, or with neither a folder that is only this plugin's. |
| `env`                 | `Record<string, string>` | Variables on top of the user's.                                                                                                                    |
| `shell`               | `boolean`                | Let a shell read the line in `command`, for pipes, `&&` and `*`: `/bin/sh` on macOS and Linux, `cmd.exe` on Windows. `args` is then not taken.     |

**No shell unless you ask.** With `shell: true` a file name with a space or a `;` in it becomes part of the command. Never put something you did not write, such as a branch name or a title, into such a line: pass it in `args`.

**The environment** is the one the user's terminal has: `PATH`, `HOME`, the language and the rest. Every variable that is or may be a credential is taken out, whether of Kettu, an agent, a model provider or another tool: names with `TOKEN`, `SECRET`, `PASSWORD`, `API_KEY` and the like, and values that look like a key. A program that needs one gets it from your plugin, best from a setting of the type `secret`, in `env`.

**On Windows** `npm`, `npx` and other commands that are `.cmd` files are found and run without `shell`.

## Calls

### `process.run(options)`

Needs `process.run`. Runs a program to its end. Beside the options above:

| Option      | Type     | Meaning                                                                               |
| ----------- | -------- | ------------------------------------------------------------------------------------- |
| `input`     | `string` | What the program reads from its input, which then ends. Left out: the input is empty. |
| `timeoutMs` | `number` | When to end it: 60,000 when left out, at most 600,000.                                |

| Field                    | Type             | Meaning                                                             |
| ------------------------ | ---------------- | ------------------------------------------------------------------- |
| `exitCode`               | `number \| null` | Null when a signal ended it.                                        |
| `signal`                 | `string \| null` | Such as `SIGTERM`.                                                  |
| `timedOut`               | `boolean`        | It took longer than `timeoutMs`, and was ended with all it started. |
| `stdout`, `stderr`       | `string`         | The end of each, at most 262,144 characters.                        |
| `stdoutCut`, `stderrCut` | `number`         | How many characters were left out of its start.                     |
| `durationMs`             | `number`         |                                                                     |

A program that ran and failed is an answer, with its `exitCode`. The call rejects only when there is no such program or folder, or the plugin stopped.

```js
async function lint(project) {
  const run = await kettu.call('process.run', {
    project,
    command: 'npx',
    args: ['eslint', '--format', 'json', '.'],
    timeoutMs: 300000,
  })
  if (run.timedOut) throw new Error('The linter took longer than five minutes')
  if (run.stdoutCut > 0) throw new Error('The report is too long: lint a folder at a time')
  return JSON.parse(run.stdout)
}
```

### `process.start(options)`

Needs `process.run`. Starts a program that goes on, and gives `{ id, pid }`. Its output and its end come as events.

### `process.write(options)`

Needs `process.run`. Sends input to a program that was started: `{ id, text }` or `{ id, base64 }`, with `end: true` to say that no more comes, also alone. It rejects while more than 4 MB wait for the program to read them.

### `process.kill({ id, signal? })`

Needs `process.run`. Sends `SIGTERM` when `signal` is left out, or `SIGINT`, `SIGHUP` or `SIGKILL`, to the program and what it started. A program may take its time over it, so wait for `process.exit`. On Windows each of them ends it at once.

### `process.list()`

Needs `process.run`. The programs of `process.start` that still run: `{ id, pid, command, startedAt }[]`, the command line with secrets masked.

## Events

Sent to the plugin that started the program, while its script is loaded. They are not named under `events` in the manifest.

| Event            | Payload                                      | When                                                                                       |
| ---------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `process.output` | `{ id, stream: 'stdout' \| 'stderr', text }` | It wrote something. What comes within a moment is one event, of at most 65,536 characters. |
| `process.exit`   | `{ id, exitCode: number \| null, signal }`   | It ended, after all its output was sent.                                                   |

Nothing of the output is lost: a program that writes faster than the script listens is made to wait. An event can end in the middle of a line.

```js
let server = null
let unread = ''

async function start(project) {
  if (server) return
  server = await kettu.call('process.start', { project, command: 'npm', args: ['run', 'dev'] })
}

kettu.on('process.output', async ({ id, text }) => {
  if (id !== server?.id) return
  const lines = (unread + text).split('\n')
  unread = lines.pop()
  const address = lines.join('\n').match(/https?:\/\/localhost:\d+/)
  if (address) await kettu.call('status.set', `Running at ${address[0]}`)
})

kettu.on('process.exit', async ({ id, exitCode }) => {
  if (id !== server?.id) return
  server = null
  await kettu.call('status.set', exitCode === 0 ? null : 'The dev server stopped')
})
```

## When a program ends

- **With the plugin.** Turned off, updated, removed, crashed, or Kettu quits: everything it started ends, first asked and then killed after about two seconds. That holds for what those programs started, also when it moved to the background or into a session of its own; [Limits](#limits) names what is not found.
- **With its parent.** When a program exits, what it left running beside itself is ended. Only something that detached itself, such as an app opened with `open`, goes on, until the plugin stops.

A script that is loaded again starts with no programs. Start what you need when it loads.

## Limits

- `process.run` keeps the last 262,144 characters of each stream. For more, write to a file, or use `process.start` and read as it comes.
- There is no terminal behind a program: one that asks for a password or draws on the screen does not work.
- Output is given as text, read as UTF-8 and on Windows also by the system's own encoding. Let a program write anything else to a file.
- On Windows, what a program left running after it exited itself is not found when the plugin stops. On macOS that is so for a program of macOS itself, such as `/bin/sleep`, that Node.js or Python started detached before it exited. Do not leave anything like that behind.
- On macOS and Linux a program starts with one more open file, number 3, by which Kettu finds it and what it starts again. Leave it alone.

## Mistakes to avoid

- `shell: true` for a plain command. It adds a way to go wrong and works differently on Windows.
- Taking an `exitCode` other than 0 for an error of the call, or not looking at it at all.
- Waiting for a server with `process.run`. It ends at the timeout; use `process.start`.
- Putting a token in `args`. Every program of the user's can see the arguments of another; use `env` or `input`.
- Expecting the user's keys in the environment, such as `GITHUB_TOKEN`. They are taken out: ask for the key in a setting.
