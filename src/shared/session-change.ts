/** What archiving, restoring or deleting a session came to; hosts before 0.1.105 say nothing. */
export interface SessionChangeOutcome {
  /** The agents that had nothing of the session, so only Kettu's own copy changed. */
  notFoundIn?: string[]
}
