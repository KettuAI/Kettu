// Sending a message once: a send whose answer never came keeps its `requestId`, which the same
// message sent again carries, and the host is asked whether the first one arrived.

import {
  CONFIRM_WAITS_MS,
  LOCAL_CONFIRM_WAITS_MS,
  confirmSend,
  fingerprint,
  mayHaveArrived,
  nextSend,
  timedOut,
  type PendingSend,
} from '@shared/pending-send'
import { randomId } from '@shared/random-id'
import { errorMessage, hostAt } from './host'
import { i18n } from './i18n'

/**
 * Checks whether the current runtime is the browser web client without eagerly importing
 * `./platform`, which reads `window.kettu` at module evaluation time in Node-env tests.
 */
const isWebClient = (): boolean => typeof window !== 'undefined' && window.kettu?.client === 'web'

/** What to show for a message that got no answer or failed. */
export function sendErrorMessage(error: unknown): string {
  return timedOut(error) ? i18n.t('errors.sendUnsure') : errorMessage(error)
}

/** Resolves to whether the host says the message arrived, while `current` says someone waits. */
export function askWhetherSent(
  hostId: string | null,
  pending: PendingSend,
  current: () => boolean,
): Promise<boolean> {
  const { scope, requestId } = pending
  return confirmSend({
    ask: () => hostAt(hostId, 'sessions.checkSend', { scope, requestId }),
    current,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    waits: hostId === null && !isWebClient() ? LOCAL_CONFIRM_WAITS_MS : CONFIRM_WAITS_MS,
  })
}

const MAX_KEPT = 200

/** The sends without an answer, by what was sent and where from. */
const kept = new Map<string, PendingSend>()

/**
 * Sends a message from a place that keeps no draft on disk. `sent` holds everything that decides
 * what runs. `onArrived` is called when the send failed for want of an answer and the host said
 * later that it had arrived; it may clear what the user has not changed since.
 */
export async function sendOnce<T>(options: {
  /** The control it is sent from. */
  place: string
  hostId: string | null
  /** The id of the session, Bot or task it is to, as its host knows it. */
  scope: string
  sent: unknown
  send(requestId: string, again: boolean): Promise<T>
  onArrived?(): void
}): Promise<T> {
  const { place, hostId, scope, send } = options
  const message = fingerprint(options.sent)
  const key = `${place}\0${scope}\0${message}`
  const before = kept.get(key)
  const pending = nextSend(before, { scope, message, options: '' }, randomId)
  try {
    const result = await send(pending.requestId, pending === before)
    if (kept.get(key) === pending) kept.delete(key)
    return result
  } catch (error) {
    if (!mayHaveArrived(error)) {
      if (kept.get(key) === pending) kept.delete(key)
      throw error
    }
    if (kept.get(key) !== pending) {
      kept.set(key, pending)
      if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!)
      void askWhetherSent(hostId, pending, () => kept.get(key) === pending).then((arrived) => {
        if (!arrived) return
        kept.delete(key)
        options.onArrived?.()
      })
    }
    throw error
  }
}
