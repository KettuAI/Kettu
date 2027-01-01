// Messages nobody sent with `now` stop nothing: they wait while the user is asked something and until
// the call the user allowed has ended, then join the turn between two steps, or go after it. One the
// agent took but did not read before its turn was cut off waits again.

import type { Patch, QueuedPrompt, SessionView, ThreadEntry } from '@shared/thread'
import { isSleepToolEntry } from '../interruptible-wait'
import type { PromptOptions } from '../connection'
import { callsRunningOn } from './agent-tasks'
import type { Live, Turn } from './live'
import type { HeldItem } from './running-file'

export interface StepMessagesHost {
  stopped(): boolean
  turnEntries(live: Live, turn: Turn): ThreadEntry[]
  /** Whether the session's agent reads a message between two steps, stopping nothing. */
  takesBetweenSteps(live: Live): boolean
  cutThread(live: Live, entryId: string): void
  syncRunningSnapshot(): void
  /** Shows, saves and delivers what waits between sessions once it can go. */
  waitsAgain(live: Live): void
  /** The agent read the messages it took for its turn, or they went back to wait. */
  readSettled?(turn: Turn, items: HeldItem[], wasRead: boolean): void
}

/** Whether a call the user allowed still runs in the turn; one that went to the background ended. */
export function allowedCallRuns(session: SessionView, entries: readonly ThreadEntry[]): boolean {
  const background = callsRunningOn(session)
  return entries.some(
    (entry) =>
      entry.kind === 'tool' &&
      (entry.status === 'pending' || entry.status === 'in_progress') &&
      entry.question === undefined &&
      typeof entry.permissionResult === 'object' &&
      entry.permissionResult !== null &&
      // Codex keeps a question it got the answers to open until the turn ends.
      entry.permissionResult.questions === undefined &&
      (entry.permissionResult.kind === 'allow_once' ||
        entry.permissionResult.kind === 'allow_always') &&
      !background.has(entry.id),
  )
}

/**
 * Whether the turn runs calls other than a sleep, or a compaction, which waking it for a workflow's
 * next step would interrupt.
 */
function otherWorkRuns(live: Live, entries: readonly ThreadEntry[]): boolean {
  const background = callsRunningOn(live.thread.session)
  return entries.some(
    (entry) =>
      (entry.kind === 'compaction' && entry.status === 'in_progress') ||
      (entry.kind === 'tool' &&
        (entry.status === 'pending' || entry.status === 'in_progress') &&
        !background.has(entry.id) &&
        !live.interruptibleWaits.has(entry.id) &&
        !isSleepToolEntry(entry) &&
        // An answered user-input question keeps `status: 'pending'` until turn end because Codex
        // sends no item/completed for it; once settled it is no longer active tool work.
        !(
          entry.question !== undefined &&
          entry.permission === null &&
          entry.permissionResult !== null
        )),
  )
}

/** How a queued message is steered: one no person sent stops nothing. */
export function steerOptions(
  requeueContent: PromptOptions['requeueContent'],
  automatic: boolean,
): PromptOptions | undefined {
  if (!requeueContent && !automatic) return undefined
  return {
    ...(requeueContent ? { requeueContent } : {}),
    ...(automatic ? { betweenSteps: true as const } : {}),
  }
}

/** Whether these patches may have ended a call, after which a held message can go. */
export function endsCall(patches: readonly Patch[]): boolean {
  return patches.some(
    (patch) =>
      (patch.op === 'entry.update' &&
        (patch.changes as { status?: unknown }).status !== undefined) ||
      (patch.op === 'session.update' && patch.changes.background !== undefined),
  )
}

/** Puts messages back in front of those that wait, but behind the ones sent with `now`. */
export function backInLine(
  waiting: readonly QueuedPrompt[],
  back: readonly QueuedPrompt[],
): QueuedPrompt[] {
  const ids = new Set(back.map(({ id }) => id))
  const others = waiting.filter(({ id }) => !ids.has(id))
  const urgent = others.findIndex((item) => item.now !== true)
  const at = urgent === -1 ? others.length : urgent
  return [...others.slice(0, at), ...back, ...others.slice(at)]
}

export class StepMessages {
  constructor(private readonly host: StepMessagesHost) {}

  /** Whether a call the user allowed still runs, which no message without `now` may cut short. */
  allowedCallRuns(live: Live): boolean {
    if (!live.turn || live.turn.ended) return false
    return allowedCallRuns(live.thread.session, this.host.turnEntries(live, live.turn))
  }

  /** Whether waking the agent from a wait would cut short something else, or a call the user allowed. */
  wakingCuts(live: Live): boolean {
    if (!live.turn || live.turn.ended) return false
    return this.allowedCallRuns(live) || otherWorkRuns(live, this.host.turnEntries(live, live.turn))
  }

  /** Whether a message without `now` may join the turn; an agent that only waits has no step to cut. */
  mayJoin(live: Live): boolean {
    return (
      (live.thread.session.waitingBackground === true || this.host.takesBetweenSteps(live)) &&
      !this.allowedCallRuns(live)
    )
  }

  /** Follows messages the agent took until it read them, when it can tell. */
  follow(live: Live, items: HeldItem[], read: Promise<boolean> | null): void {
    const { turn } = live
    if (!turn || !read) return
    turn.unread = [...(turn.unread ?? []), ...items]
    this.host.syncRunningSnapshot()
    void read.then((wasRead) => {
      turn.unread = turn.unread?.filter((held) => !items.includes(held))
      // The end of the app puts them back from the snapshot, and a stopped session drops them.
      const back = !wasRead && !this.host.stopped() && !live.removing && !turn.suppressReport
      if (back) this.putBack(live, turn, items)
      this.host.readSettled?.(turn, items, !back)
      if (!this.host.stopped()) this.host.syncRunningSnapshot()
    })
  }

  private putBack(live: Live, turn: Turn, items: HeldItem[]): void {
    const entries = new Set(items.map(({ entryId }) => entryId))
    turn.reportEntryIds = turn.reportEntryIds?.filter((id) => !entries.has(id))
    const { order } = live.thread
    // They come in the thread again when they go; nothing that followed them is taken out for it.
    if (order.slice(-items.length).every((id) => entries.has(id))) {
      this.host.cutThread(live, items[0]!.entryId)
    }
    live.pendingInterSession = backInLine(
      live.pendingInterSession,
      items.map(({ item }) => item),
    )
    this.host.waitsAgain(live)
  }
}
