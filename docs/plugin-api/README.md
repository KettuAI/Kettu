# Plugin API

What a plugin's script can do with Kettu, one page for each part. [The developer guide](../plugins.md) covers the package, the manifest and the sandbox; [`capabilities.json`](../../packages/plugin-api/capabilities.json) lists every permission, call and event, and [`index.d.ts`](../../packages/plugin-api/index.d.ts) has their types.

Each page says which permission it needs and what the user sees before agreeing to it, then every call and event with an example that runs as written.

A script asks for something with `await kettu.call(name, ...args)`, which rejects with an error that says why when it cannot be done, and hears of something with `kettu.on(name, listener)`. A call without its permission is refused with the name of the permission.
