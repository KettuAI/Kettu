# Local Gateway Archive (`archive/local-gateway`)

This branch archives the Kettu local Go model gateway (`native/gateway/`), cross-protocol translation (`ir.go`, `translate_*.go`), host supervisor/key store (`src/agent-host/gateway/`), and gateway usage analytics originally built for Desktop `v0.1.57` and removed in `v0.1.58` (PR `#4551`).

Kettu now prioritizes **static Model Providers** (direct upstream connection without a bundled runtime HTTP proxy), working cleanly alongside external local gateways such as Magpie, CLIProxy, OneAPI, and NewAPI.

## Archived Assets
- `native/gateway/`: Go standard-library loopback proxy, SSE usage parser, and Anthropic/Chat/Responses cross-protocol translation.
- `src/agent-host/gateway/`: Host supervisor, SHA-256 gateway key store, and JSONL control protocol.
- `src/agent-host/usage/`: Gateway JSONL reader, response-id deduplication, and `gateway_requests` analytics (`usage.db` schema v9 above `v0.1.58`'s v8).
- `src/renderer/src/features/usage/gateway-*.tsx` and `src/renderer/src/features/settings/providers/gateway-key-dialogs.tsx`.

## Known Defects to Fix Before Any Future Revival
Do **not** merge this branch as-is. Before reviving the local gateway, fix all P0 issues identified in the `v0.1.57` postmortem:
1. Remove unconditional `officialProviderIsolation` in `sessions.ts` / `claude/connection.ts` that wiped users' existing `~/.claude/settings.json` and shell `ANTHROPIC_*` configs with empty strings.
2. Stop `attachOptions()` from revoking active session tokens during `readContext()` / `sideQuestion()` (scope leases per spawned process instead of overwriting per `sessionId`, and release on `release`/`remove`/`discardPrepared`).
3. Honor `provider.auth` (`bearer` / `x-api-key` / `none`) in `native/gateway/protocol.go` and `applyProviderAuthAndHeaders()` instead of hardcoding `x-api-key` for Anthropic endpoints; also forward auxiliary paths such as `/v1/messages/count_tokens` and respect app proxy settings.
4. Stop forcing `authKind = 'none'` and stripping tokens on loopback URLs (`isLocalEndpoints` / `detectLocalSignature`).
5. Prevent provider-backed sessions from overwriting global agent subscription/account status (`reportAccount`) or locking the whole agent into `signIn = 'required'` (`agents.authRequired`) on provider 401 errors.
6. Fix `new-session.tsx` passing explicit `provider: null` before store hydration, skip remembered official model overrides on provider sessions, wire `mergeOpenCodeConfigContent` in `opencode/connection.ts`, and read `config.toml` during Codex legacy migration.
7. Rename `.kp-empty` in `providers.css` to avoid colliding with Kettu Pane's `.kp-empty` in `affect.css` (`#4550`).
