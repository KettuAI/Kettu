// Which turns are the user's own: started by a message the user wrote in the session, with nobody
// else's message in them. Only those change a workflow's course, and in a Routine's session only
// those get the tools that hand work to another Bot.

import type { ToolSession } from '../session-tools/types'
import { holdsOutsideText, turnOriginOf, type TurnPrompt } from '../turn-origin'
import type { Live } from './live'

type OwnedLive = Pick<Live, 'id' | 'record' | 'turn' | 'userTurn' | 'channelTurn'>

export class RoutineOwnerTurns {
  /** Sessions whose turn a message from a session, a Bot or a channel joined. */
  private readonly mixed = new WeakSet<OwnedLive>()
  /** Sessions whose agent was last told of the tools of the user's own turn. */
  private readonly told = new WeakSet<OwnedLive>()

  constructor(private readonly toolsChanged: (sessionId: string) => void) {}

  /** Notes the prompts that start a turn, or join the running one. */
  note(live: OwnedLive, prompts: readonly TurnPrompt[], joins: boolean): void {
    if (!joins) this.mixed.delete(live)
    else if (prompts.some(({ from, channel }) => from || channel)) this.mixed.add(live)
    this.refresh(live)
  }

  /** Tells the agent to list its tools again once the answer of `owns` changed. */
  refresh(live: OwnedLive): void {
    const owns = this.owns(live)
    if (owns === this.told.has(live)) return
    if (owns) this.told.add(live)
    else this.told.delete(live)
    this.toolsChanged(live.id)
  }

  /** What the session tools are told of a Routine's session; nothing for any other. */
  toolFields(
    record: Live['record'],
    live: OwnedLive | undefined,
  ): Pick<ToolSession, 'routineAllowSubsessions' | 'routineOwnerTurn'> {
    if (record.origin !== 'routine') return {}
    return {
      routineAllowSubsessions: record.routineAllowSubsessions === true,
      routineOwnerTurn: this.owns(live),
    }
  }

  /** Whether the session is a Routine's and its running turn is the user's own. */
  owns(live: OwnedLive | undefined): boolean {
    return live?.record.origin === 'routine' && this.runs(live)
  }

  /** Whether the running turn is the user's own, in a session that answers nobody else. */
  isUsers(live: OwnedLive | undefined): boolean {
    return live !== undefined && !holdsOutsideText(live.record) && this.runs(live)
  }

  private runs(live: OwnedLive): boolean {
    if (!live.turn || live.turn.ended) return false
    if (!live.userTurn || live.channelTurn || this.mixed.has(live)) return false
    return turnOriginOf(live.record) === 'owner'
  }
}
