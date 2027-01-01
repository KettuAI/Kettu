# kettu-core

A small Go program that does background work of Kettu's hosts in a process of its own. For now it reads the agents' usage logs and keeps the usage database, in place of the usage worker in `src/agent-host/usage`. It ships with the app and the daemon, switched off: only `KETTU_CORE=1` in their environment turns it on.

```sh
pnpm build:core            # out/helpers/kettu-core; needs Go
KETTU_CORE=1 pnpm dev      # an app that uses it
pnpm test:core             # the usage tests of src/agent-host/usage, run against it
```

## How it fits in

The host starts it (`src/agent-host/usage/core-worker.ts`) and talks to it over its standard streams, one JSON object per line. The messages are those of the usage worker (`src/agent-host/usage/protocol.ts`), with the service they belong to. When it does not start or stops on its own, the host uses its worker until it starts again. It ends when its input does.

| Folder                   | What it holds                                                             |
| ------------------------ | ------------------------------------------------------------------------- |
| `internal/pipe`          | The messages                                                              |
| `internal/js`            | JSON, text and dates by JavaScript's rules, which the logs are written by |
| `internal/sqlite`        | One connection to a database, with its statements kept ready              |
| `internal/usage/logs`    | What all readers share: rows, cursors, lines of a growing log, prices     |
| `internal/usage/readers` | One package per agent                                                     |
| `internal/usage/store`   | The usage database                                                        |
| `internal/usage/service` | Requests and scans                                                        |
| `internal/readtest`      | Runs a single reader for `pnpm test:core`                                 |

## Changing a log reader

Every reader exists twice until the TypeScript ones go: in `src/agent-host/usage/readers` and here. Change both, and add the test to the TypeScript one; `pnpm test:core` and CI run it against this program too. The keys of the rows, the ids and states of the cursors and the database are shared, since either version goes on where the other stopped.
