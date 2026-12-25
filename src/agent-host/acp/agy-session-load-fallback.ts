// Antigravity (`agy`) session/resume -> session/load fallback error detection.
//
// `agy acp` may reject `session/resume` with
// `Failed to read session <id>; retry, or load it with session/load` when its lightweight resume
// path cannot read the trajectory metadata, explicitly asking the client to reload via
// `session/load`. Detecting that error lets Kettu recover transparently instead of stranding the
// session in a retry loop or misclassifying it as a deleted session.

import { AgentRequestError } from '../connection'
import { HostError } from '../errors'
import { extractRpcErrorDetail } from './rpc-error'

const AGY_SESSION_LOAD_FALLBACK_RE = /\bfailed to read session\b[\s\S]*?\bsession\/load\b/i

/** Whether a raw error string asks the client to reload an unreadable session with `session/load`. */
export function isAgySessionLoadFallbackText(message: string): boolean {
  return AGY_SESSION_LOAD_FALLBACK_RE.test(message)
}

/**
 * Whether an error returned by `session/resume` explicitly instructs the caller to reload the
 * session via `session/load`. Never matches host-level errors or auth/connection-closed errors.
 */
export function isAgySessionLoadFallbackError(error: unknown): boolean {
  if (error instanceof HostError) return false
  if (error instanceof AgentRequestError && error.kind !== 'agent_error') return false
  if (error instanceof Error) {
    if (isAgySessionLoadFallbackText(error.message)) return true
    if (error instanceof AgentRequestError && error.data !== undefined) {
      const detail = extractRpcErrorDetail(error.data)
      if (detail && isAgySessionLoadFallbackText(detail)) return true
    }
    return false
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as { message?: unknown; data?: unknown }
    if (typeof record.message === 'string' && isAgySessionLoadFallbackText(record.message)) {
      return true
    }
    if (record.data !== undefined) {
      const detail = extractRpcErrorDetail(record.data)
      if (detail && isAgySessionLoadFallbackText(detail)) return true
    }
    return false
  }
  return typeof error === 'string' && isAgySessionLoadFallbackText(error)
}

/**
 * Runs an Antigravity `session/resume` request, falling back to a muted `session/load` when the
 * server asks the client to load the session with `session/load`.
 */
export async function runAgyResumeOrMutedLoad<R, L>(options: {
  sessionId: string
  muted: Set<string>
  resume: () => Promise<R>
  load: () => Promise<L>
  onFallback: () => void
  onLoadFinally: () => void
}): Promise<R | L> {
  try {
    return await options.resume()
  } catch (error) {
    if (!isAgySessionLoadFallbackError(error)) throw error
    options.onFallback()
    const wasMuted = options.muted.has(options.sessionId)
    if (!wasMuted) options.muted.add(options.sessionId)
    try {
      return await options.load()
    } finally {
      if (!wasMuted) options.muted.delete(options.sessionId)
      options.onLoadFinally()
    }
  }
}
