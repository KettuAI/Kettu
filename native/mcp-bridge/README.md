# kettu-mcp-bridge

Carries an MCP client that speaks only stdio, such as an ACP agent, to a server Kettu runs. Kettu
hands the client one bridge per server:

```text
kettu-mcp-bridge mcp connect <server> --agent <agent>
```

with `KETTU_MCP_URL` (Kettu's loopback MCP service, `http://127.0.0.1:<port>`) and
`KETTU_MCP_TOKEN` (the caller's own token) in its environment. The bridge sends one HTTP request
to `/bridge/<server>` asking to upgrade to `kettu-mcp`, with the token, the folder it was started
in and the agent; after Kettu answers `101 Switching Protocols`, the connection carries the
client's newline-separated JSON-RPC both ways, unchanged.

Without that environment, as in a terminal, it reads the address and the key from `mcp-bridge.txt` in
the data folder of the Kettu that runs: the desktop app's, else the daemon's. `--data <folder>` names
the only folder to look in.

It connects only to a loopback address. When Kettu is not running, or refuses the connection, it
writes one line to stderr and exits with status 1; it never starts Kettu.

A command run by hand, so without `--agent` and outside Kettu's sessions, is refused when Kettu has
no server of that name or the server is off. An entry in an agent's file is answered as a server with
no tools instead, so the agent still starts, and the `Kettu-Note` header of the answer says why: the
bridge writes it to stderr, and Kettu to its log.

`kettu-mcp-bridge agents <subcommand>` is the desktop app's `kettu agents`: it runs
`out/main/agents-cli.js` of the app it ships in on the app's own Electron, as Node.js. The app shows
the whole command once Command line is on; nothing is added to `PATH`.

`node native/mcp-bridge/build.mjs <folder>` builds it for this computer with Cargo and copies it
into the folder; `tools/install/device-helpers.mjs` puts it among the app's helpers.
