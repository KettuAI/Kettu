// How long the host waits for other parts and other computers.

// The agent menu reads a running agent's options again once they are older than this.
export const OPTIONS_FRESH_MS = 5 * 60_000

/** How long a used-up window's notice waits for the turn it stopped to fail. */
export const LIMIT_MERGE_MS = 2_000

/** A turn that failed this long before its window was used up counts as stopped by it. */
export const LIMIT_FAILED_WITHIN_MS = 15_000

/** How long a server checked after a failed call goes before another failure checks it again. */
export const FAILURE_CHECK_MS = 60_000

/** Within the limit of a quit's save: how long the last artifact edits may hold up the close. */
export const LAST_EDITS_MS = 200

/** Timeout for remote bridge discovery/context calls (`list_targets`, `account_context`). */
export const HOST_BRIDGE_DISCOVERY_TIMEOUT_MS = 10_000

/** Timeout for remote bridge RPC calls forwarded to another host. */
export const HOST_BRIDGE_CALL_TIMEOUT_MS = 45_000

/** Allow the remote attachments.add call its full 120 seconds plus bridge overhead. */
export const HOST_BRIDGE_UPLOAD_TIMEOUT_MS = 125_000
export const HOST_BRIDGE_CLEANUP_TIMEOUT_MS = 5_000

/** Timeout for slow remote Bot dispatch/migration calls (`sessions.create` / `bots.moveIn`). */
export const HOST_BRIDGE_DISPATCH_TIMEOUT_MS = 120_000

/** Retention window (ms) for adopting late `dispatch_session` responses that arrive after timeout. */
export const LATE_REMOTE_DISPATCH_TTL_MS = 10 * 60_000

/** 插件常规远程数据原语调用超时（毫秒）。 */
export const PLUGIN_REMOTE_TIMEOUT_MS = 30_000

/** 插件流式文件发送（`remote.inbox.send`）调用超时（毫秒）。 */
export const PLUGIN_REMOTE_INBOX_SEND_TIMEOUT_MS = 120_000
