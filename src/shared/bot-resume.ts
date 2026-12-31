/** A prompt to go on whose answer has not come: it may have arrived, so it goes again as itself. */
export interface BotPendingResume {
  /** The same for each time it is sent, so that computer runs it once. */
  requestId: string
  /** When the session's last turn before it ended; absent when that is not known. */
  baseLastTurnAt?: number | null
  /** That computer had it already when it was sent again. */
  arrived?: true
}

/** What a message to a session on another computer carries for one whose answer was lost. */
export interface BotRepeatable {
  /** The same each time the message is sent, so that computer runs it once. */
  requestId?: string
  /** It was sent before: it goes only to a computer that can tell whether that arrived. */
  again?: true
}
