// What a replay that did not finish puts back: the thread as it was, with what really happened
// while the history came in.

import { append } from '@shared/append'
import type { Patch, SessionView, ThreadEntry } from '@shared/thread'
import { ToolActivity } from '../session-activity'
import { newTurnScope, type TurnScope } from '../session-updates'
import type { SessionRecord } from '../storage'
import { settled } from '../threads/model'
import type { Live } from './live'

/** What Kettu itself changed in a thread while a replay ran, such as a request and its answer. */
export class OwnChanges {
  /** What changed of each entry, by its id: all of it for one that was added. */
  readonly entries = new Map<string, Partial<ThreadEntry>>()
  readonly added = new Set<string>()
  view: Partial<SessionView> = {}

  note(patches: readonly Patch[]): void {
    for (const patch of patches) {
      if (patch.op === 'entry.add') {
        this.entries.set(patch.entry.id, patch.entry)
        this.added.add(patch.entry.id)
      } else if (patch.op === 'entry.update') {
        const changes = { ...this.entries.get(patch.id), ...patch.changes } as Partial<ThreadEntry>
        this.entries.set(patch.id, changes)
      } else if (patch.op === 'session.update') {
        this.view = { ...this.view, ...patch.changes }
      }
    }
  }
}

export interface Restored {
  /** The entries from before, in their order. */
  entries: ThreadEntry[]
  /** Those of them that differ from before. */
  changed: Set<string>
  /** What came since, to go after them. */
  added: ThreadEntry[]
}

/** The entries of the cards that wait for the user. */
export function waitingCards(live: Live): Set<string> {
  const { origins, apps, setups, fileAccessRequests, ask } = live
  const cards = [origins, apps, setups, fileAccessRequests].flatMap((waits) => [...waits.values()])
  return new Set(ask ? [...cards, ask.entryId] : cards)
}

/** The cards that waited before and no longer do, as one timed out while its entry was gone. */
export function cardsOver(waited: ReadonlySet<string>, live: Live): Set<string> {
  const waiting = waitingCards(live)
  return new Set([...waited].filter((id) => !waiting.has(id)))
}

/** The entries from before with Kettu's own changes to them, and those Kettu added. */
export function withOwnChanges(
  before: readonly ThreadEntry[],
  now: Readonly<Record<string, ThreadEntry>>,
  own: OwnChanges | undefined,
  over: ReadonlySet<string>,
): Restored {
  const changed = new Set<string>()
  const entries = before.map((entry) => {
    const changes = own?.entries.get(entry.id)
    let shown = changes ? ({ ...entry, ...changes } as ThreadEntry) : entry
    if (over.has(entry.id)) shown = settled(shown, Date.now())
    if (shown !== entry) changed.add(entry.id)
    return shown
  })
  const known = new Set(before.map((entry) => entry.id))
  const added: ThreadEntry[] = []
  for (const id of own?.added ?? []) {
    if (!known.has(id)) added.push(now[id] ?? (own!.entries.get(id) as ThreadEntry))
  }
  return { entries, changed, added }
}

const contents = new WeakMap<ThreadEntry, string>()

/** What an entry says, whatever its id and state; the same for one entry replayed twice. */
function contentOf(entry: ThreadEntry): string {
  let content = contents.get(entry)
  if (content === undefined) contents.set(entry, (content = readContent(entry)))
  return content
}

function readContent(entry: ThreadEntry): string {
  switch (entry.kind) {
    case 'agent':
    case 'thought':
      return entry.markdown.trim()
    case 'user':
      return JSON.stringify(entry.content)
    case 'tool':
      return JSON.stringify([entry.toolKind, entry.title, entry.rawInput ?? null])
    default: {
      const said: Record<string, unknown> = { ...entry }
      for (const key of ['id', 'at', 'after', 'durationMs', 'status']) delete said[key]
      return JSON.stringify(said)
    }
  }
}

/** Whether `entry` is `old` once more; the last of a replay may be cut short. */
function sameEntry(old: ThreadEntry, entry: ThreadEntry, last: boolean): boolean {
  if (old.kind !== entry.kind) return false
  const was = contentOf(old)
  const is = contentOf(entry)
  if (was === is) return true
  if (old.kind !== 'agent' && old.kind !== 'thought') return false
  return (last && is !== '' && was.startsWith(is)) || goesOn(old, entry)
}

/** Whether `entry` is `old`, which still streamed, with more of its text. */
function goesOn(old: ThreadEntry, entry: ThreadEntry): boolean {
  return (
    (old.kind === 'agent' || old.kind === 'thought') &&
    entry.kind === old.kind &&
    old.streaming === true &&
    entry.markdown.length > old.markdown.length &&
    old.markdown !== '' &&
    entry.markdown.startsWith(old.markdown)
  )
}

/** `old` as far as `entry` says it got since; null when it says nothing newer. */
function further(old: ThreadEntry, entry: ThreadEntry): ThreadEntry | null {
  if (old.kind === 'tool' && entry.kind === 'tool') {
    const open = old.status === 'pending' || old.status === 'in_progress'
    // A request that still waits is settled by its answer, not by how a replay shows the call.
    if (!open || old.permission) return null
    if (entry.status !== 'completed' && entry.status !== 'failed') return null
    return {
      ...old,
      status: entry.status,
      content: entry.content.length > 0 ? entry.content : old.content,
      locations: entry.locations.length > 0 ? entry.locations : old.locations,
      ...(entry.structured ? { structured: entry.structured } : {}),
    }
  }
  if ((old.kind === 'agent' || old.kind === 'thought') && goesOn(old, entry)) {
    return { ...old, markdown: (entry as typeof old).markdown }
  }
  return null
}

/**
 * Adds what the agent sent about a subagent during the replay. Not every agent holds its live
 * messages until the history is in, so whatever the thread did not have is taken as new, and what
 * it had, under the same id or one of this replay, is not shown twice.
 */
export function withArrived(
  restored: Restored,
  now: readonly ThreadEntry[],
  before: Pick<SubagentBefore, 'state' | 'entries'>,
  changes: OwnChanges | undefined,
): Restored {
  const { positions, windowFrom, childRunning } = before.state
  const entries = new Map(restored.entries.map((entry) => [entry.id, entry]))
  const changed = new Set(restored.changed)
  const own = new Set(restored.added.map((entry) => entry.id))
  const left = new Map(before.entries.map((entry) => [entry.id, entry]))
  // A thread that was empty, or holds only its recent part, says nothing of older history.
  let reached = before.entries.length > 0 ? windowFrom === 0 : childRunning
  const added: ThreadEntry[] = []
  now.forEach((entry, i) => {
    if (own.has(entry.id)) {
      added.push(entry)
      return
    }
    let id: string | undefined = entry.id
    if (!entries.has(id)) {
      if (positions.has(id)) return
      id = undefined
      for (const old of left.values()) {
        // One with a request of its own is that request's card, whatever it looks like.
        if (changes?.entries.has(entry.id)) break
        if (!sameEntry(old, entry, i === now.length - 1)) continue
        id = old.id
        break
      }
    }
    if (id === undefined) {
      if (reached) added.push(entry)
      return
    }
    reached = true
    left.delete(id)
    const newer = further(entries.get(id)!, entry)
    if (!newer) return
    entries.set(id, newer)
    changed.add(id)
  })
  const shown = new Set(added.map((entry) => entry.id))
  append(
    added,
    restored.added.filter((entry) => !shown.has(entry.id)),
  )
  return { entries: [...entries.values()], changed, added }
}

/** The parts of a subagent's `Live` a replay changes beside its entries and view. */
const STATE = [
  'scope',
  'mentioned',
  'childRunning',
  'childStartedAt',
  'activity',
  'positions',
  'windowFrom',
  'nextPos',
  'lateLoads',
  'dirty',
  'sessionDirty',
  'rewrite',
  'partial',
  'emptyReplay',
  'pendingWorkflowResults',
  'keeper',
  'replayWorkflowResults',
  'replayPlanItems',
  'lastCompletedRequest',
  'errorSeen',
] as const satisfies readonly (keyof Live)[]

type SubagentState = Pick<Live, (typeof STATE)[number]>

/** A subagent that was in memory before a replay. */
export interface SubagentBefore {
  live: Live
  entries: ThreadEntry[]
  view: SessionView
  record: RecordBefore
  cards: Set<string>
  state: SubagentState
  writeFailures: number
  unloading: boolean
}

/** The parts of a subagent's record its parent's history sets. */
type RecordBefore = Pick<SessionRecord, 'description' | 'titleSource' | 'agentWorktree'>

export function recordBefore(record: SessionRecord): RecordBefore {
  const { description, titleSource, agentWorktree } = record
  return { description, titleSource, agentWorktree }
}

export function restoreRecord(
  record: SessionRecord,
  before: RecordBefore,
  keepTitle = false,
): void {
  record.description = before.description
  if (before.agentWorktree) record.agentWorktree = before.agentWorktree
  else delete record.agentWorktree
  if (keepTitle) return
  if (before.titleSource === undefined) delete record.titleSource
  else record.titleSource = before.titleSource
}

export function subagentBefore(live: Live): SubagentBefore {
  const state = Object.fromEntries(STATE.map((key) => [key, live[key]])) as SubagentState
  return {
    live,
    entries: live.thread.order.map((id) => live.thread.byId[id]!),
    view: { ...live.thread.session },
    record: recordBefore(live.record),
    cards: waitingCards(live),
    // The reset of the thread empties these in place.
    state: {
      ...state,
      positions: new Map(live.positions),
      lateLoads: new Map(live.lateLoads),
      dirty: new Set(live.dirty),
    },
    writeFailures: live.writeFailures,
    unloading: live.unloadTimer !== null,
  }
}

/** Keeps the calls a subagent runs, with when they began, from the reset of its thread. */
export function setActivityAside(live: Live): void {
  live.activity = new ToolActivity()
}

/**
 * Puts back what a reset thread had beside its entries, which are in it again. The scope is the one
 * from before, which `joinScopes` completes once the entries that came since are there as well.
 */
export function restoreState(live: Live, before: SubagentBefore, changed: Iterable<string>): void {
  Object.assign(live, before.state)
  for (const id of changed) live.dirty.add(id)
  // A write under way as the replay began failed since, so nothing says what the store has.
  if (live.writeFailures > before.writeFailures) live.rewrite = true
}

/** The scope from before, with what the entries that came since are known by. */
export function joinScopes(before: TurnScope, since: TurnScope, live: Live): TurnScope {
  const joined = newTurnScope()
  joined.planId = before.planId
  if (since.planId !== null && since.planId in live.thread.byId) joined.planId = since.planId
  for (const key of ['thoughts', 'thoughtStarts'] as const) {
    for (const [id, at] of since[key]) if (id in live.thread.byId) joined[key].set(id, at)
    for (const [id, at] of before[key]) joined[key].set(id, at)
  }
  for (const key of ['messages', 'tools', 'compactions', 'sessionMessages', 'plans'] as const) {
    for (const [name, id] of since[key]) if (id in live.thread.byId) joined[key].set(name, id)
    for (const [name, id] of before[key]) joined[key].set(name, id)
  }
  for (const id of since.claimed) if (id in live.thread.byId) joined.claimed.add(id)
  for (const id of before.claimed) joined.claimed.add(id)
  return joined
}
