// A message sent to a session, a Bot or a task whose answer never came: it may have arrived. Its
// `requestId` is kept with what was sent, so the same message sent again carries it and the host
// runs it once, and the host is asked whether the first one arrived.

import { portErrorCode } from './port-rpc'

/** The scopes of sends that make what they are to, which has no id before. */
export const SESSION_CREATE_SCOPE = 'sessions.create'
export const TASK_START_SCOPE = 'tasks.start'

export interface PendingSend {
  requestId: string
  /** What it was to, as its host knows it: the id of a session, a Bot or a task, or one above. */
  scope: string
  /** Fingerprints of the message, and of what else decides how it runs, such as the model. */
  message: string
  options: string
  /** The answer did not come in time, which the user was told. */
  unsure?: true
  /** Checking stopped without confirmation; `requestId` stays so retrying cannot duplicate it. */
  unconfirmed?: true
}

export function isPendingSend(value: unknown): value is PendingSend {
  if (typeof value !== 'object' || value === null) return false
  const { requestId, scope, message, options, unsure, unconfirmed } = value as Record<
    string,
    unknown
  >
  return (
    typeof requestId === 'string' &&
    requestId.trim() !== '' &&
    typeof scope === 'string' &&
    typeof message === 'string' &&
    typeof options === 'string' &&
    (unsure === undefined || unsure === true) &&
    (unconfirmed === undefined || unconfirmed === true)
  )
}

/** A short text that is the same for the same JSON, in two 32-bit FNV-1a lanes and the length. */
export function fingerprint(value: unknown): string {
  const text = JSON.stringify(value) ?? ''
  let a = 0x811c9dc5
  let b = 0x050c5d1f
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    a = Math.imul(a ^ code, 0x01000193)
    b = Math.imul(b ^ (code + i), 0x01000193)
  }
  const hex = (lane: number) => (lane >>> 0).toString(16).padStart(8, '0')
  return `${hex(a)}${hex(b)}-${text.length.toString(16)}`
}

/** The send of a message: the one that waits when it is the same, or else a new one. */
export function nextSend(
  before: PendingSend | null | undefined,
  sent: { scope: string; message: string; options: string },
  newId: () => string,
): PendingSend {
  if (
    before &&
    before.scope === sent.scope &&
    before.message === sent.message &&
    before.options === sent.options
  ) {
    return before
  }
  return { requestId: newId(), ...sent }
}

/** Failures that say nothing of the host's side: the request may have arrived, or still will. */
const UNANSWERED = new Set(['timeout', 'host_offline', 'host_restarted', 'unavailable'])

export function mayHaveArrived(error: unknown): boolean {
  const code = portErrorCode(error)
  return code !== null && UNANSWERED.has(code)
}

/** The answer did not come in time, so the send is neither done nor failed. */
export function timedOut(error: unknown): boolean {
  return portErrorCode(error) === 'timeout'
}

/** How long to wait before each time a remote host is asked: for half an hour in all. */
export const CONFIRM_WAITS_MS: readonly number[] = [
  0,
  2_000,
  5_000,
  10_000,
  30_000,
  ...Array.from({ length: 30 }, () => 60_000),
]

/** How long to wait before each time the local desktop host is asked: bounded to 17 seconds. */
export const LOCAL_CONFIRM_WAITS_MS: readonly number[] = [0, 2_000, 5_000, 10_000]

/**
 * Asks the host until it says the message arrived, which it resolves to true for. False once
 * `current` says nobody waits for it any more, the host is too old to tell, or it took too long. A
 * host that has not got the message is asked again, since the message can still be on its way.
 */
export async function confirmSend(options: {
  ask(): Promise<{ sent: boolean; pending?: boolean }>
  current(): boolean
  wait(ms: number): Promise<void>
  waits?: readonly number[]
}): Promise<boolean> {
  const waits = options.waits ?? CONFIRM_WAITS_MS
  for (const ms of waits) {
    if (ms > 0) await options.wait(ms)
    if (!options.current()) return false
    try {
      const { sent } = await options.ask()
      if (sent) return options.current()
    } catch (error) {
      if (portErrorCode(error) === 'unknown_method') return false
    }
  }
  return false
}
