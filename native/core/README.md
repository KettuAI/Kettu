# kettu-core

A small Go program that does background work of Kettu's hosts in a process of its own. For now it reads the agents' usage logs and keeps the usage database, in place of the usage worker in `src/agent-host/usage`, it lists the files of projects and watches their folders, in place of `FilesService.list` and `FilesWatches` in `src/agent-host`, it keeps the conversations and all else in `threads.db`, in place of the thread worker in `src/agent-host/threads`, and it keeps the index that conversations are searched in, in place of `src/agent-host/search`. A second one of its processes runs the terminals, in place of `src/terminal-host`. It ships with the app and the daemon, switched off: only `KETTU_CORE=1` in their environment turns it on. `pnpm dev` builds it where Go is installed and uses it, and `KETTU_CORE=0` turns it off there.

```sh
pnpm build:core            # out/helpers/kettu-core; needs Go
pnpm dev                   # an app that uses it
KETTU_CORE=0 pnpm dev      # one that does not, as users have it
pnpm test:core             # the tests of these parts, run against it
```

## How it fits in

The host starts it with the first service it needs (`src/agent-host/core/program.ts`) and talks to it over its standard streams, one JSON object per line, each with the service it belongs to: `usage` takes the messages of the usage worker (`src/agent-host/usage/protocol.ts`), `files` those in `src/agent-host/files/core-files.ts`, `threads:<n>`, one for each connection, those of the thread worker (`src/agent-host/threads/protocol.ts`), `search` those in `src/agent-host/search/core-search.ts`. A service begins with `open` and ends with `end`; the program ends when its input does. When it does not start or stops on its own, the host does all of its work until it starts again.

What the program tells the host goes through `pipe.Stdout`. A pipe of Windows at times takes nothing without reporting a failure, and an answer lost that way would leave the host waiting for ever.

| Folder                    | What it holds                                                             |
| ------------------------- | ------------------------------------------------------------------------- |
| `internal/pipe`           | The messages                                                              |
| `internal/js`             | JSON, text and dates by JavaScript's rules, which the logs are written by |
| `internal/sqlite`         | One connection to a database, with its statements kept ready              |
| `internal/files`          | The lists of projects' files, and when they change                        |
| `internal/files/watch`    | Changes in a folder, as each system tells them                            |
| `internal/search`         | The index of conversations, and what it takes to keep it current          |
| `internal/threads`        | Reads conversations, and the text of each entry that a search finds       |
| `internal/store`          | The thread database: conversations, artifacts, runs of Routines and tasks |
| `internal/store/serve`    | Requests to it                                                            |
| `internal/fold`           | Text without case and accents, as `src/shared/search-fold.ts` makes it    |
| `internal/priority`       | Lets a thread's work give way to everything else                          |
| `internal/usage/logs`     | What all readers share: rows, cursors, lines of a growing log, prices     |
| `internal/usage/readers`  | One package per agent                                                     |
| `internal/usage/store`    | The usage database                                                        |
| `internal/usage/service`  | Requests and scans                                                        |
| `internal/readtest`       | Runs a single reader for `pnpm test:core`                                 |
| `internal/storetest`      | Keeps thread databases for `pnpm test:core`                               |
| `internal/terminal`       | The terminals: their shells, output, titles, what agents do in them       |
| `internal/terminal/pty`   | Pseudo-terminals and the process table of each system                     |
| `internal/terminal/serve` | The way to the desktop app and to the daemon                              |

## Changing a log reader

Every reader exists twice until the TypeScript ones go: in `src/agent-host/usage/readers` and here. Change both, and add the test to the TypeScript one; `pnpm test:core` and CI run it against this program too. The keys of the rows, the ids and states of the cursors and the database are shared, since either version goes on where the other stopped.

## Changing the file lists

They exist twice as well, in `src/agent-host/files.ts` and in `internal/files`, and have to be the same to the last byte, since a client that holds a list is only told that it still has the right one. The program keeps what it read of each folder and what Git said of each name, and makes every list from that:

- A folder is read again when the watcher told of a change in it. macOS tells some changes late, so there the folders' times are compared as well before each list.
- Only Git decides what its rules ignore: a name is asked about once, and again when a `.gitignore` above it, the repository's settings or the user's changed.
- Nothing is kept where changes are not told, as on network drives.

Add a test for a list to `src/agent-host/files.test.ts`, and one for what has to be noticed between two lists to `src/agent-host/files/core-files.test.ts`.

## Changing the thread database

`src/agent-host/threads/db.ts` and `internal/store` read and write the same `threads.db` and the same files beside it, and either goes on where the other stopped, so a change of what is stored goes into both.

- The tables stay in TypeScript: the app sends the steps of `schema.ts` when it opens a database, and the program runs those that are missing.
- What makes a stored entry, session, artifact, run or task valid stays in TypeScript too. The program hands it over as it is stored, and `CoreReplies` in `core-worker.ts` checks it with `core-records.ts`.
- An entry goes through the program as the bytes it was sent in or stored in, as `js.Value`. Make one only from text that was parsed: long ones are written to the host without a second look.
- Answers above 1 MB are sent in parts, so that no other service waits for them.
- A connection that the program cannot open is opened by a thread worker in its place.

Add a test to `src/agent-host/threads`. `pnpm test:core` runs those of `ThreadDb` with a stand-in that waits for the program (`src/agent-host/testing/threads-core.ts`); a method the program takes over is listed there.

## Changing the search

What a search finds is decided twice, in `src/agent-host/search` with `src/shared/search-fold.ts` and here, and has to be the same. The index is not: this program keeps one of its own, `search-core.db`, and has no index of words.

- The folded text lies in blocks of 64 KB. What the user and the agents wrote is stored as it is, and a search reads all of it, which takes a few milliseconds. Tool calls and thoughts are most of the text, are found in their own conversation only, and are compressed.
- The host alone writes `threads.db`. It tells the program which entries it wrote, and when the conversation had changed before and after. Where those do not join up with what the index holds, and after a start, the program reads the conversation in again.
- `schema` in `internal/threads` names the version of `threads.db` the program reads. Raise it with `SCHEMA_VERSION` in `src/agent-host/threads/db.ts`, once what changed is read here as well.
- Raise `format` in `internal/search` when text is kept or folded in another way. The index is then made again.

Add a test to `src/agent-host/search/core-search.test.ts`, which compares both with the same writes.

## Changing the terminals

`kettu-core terminal` is the whole terminal host in a process of its own: a crash of the other services must not end anyone's shell. They exist twice, in `src/terminal-host` and in `internal/terminal`, and do the same.

- `Host` in `internal/terminal` runs one thing at a time, under one lock. What may take long, such as reading the process table, gives the lock up meanwhile (`wait`).
- `src/terminal-host/core-app.ts` is the app's side: the shell to start, its environment, the texts in the user's language and the log stay in TypeScript.
- The desktop app passes the windows' messages on in its main process (`src/main/core-terminal.ts`), as lines of JSON one way and frames the other. The daemon's clients connect to the program itself, over a Unix socket. On Windows the daemon keeps the host in Node.js, and so does the desktop app before build 18309, whose pseudo-consoles do not work well enough.
- Once the program stopped on its own, the next terminals run in Node.js until the app starts again.
- macOS tells the name of a program far slower than its number. Ask for the name only when another program came to the foreground.

Add a test for what the terminals do to `src/terminal-host`, and one for the way to them to `src/main/core-terminal.test.ts` or `src/daemon/core-terminals.test.ts`.
