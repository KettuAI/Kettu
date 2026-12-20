import type { RewoundView, SessionStatus } from './thread'

export interface VisibleRewoundTurnsInput {
  rewound: RewoundView | null | undefined
  status: SessionStatus
  /** True while a composer send is optimistically in flight before the host marks the turn running. */
  sending?: boolean
}

/**
 * Returns the rewound turn count to display in the composer's RewoundHeader, or `null` when the
 * strip must stay hidden. The strip stays only while the session is idle/stopped with a pending
 * rewind: it hides as soon as a send starts or a turn is starting, running, or awaiting
 * permission, and re-appears only if a failed rewind leaves the pending rewind intact once idle.
 */
export function visibleRewoundTurns({
  rewound,
  status,
  sending = false,
}: VisibleRewoundTurnsInput): number | null {
  if (!rewound || rewound.turns <= 0) return null
  if (sending) return null
  if (status === 'starting' || status === 'running' || status === 'awaiting_permission') {
    return null
  }
  return rewound.turns
}
