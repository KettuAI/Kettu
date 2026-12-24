// A compaction leaves an agent its instructions and tools but not the calls it made with them, and
// so it may take a server it used before for one it cannot reach. The message after a compaction,
// or after its session was resumed, says in a line that Kettu's tools still work; the thread does
// not show it. What tools a turn had is logged, to tell an agent without them from one that did
// not think of them.

import { SSH_LIST_SERVERS } from '../ssh/tools'
import type { PromptBlock } from '../connection'
import type { Live } from './live'
import { opensWithSlash } from './prompt-queue'

/** Kettu's tools as a session's agent has them now. */
export interface GivenTools {
  groups: readonly string[]
  /** Whether it can list managed servers the user lets it use, with at least one there. */
  servers: boolean
}

type Reason = 'compaction' | 'resume'

const REMINDER = [
  '<kettu-tools>',
  'A note from Kettu, not from the user: this conversation was compacted or reopened. ' +
    `Kettu's tools still work, and ${SSH_LIST_SERVERS} lists the servers the user lets you use. ` +
    'Do not reply to this note.',
  '</kettu-tools>',
].join('\n')

export interface ToolRemindersHost {
  /** Null for a session whose agent was not given Kettu's tools. */
  given(sessionId: string): GivenTools | null
  log(message: string): void
}

export class ToolReminders {
  /** What the next message is to be told for, and whether the one being sent tells it. */
  private readonly due = new WeakMap<Live, { reason: Reason; told: boolean }>()

  constructor(private readonly host: ToolRemindersHost) {}

  /** The agent's context was compacted, or its session resumed. */
  mark(live: Live, reason: Reason): void {
    this.due.set(live, { reason, told: false })
  }

  /**
   * The message with the reminder ahead of it, when one is due. A command stays as it is and
   * leaves it to the next message; `ahead`, Kettu's guide sent again, can stand for it.
   */
  with(live: Live, wire: PromptBlock[], slash = opensWithSlash(wire), ahead = ''): PromptBlock[] {
    const due = this.due.get(live)
    if (!due) return wire
    due.told = false
    if (slash || live.record.origin === 'subagent' || !this.host.given(live.id)?.servers) {
      return wire
    }
    due.told = true
    if (ahead.includes(SSH_LIST_SERVERS)) return wire
    return [{ type: 'text', text: `${REMINDER}\n\n` }, ...wire]
  }

  /** The agent took the message `with` last made. */
  sent(live: Live): void {
    if (this.due.get(live)?.told) this.due.delete(live)
  }

  /** A turn's prompt goes out: `sent`, with a line in the log on the tools its agent has. */
  turn(live: Live): void {
    const due = this.due.get(live)
    const given = this.host.given(live.id)
    this.host.log(
      `Session ${live.id} (${live.record.agentId}): a turn starts with Kettu's tools ` +
        `${given && given.groups.length > 0 ? given.groups.join(', ') : 'none'}; ` +
        (due?.told ? `reminded of them after a ${due.reason}` : 'no reminder of them'),
    )
    this.sent(live)
  }
}
