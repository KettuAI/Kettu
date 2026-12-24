// What the host tells an agent about its own plan, none of which the thread shows: a note while a
// turn goes on without updating the plan, and the unfinished plan of the turn before, with the
// next prompt. It also says when a plan was last set, which the checklist shows.

import { firstLine } from '@shared/outline'
import { latestPlanInThread } from '@shared/plan-subagents'
import type { Patch, PlanEntry, PlanItem, ThreadState } from '@shared/thread'
import type { PromptBlock } from '../connection'
import type { Live } from './live'

/** Tool calls in a row without a plan update after which the agent is told once. */
export const STALE_PLAN_CALLS = 30

const MARKS: Record<PlanItem['status'], string> = {
  completed: '[x]',
  in_progress: '[>]',
  pending: '[ ]',
}

const unfinished = (items: readonly PlanItem[]): boolean =>
  items.some((item) => item.status !== 'completed')

/** A history read again leaves this block out up to its end tag, so no step may hold one. */
const block = (lines: readonly string[]): string =>
  [
    '<kettu-plan>',
    ...lines.map((line) => line.replace(/<(\/?kettu-)/g, '($1')),
    '</kettu-plan>',
  ].join('\n')

const listed = (items: readonly PlanItem[]): string[] =>
  items.map((item) => `${MARKS[item.status]} ${firstLine(item.content)}`)

function stalePlanNote(items: readonly PlanItem[]): string {
  return block([
    `A note from Kettu, not from the user: the plan has not been updated for ${STALE_PLAN_CALLS} tool calls.`,
    'The user follows your progress by it. It says:',
    ...listed(items),
    'If that is out of date, update it now with the plan tool you set it with, then carry on. Do not reply to this note.',
  ])
}

/**
 * The unfinished plan of the turn before the one `entryId` opens, for the agent to go on with or
 * drop. Null for a finished plan, and for one the turn before did not touch, which is no longer
 * what the user talks about.
 */
export function unfinishedPlan(thread: ThreadState, entryId: string | null): string | null {
  const at = entryId ? thread.order.lastIndexOf(entryId) : -1
  for (let i = at - 1; i >= 0; i--) {
    const entry = thread.byId[thread.order[i]!]
    if (entry?.kind === 'user' && !entry.steered) return null
    if (entry?.kind !== 'plan') continue
    if (!unfinished(entry.items)) return null
    return block([
      'A note from Kettu, not from the user: your plan from the last turn has unfinished steps:',
      ...listed(entry.items),
      'If the message below continues that work, go on with this plan and set it again with its current state. If not, leave it and plan anew where the work needs a plan.',
    ])
  }
  return null
}

export interface PlanNotesHost {
  now(): number
  /** Whether the turn waits for the user or for background work, so no note goes in. */
  waits(live: Live): boolean
  /** Whether the session's agent takes a note without stopping what runs. */
  quiet(live: Live): boolean
  log(message: string): void
}

export class PlanNotes {
  private readonly stretches = new WeakMap<Live, { calls: number; told: boolean }>()

  constructor(private readonly host: PlanNotesHost) {}

  /** The patch with the time, when an agent sets or updates a plan in a turn. */
  timed(live: Live, patch: Patch): Patch {
    if (live.replaying) return patch
    const updatedAt = this.host.now()
    if (patch.op === 'entry.add' && patch.entry.kind === 'plan') {
      return { op: 'entry.add', entry: { ...patch.entry, updatedAt } }
    }
    if (patch.op === 'entry.update' && live.thread.byId[patch.id]?.kind === 'plan') {
      const changes: Partial<PlanEntry> = { ...(patch.changes as Partial<PlanEntry>), updatedAt }
      return { ...patch, changes }
    }
    return patch
  }

  /** Counts the session's own tool calls since the plan was last set, and tells the agent once. */
  applied(live: Live, patch: Patch): void {
    if (live.replaying) return
    const entry = patch.op === 'entry.add' ? patch.entry : null
    if (
      entry?.kind === 'plan' ||
      (patch.op === 'entry.update' && live.thread.byId[patch.id]?.kind === 'plan')
    ) {
      this.stretches.delete(live)
      return
    }
    if (entry?.kind !== 'tool') return
    const stretch = this.stretches.get(live) ?? { calls: 0, told: false }
    this.stretches.set(live, stretch)
    stretch.calls++
    if (stretch.calls >= STALE_PLAN_CALLS && !stretch.told) this.tell(live, stretch)
  }

  /**
   * As a call starts, so the agent reads the note with that call's result: one sent after its last
   * request of a turn would come too late for it.
   */
  private tell(live: Live, stretch: { told: boolean }): void {
    const { turn, record } = live
    if (!turn || turn.ended || turn.cancelRequested || record.origin === 'subagent') return
    const { connection } = live
    if (!connection || !this.host.quiet(live) || this.host.waits(live)) return
    const plan = latestPlanInThread(live.thread)
    if (!plan?.ownTurn || !unfinished(plan.entry.items)) return
    stretch.told = true
    const note: PromptBlock[] = [{ type: 'text', text: stalePlanNote(plan.entry.items) }]
    connection
      .steer(record.acpSessionId, note, { interSession: true, quiet: true })
      .catch((error: unknown) => {
        this.host.log(`Session ${live.id}: the agent took no note on its plan: ${String(error)}`)
      })
  }
}
