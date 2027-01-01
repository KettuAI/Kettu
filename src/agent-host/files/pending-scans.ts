// The listings of projects' files under way. One is shared with the requests that come before its
// first read; a later request may follow a change on disk, so it starts another.

import { setImmediate as nextTurn } from 'node:timers/promises'
import type { ExecLane, ExecOptions } from '../git/exec'

export type { ExecLane }

/** How long the commands of a listing nobody waits for may queue behind the others. */
const BACKGROUND_QUEUE_MS = 30_000

/** Queues a command of a listing in its lane. */
export function inLane(lane: ExecLane): Pick<ExecOptions, 'lane' | 'queueTimeoutMs'> {
  return { lane, ...(lane.priority === 'low' && { queueTimeoutMs: BACKGROUND_QUEUE_MS }) }
}

export class PendingScans<T> {
  private readonly pending = new Map<string, { scan: Promise<T>; lane: ExecLane }>()

  /**
   * What `read` finds for `key`. Nobody waits for a `background` one, so its commands let the
   * others go first, until a request somebody waits for shares it.
   */
  run(key: string, background: boolean, read: (lane: ExecLane) => Promise<T>): Promise<T> {
    const held = this.pending.get(key)
    if (held && !held.lane.begun) {
      if (!background) held.lane.priority = 'normal'
      return held.scan
    }
    const lane: ExecLane = { priority: background ? 'low' : 'normal' }
    const scan = nextTurn().then(async () => {
      try {
        // The commands of one in the background may queue for long before the first of them reads.
        if (lane.priority === 'normal') lane.begun = true
        return await read(lane)
      } finally {
        if (this.pending.get(key)?.lane === lane) this.pending.delete(key)
      }
    })
    this.pending.set(key, { scan, lane })
    return scan
  }
}
