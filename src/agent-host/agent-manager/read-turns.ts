// Plan limit reads that start a program take turns, so a list of agents that opens does not start
// them all at once. Reads over a running connection or a vendor's API do not wait here.

import type { AgentId } from '@shared/thread'
import type { Slot } from './slot'

/** How many reads may start a program at once. */
const READS_AT_ONCE = 2

/** A read slower than this no longer holds up the next one; its own time limit goes on. */
const READ_TURN_MS = 15_000

/**
 * Who a read is for: nobody waits for a regular one, something that shows the limits opened, or
 * the user asked for this agent or a session waits for the answer.
 */
export type ReadFor = 'background' | 'shown' | 'asked'

const URGENCY: Record<ReadFor, number> = { background: 0, shown: 1, asked: 2 }

/** A read's place in line. */
export interface ReadTurn {
  agentId: AgentId
  readFor: ReadFor
  /** Counted when the read is asked for: some agents take longer than others to get in line. */
  place: number
}

interface Waiting extends ReadTurn {
  go: () => void
}

/** The more urgent goes first, then the one asked for first. */
function goesBefore(a: ReadTurn, b: ReadTurn): boolean {
  const ahead = URGENCY[a.readFor] - URGENCY[b.readFor]
  return ahead > 0 || (ahead === 0 && a.place < b.place)
}

export class ReadTurns {
  private taken = 0
  private places = 0
  private readonly waiting: Waiting[] = []

  ask(agentId: AgentId, readFor: ReadFor): ReadTurn {
    return { agentId, readFor, place: ++this.places }
  }

  /** Runs `read` in its turn. */
  async run(turn: ReadTurn, read: () => Promise<void>): Promise<void> {
    if (this.taken < READS_AT_ONCE) this.taken++
    else await new Promise<void>((go) => this.line({ ...turn, go }))
    let held = true
    const pass = (): void => {
      if (!held) return
      held = false
      const next = this.waiting.shift()
      if (next) next.go()
      else this.taken--
    }
    const timer = setTimeout(pass, READ_TURN_MS)
    timer.unref?.()
    try {
      await read()
    } finally {
      clearTimeout(timer)
      pass()
    }
  }

  /** Someone else asks for a read that may still be in line: it becomes as urgent as theirs. */
  hurry({ agentId, readFor }: ReadTurn): void {
    const index = this.waiting.findIndex((other) => other.agentId === agentId)
    const entry = this.waiting[index]
    if (!entry || URGENCY[entry.readFor] >= URGENCY[readFor]) return
    this.waiting.splice(index, 1)
    this.line({ ...entry, readFor })
  }

  private line(entry: Waiting): void {
    const at = this.waiting.findIndex((other) => goesBefore(entry, other))
    this.waiting.splice(at < 0 ? this.waiting.length : at, 0, entry)
  }
}

/** An agent's limits read under way, which its other reads let finish; not one still in line. */
export function limitsUnderWay(slot: Slot): Promise<void> | null {
  return slot.limitsQueued ? null : slot.limitsRun
}
