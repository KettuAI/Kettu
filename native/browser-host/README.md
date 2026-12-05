# kettu-browser-host

Standard-library-only Rust Native Messaging bridge spawned by Chromium browsers for the `sh.kettu.browser` Native Messaging host.

It relays Chrome Native Messaging frames (4-byte little-endian length prefix + UTF-8 JSON payload, up to 1 MiB per frame) full-duplex between `stdin`/`stdout` and Kettu desktop's local IPC socket (Unix domain socket on macOS/Linux, authenticated loopback socket on Windows).

## Build and test

```bash
cargo test
node native/browser-host/build.mjs out/helpers
```
