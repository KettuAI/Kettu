// A Routine bound to one of the user's own sessions sends each run's prompt into it. What the
// session tells the Routine of the turns that carry those prompts, and which sessions may take one.

import type { BotSessionRef } from '@shared/bots'
import { ownsRoutineRuns, type RoutineTargetLoss } from '@shared/routine-target'
import type { PermissionScope } from '@shared/routines'
import type { FromSession, QueuedPrompt, StopReason } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { RoutineDropReason, RoutineSessionHooks } from '../routines/hooks'
import type { SessionRecord } from '../storage'
import type { HeldItem } from './running-file'
import type { Live, Turn } from './live'

/** How a Routine's prompt went into its session; `busy` leaves it with the Routine to try again. */
export type RoutineDelivered = 'sent' | 'steered' | 'busy'

type Hooks = RoutineSessionHooks | null | undefined

/**
 * Why a session can take no Routine's prompt; null when it can. Only the user's own sessions and a
 * Bot's private chat with the owner take one: never a run's, a step's, a helper's or a chat other
 * people write in.
 */
export function routineTargetRefusal(
  record: Pick<SessionRecord, 'origin'> & {
    bot?: BotSessionRef | null
    worktree?: { removed?: string }
  },
  archived: boolean,
): RoutineTargetLoss | null {
  if (archived) return 'archived'
  if (record.worktree?.removed === 'branch') return 'refused'
  return ownsRoutineRuns(record.origin, record.bot) ? null : 'refused'
}

export function routineTargetError(reason: RoutineTargetLoss): HostError {
  if (reason === 'deleted') return new HostError('not_found', t('routines.target.deleted'))
  if (reason === 'archived') return new HostError('restricted', t('routines.target.archived'))
  return new HostError('restricted', t('routines.target.refused'))
}

/** No mode of the session's agent holds a turn to the Routine's level: only the run fails. */
export function routineTooWide(): HostError {
  return new HostError('invalid_params', t('routines.target.tooWide'))
}

/** The scope Kettu answers a lowered turn's requests in: a Routine's keeps its own web setting. */
export function routineTurnScope(
  scope: PermissionScope | null,
  item: QueuedPrompt,
): PermissionScope | null {
  const routine = item.from?.routine
  return scope && routine ? { ...scope, web: scope.web && routine.web } : scope
}

/**
 * Throws unless the session takes `from`'s Routine prompt. A bound run's prompt goes into the
 * user's own session or a Bot's private chat held to the Routine's level like a Bot's message:
 * started at once when the session is idle, or with `steer` joined to its running turn when no
 * lowering is needed. `busy` sends nothing: the Routine keeps the prompt until the session's turn
 * ends, so none waits in the session across a restart.
 */
export function assertRoutineTarget(
  record: Parameters<typeof routineTargetRefusal>[0] | undefined,
  archived: boolean,
  from: FromSession,
): void {
  const refused = record ? routineTargetRefusal(record, archived) : 'deleted'
  if (refused !== null || !from.routine) throw routineTargetError(refused ?? 'refused')
}

/** A Routine's prompt as the channel between sessions carries it. */
export function routineItem(id: string, text: string, from: FromSession, at: number): QueuedPrompt {
  return { id, content: [{ type: 'text', text }], at, from, interSessionKind: 'directive' }
}

/** Whether the item still waits in the queue; one held while its session attaches is under way. */
export function waitsInQueue(live: Live, itemId: string): boolean {
  return !live.deliveringInterSession && live.pendingInterSession.some((item) => item.id === itemId)
}

/** Takes the item off the session's channel; false when it was not there. */
export function withoutItem(live: Live, itemId: string): boolean {
  const left = live.pendingInterSession.filter((item) => item.id !== itemId)
  if (left.length === live.pendingInterSession.length) return false
  live.pendingInterSession = left
  return true
}

/** The Routine run a queued message carries, if it carries one. */
function runOf(item: QueuedPrompt): string | null {
  return item.from?.routine?.runId ?? null
}

/** Whether `item` is a Routine's prompt whose run ended meanwhile, so it goes unsent. */
export function isStaleRoutineItem(hooks: Hooks, item: QueuedPrompt): boolean {
  const runId = runOf(item)
  return runId !== null && hooks?.isBoundRunActive?.(runId) !== true
}

/** Nothing can hold these items' session to their Routine's level: their runs fail. */
export function dropRoutineRuns(hooks: Hooks, items: readonly QueuedPrompt[]): void {
  for (const item of items) failRoutineRun(hooks, item, 'tooWide')
}

/** Fails the run `item` carries, for `why`; false when it carries none. */
export function failRoutineRun(hooks: Hooks, item: QueuedPrompt, why: RoutineDropReason): boolean {
  const runId = runOf(item)
  if (runId !== null) hooks?.boundDropped?.(runId, why)
  return runId !== null
}

/** The turn carries these items: the Routine's runs among them work from now on. */
export function noteRoutineTurn(
  hooks: Hooks,
  turn: Turn | null,
  items: readonly HeldItem[] | readonly QueuedPrompt[],
  joined: boolean,
): void {
  if (!turn || turn.ended) return
  for (const entry of items) {
    const item = 'item' in entry ? entry.item : entry
    const runId = runOf(item)
    if (runId === null) continue
    const runs = (turn.routineRuns ??= [])
    if (runs.some((run) => run.runId === runId)) continue
    runs.push({ itemId: item.id, runId, joined })
    hooks?.boundTurnStarted?.(runId, joined)
  }
}

/** The turn a bound run's prompt started asks the user, or no longer does: the run waits too. */
export function noteRoutineWait(hooks: Hooks, live: Live, waiting: boolean): void {
  if (live.record.origin === 'routine') return
  if (waiting && !live.turn?.routineRuns?.some((run) => !run.joined)) return
  hooks?.waiting(live.id, waiting)
}

function report(
  hooks: Hooks,
  turn: Turn,
  run: NonNullable<Turn['routineRuns']>[number],
  answer: () => string | null,
  changes: () => string[],
): void {
  const end = turn.routineEnd
  if (!end) return
  // A turn it joined is someone else's: its answer and its edits are not the run's to keep.
  hooks?.boundTurnEnded?.(run.runId, {
    stopReason: end.stopReason,
    error: end.stopReason === null ? { message: t('routines.target.turnFailed') } : null,
    output: run.joined ? null : answer(),
    usage: null,
    changedFiles: run.joined ? [] : changes(),
  })
}

/**
 * The turn ended: each Routine run it carries ends with it, except one whose message the agent
 * has not read yet, which ends once it is read or goes back to wait for a turn of its own. The
 * session itself may take a waiting run now.
 */
export function endRoutineTurn(
  hooks: Hooks,
  sessionId: string,
  turn: Turn,
  stopReason: StopReason | null,
  answer: () => string | null,
  changes: () => string[],
): void {
  if (turn.routineRuns?.length) {
    turn.routineEnd = { stopReason }
    const unread = new Set((turn.unread ?? []).map(({ item }) => item.id))
    for (const run of turn.routineRuns) {
      if (!unread.has(run.itemId)) report(hooks, turn, run, answer, changes)
      else hooks?.boundTurnLeft?.(run.runId, false)
    }
  }
  hooks?.targetIdle?.(sessionId)
}

/** Whether the agent read the messages it took between steps, which `endRoutineTurn` waited on. */
export function settleRoutineRead(
  hooks: Hooks,
  turn: Turn,
  items: readonly HeldItem[],
  wasRead: boolean,
): void {
  const ids = new Set(items.map(({ item }) => item.id))
  const runs = turn.routineRuns?.filter((run) => ids.has(run.itemId)) ?? []
  if (runs.length === 0) return
  // Put back to wait for a turn of its own, the message starts that turn later.
  if (!wasRead) {
    turn.routineRuns = turn.routineRuns?.filter((run) => !ids.has(run.itemId))
    for (const run of runs) hooks?.boundTurnLeft?.(run.runId, true)
    return
  }
  const none = (): null => null
  const noFiles = (): string[] => []
  for (const run of runs) report(hooks, turn, run, none, noFiles)
}
