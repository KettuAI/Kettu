import type { FromSession } from './thread'

/** A prompt to go on whose answer has not come: it may have arrived, so it goes again as itself. */
export interface BotPendingResume {
  /** The same for each time it is sent, so that computer runs it once. */
  requestId: string
  /** When the session's last turn before it ended; absent when that is not known. */
  baseLastTurnAt?: number | null
  /** That computer had it already when it was sent again. */
  arrived?: true
}

/** A message to a session on another computer. */
export interface BotSend {
  kind: 'send_session'
  hostId: string
  sessionId: string
  text: string
  /** Who the text comes from, so the session draws it as theirs or as Kettu's event. */
  from?: FromSession
  /** When true, steer into or interrupt a running turn instead of queuing behind it. */
  now?: boolean
  /** The same each time the message is sent, so that computer runs it once. */
  requestId?: string
}

/** Asks whether a message whose answer was lost had arrived; `unsure` when that cannot be told. */
export interface BotSendCheck {
  kind: 'check_send'
  hostId: string
  sessionId: string
  requestId: string
}
