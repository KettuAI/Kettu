# kettu-core

A small Go program that does background work of Kettu's hosts in a process of its own. For now it reads the agents' usage logs and keeps the usage database, in place of the usage worker in `src/agent-host/usage`, and it lists the files of projects and watches their folders, in place of `FilesService.list` and `FilesWatches` in `src/agent-host`. It ships with the app and the daemon, switched off: only `KETTU_CORE=1` in their environment turns it on.

```sh
pnpm build:core            # out/helpers/kettu-core; needs Go
KETTU_CORE=1 pnpm dev      # an app that uses it
pnpm test:core             # the tests of usage and file lists in src/agent-host, run against it
```

## How it fits in

The host starts it with the first service it needs (`src/agent-host/core/program.ts`) and talks to it over its standard streams, one JSON object per line, each with the service it belongs to: `usage` takes the messages of the usage worker (`src/agent-host/usage/protocol.ts`), `files` those in `src/agent-host/files/core-files.ts`. A service begins with `open` and ends with `close`; the program ends when its input does. When it does not start or stops on its own, the host does all of its work until it starts again.

| Folder                   | What it holds                                                             |
| ------------------------ | ------------------------------------------------------------------------- |
| `internal/pipe`          | The messages                                                              |
| `internal/js`            | JSON, text and dates by JavaScript's rules, which the logs are written by |
| `internal/sqlite`        | One connection to a database, with its statements kept ready              |
| `internal/files`         | The lists of projects' files, and when they change                        |
| `internal/files/watch`   | Changes in a folder, as each system tells them                            |
| `internal/priority`      | Lets a thread's work give way to everything else                          |
| `internal/usage/logs`    | What all readers share: rows, cursors, lines of a growing log, prices     |
| `internal/usage/readers` | One package per agent                                                     |
| `internal/usage/store`   | The usage database                                                        |
| `internal/usage/service` | Requests and scans                                                        |
| `internal/readtest`      | Runs a single reader for `pnpm test:core`                                 |

## Changing a log reader

Every reader exists twice until the TypeScript ones go: in `src/agent-host/usage/readers` and here. Change both, and add the test to the TypeScript one; `pnpm test:core` and CI run it against this program too. The keys of the rows, the ids and states of the cursors and the database are shared, since either version goes on where the other stopped.

## Changing the file lists

They exist twice as well, in `src/agent-host/files.ts` and in `internal/files`, and have to be the same to the last byte, since a client that holds a list is only told that it still has the right one. The program keeps what it read of each folder and what Git said of each name, and makes every list from that:

- A folder is read again when the watcher told of a change in it. macOS tells some changes late, so there the folders' times are compared as well before each list.
- Only Git decides what its rules ignore: a name is asked about once, and again when a `.gitignore` above it, the repository's settings or the user's changed.
- Nothing is kept where changes are not told, as on network drives.

Add a test for a list to `src/agent-host/files.test.ts`, and one for what has to be noticed between two lists to `src/agent-host/files/core-files.test.ts`.
