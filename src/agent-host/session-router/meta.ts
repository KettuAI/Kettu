// Internal `_meta` keys and pure request/response helpers for SessionRouter.

export const SESSION_FLAG_META = 'sh.kettu/session-flag'
export const SESSION_FLAG_PENDING_META = 'sh.kettu/session-flag-pending'
export const SESSION_ARGS_META = 'sh.kettu/session-args'
export const SESSION_ARGS_PENDING_META = 'sh.kettu/session-args-pending'
export const ROUTER_CAPABILITIES_NOTIFICATION = '_kettu/router_capabilities'
const PARENT_SESSION_META = 'sh.kettu/parent-session'
const WAIT_EXIT_META = 'sh.kettu/wait-exit'
export const SESSION_PROCESS_META = 'sh.kettu/session-process'
const REUSE_CHILD_META = 'sh.kettu/reuse-child'

function takeMetaField(params: unknown, key: string): { params: unknown; value: unknown } {
  if (typeof params !== 'object' || params === null) return { params, value: undefined }
  const meta = (params as { _meta?: unknown })._meta
  if (typeof meta !== 'object' || meta === null || !(key in meta)) {
    return { params, value: undefined }
  }
  const { [key]: value, ...rest } = meta as Record<string, unknown>
  const forward: Record<string, unknown> = { ...(params as Record<string, unknown>) }
  if (Object.keys(rest).length > 0) forward._meta = rest
  else delete forward._meta
  return { params: forward, value }
}

/** Takes the ask for the session flag out of a request: the request to pass on, and the ask. */
export function takeFlag(params: unknown): { params: unknown; flagged: boolean } {
  const { params: forward, value } = takeMetaField(params, SESSION_FLAG_META)
  return { params: forward, flagged: value === true }
}

/** Takes per-session value flags out of a request so internal metadata never reaches the adapter. */
export function takeSessionArgs(params: unknown): {
  params: unknown
  args: Record<string, unknown> | null
  invalid: boolean
} {
  const { params: forward, value } = takeMetaField(params, SESSION_ARGS_META)
  if (value === undefined) return { params: forward, args: null, invalid: false }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { params: forward, args: null, invalid: true }
  }
  return { params: forward, args: value as Record<string, unknown>, invalid: false }
}

/** Takes the parent session out of a request: the request to pass on, and the parent, or null. */
export function takeParent(params: unknown): { params: unknown; parent: string | null } {
  const { params: forward, value } = takeMetaField(params, PARENT_SESSION_META)
  return { params: forward, parent: typeof value === 'string' && value !== '' ? value : null }
}

/** Strips `sh.kettu/wait-exit` before forwarding a close request to the adapter. */
export function takeWaitExit(params: unknown): { params: unknown; waitExit: boolean } {
  const { params: forward, value } = takeMetaField(params, WAIT_EXIT_META)
  return { params: forward, waitExit: value === true }
}

/** Strips `sh.kettu/reuse-child` before forwarding a guest `session/new` request. */
export function takeReuseChild(params: unknown): { params: unknown; reuseChild: boolean } {
  const { params: forward, value } = takeMetaField(params, REUSE_CHILD_META)
  return { params: forward, reuseChild: value === true }
}

/** Whether a program's help lists `flag` as a word of its own. */
export function listsFlag(help: string, flag: string): boolean {
  return help.split(/[\s,=]+/).includes(flag)
}

/** The `sessionId` a message names, or null. */
export function sessionIdOf(params: unknown): string | null {
  if (typeof params !== 'object' || params === null) return null
  const id = (params as { sessionId?: unknown }).sessionId
  return typeof id === 'string' ? id : null
}

/** Adds `sessionCapabilities.close` on ACP v1; in v2 `session/close` is baseline under `capabilities.session`. */
export function withClose(result: unknown): unknown {
  if (typeof result !== 'object' || result === null) return result
  const response = result as Record<string, unknown>
  if (typeof response.protocolVersion === 'number' && response.protocolVersion >= 2) {
    return response
  }
  const capabilities =
    typeof response.agentCapabilities === 'object' && response.agentCapabilities !== null
      ? (response.agentCapabilities as Record<string, unknown>)
      : {}
  const sessions =
    typeof capabilities.sessionCapabilities === 'object' &&
    capabilities.sessionCapabilities !== null
      ? (capabilities.sessionCapabilities as Record<string, unknown>)
      : {}
  capabilities.sessionCapabilities = { ...sessions, close: sessions.close ?? {} }
  response.agentCapabilities = capabilities
  return response
}

/** Names supported (or transiently unverified) session flags and value flags in `initialize`'s answer. */
export function withFlag(
  result: unknown,
  flag: string | null,
  sessionArgs: readonly string[],
  pending: { flag: string | null; sessionArgs: readonly string[] } | null = null,
): unknown {
  const hasPending = pending !== null && (pending.flag !== null || pending.sessionArgs.length > 0)
  if (
    (flag === null && sessionArgs.length === 0 && !hasPending) ||
    typeof result !== 'object' ||
    result === null
  ) {
    return result
  }
  const response = result as Record<string, unknown>
  const meta =
    typeof response._meta === 'object' && response._meta !== null
      ? (response._meta as Record<string, unknown>)
      : {}
  response._meta = {
    ...meta,
    ...(flag !== null ? { [SESSION_FLAG_META]: flag } : {}),
    ...(sessionArgs.length > 0 ? { [SESSION_ARGS_META]: [...sessionArgs] } : {}),
    ...(pending?.flag ? { [SESSION_FLAG_PENDING_META]: pending.flag } : {}),
    ...(pending && pending.sessionArgs.length > 0
      ? { [SESSION_ARGS_PENDING_META]: [...pending.sessionArgs] }
      : {}),
  }
  return response
}
