// The envelope used on every MessagePort between a renderer and a utility process (the agent
// host and the terminal host), and on a paired device's channel to the agent host.

export type PortErrorCode =
  | 'invalid_params'
  | 'unknown_method'
  | 'unsupported' // the peer does not support this feature, target, or protocol extension
  | 'not_found'
  | 'busy'
  | 'restricted'
  | 'forbidden' // a device asked for what only a window may do, or the other way round
  | 'terminal_not_allowed' // a device asked for a terminal while the owner does not allow it
  | 'agent_unavailable'
  | 'auth_required'
  | 'agent_error'
  | 'git_error'
  | 'conflict'
  | 'host_restarted'
  | 'window_revoked' // main revoked this window's IPC access until it reloads
  | 'unavailable' // the host has no such service, as the daemon publishes nothing, or not now
  | 'host_offline' // another host this computer connects to is not connected now
  | 'host_unknown' // could not determine which computer owns the target session; never falls back to local
  | 'timeout' // the window stopped waiting for an answer; never sent by a host
  | 'internal'

export interface PortError {
  code: PortErrorCode
  message: string
  /** The message in English, for logs, when `message` is in the user's language. */
  log?: string
  data?: unknown
}

export type ToPort =
  /** `cause` is a `WorkCause`, which only this computer's own windows give. */
  | { type: 'request'; id: number; method: string; params: unknown; cause?: string }
  | { type: 'notify'; method: string; params: unknown }

export type FromPort<Event> =
  | { type: 'response'; id: number; result: unknown }
  | { type: 'error'; id: number; error: PortError }
  | { type: 'event'; event: Event }

/** To a window that connected while the host still started: it answers every request from here. */
export interface PortReady {
  type: 'ready'
}

/**
 * `reconnecting`: the host restarted, or its session is lost, so what the window shows is read
 * again once connected. `resuming`: a remote client's connection dropped while the host keeps its
 * session, which goes on where it was once connected. `revoked`: main revoked this window's IPC
 * access (e.g. after an unauthorized subframe) until the window reloads.
 */
export type PortConnectionState = 'connected' | 'reconnecting' | 'resuming' | 'failed' | 'revoked'

/** A port error as it reaches the renderer: an `Error` that keeps its code. */
export class PortRequestError extends Error {
  readonly code: PortErrorCode
  readonly log?: string
  readonly data?: unknown
  constructor(error: PortError) {
    super(error.message)
    this.name = 'PortRequestError'
    this.code = error.code
    if (error.log !== undefined) this.log = error.log
    this.data = error.data
  }
}

export function isPortError(value: unknown): value is PortError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as PortError).code === 'string' &&
    typeof (value as PortError).message === 'string'
  )
}

/**
 * Rehydrates a plain `PortError` / `PortRejection` object (such as one crossing Electron's
 * `contextBridge`, where `Error` own properties are stripped) back into a `PortRequestError`
 * instance so `instanceof Error`, `error.message`, and `String(error)` always work.
 */
export function toPortRequestError(error: unknown): unknown {
  if (error instanceof Error) return error
  if (isPortError(error)) return new PortRequestError(error)
  return error
}

/** The code of a host or port error, if it has one. */
export function portErrorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code: unknown }).code
    return typeof code === 'string' ? code : null
  }
  return null
}

/** Extracts a readable message from an Error, plain PortError object, or structured error value. */
export function formatPortErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error
  if (error instanceof Error) {
    if (error.message.trim() !== '') return error.message
    const code = portErrorCode(error)
    return code ?? (error.name || 'Unknown error')
  }
  if (isPortError(error)) {
    if (error.message.trim() !== '') return error.message
    if (typeof error.log === 'string' && error.log.trim() !== '') return error.log
    return error.code
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    for (const key of ['message', 'reason', 'log', 'detail']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim() !== '') return value
    }
    if ('error' in record && record.error !== undefined && record.error !== error) {
      const nested = formatPortErrorMessage(record.error)
      if (nested.trim() !== '' && nested !== '[object Object]') return nested
    }
    if (typeof record.code === 'string' && record.code.trim() !== '') return record.code
    try {
      const serialized = JSON.stringify(error)
      if (serialized && serialized !== '{}') return serialized
    } catch {
      // Ignore circular structures and fall back to a safe label.
    }
    return 'Unknown error'
  }
  return String(error)
}
