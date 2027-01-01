// Forking and rewinding: what a copy of a session carries over and where it is cut.

import { LOCALES } from '@shared/locale'
import { lastSwitchAt } from '@shared/rewind'
import { entryMessageId, type AgentId, type ThreadEntry, type ThreadState } from '@shared/thread'
import type { ForkPoint } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { PendingCarry, SessionRecord } from '../storage'
import { settled } from '../threads/model'

/**
 * Sentinel `PendingCarry.entryId` used when a same-agent session lost its backing transcript and
 * was renewed automatically; carries all entries before the next prompt without a takeover card.
 */
export const RECOVERED_CARRY_ID = '__recovered__'

/**
 * Antigravity 历史消息点降级分叉的 carry 标记前缀：紧随其后的是分叉提示 notice 的 entryId，
 * 以便首轮注入上下文时精准停在分叉点之前，且不属于跨智能体接管（保留源会话模型与模式配置）。
 */
export const FORK_CARRY_PREFIX = '__fork_carry__:'

const isForkCarry = (carry: PendingCarry | undefined): carry is PendingCarry =>
  carry !== undefined && carry.entryId.startsWith(FORK_CARRY_PREFIX)

export const forkCarryNoticeId = (carry: PendingCarry | undefined): string | null =>
  isForkCarry(carry) ? carry.entryId.slice(FORK_CARRY_PREFIX.length) : null

export const isTakeoverCarry = (carry: PendingCarry | undefined): carry is PendingCarry =>
  carry !== undefined && carry.entryId !== RECOVERED_CARRY_ID && !isForkCarry(carry)

/** What of its source's record no fork takes: where it came from, what waits in it and its place. */
const NOT_FORKED = [
  'bot',
  'botDelivery',
  'botResumedAt',
  'startedBy',
  'remoteStartedBy',
  'turnOrigin',
  'turnLevel',
  'turnRole',
  'botTurnRestore',
  'queue',
  'rewound',
  'noForkRewind',
  'carried',
  'pinnedAt',
  'pinScope',
  'archivedAt',
  'settledAt',
  'organizationRevision',
  'leftSubSessions',
  'routine',
  'task',
  'stepAllowedPaths',
  'stepPathBase',
  'interrupted',
  'sessionAlwaysAllow',
  'botOutsideOnly',
  'botDroppedCalls',
  'waitingDecisions',
  'memorySentAt',
  'promptPrefixRef',
  'promptPrefixSnapshot',
  'side',
] as const satisfies readonly (keyof SessionRecord)[]

/** With those, what a fork whose agent starts a conversation of its own leaves behind. */
export const NEW_CONVERSATION_DROPS = [
  'continued',
  'noRewind',
  'unarchivedAt',
  'draftedOn',
  'memorySentTo',
  'systemPromptSentTo',
  'suggestRoute',
] as const satisfies readonly (keyof SessionRecord)[]

/** The same for a fork another agent takes on, which starts at values of its own. */
export const OTHER_AGENT_DROPS = [
  ...NEW_CONVERSATION_DROPS,
  'branchLeafId',
  'configDir',
  'cache',
  'model',
  'config',
] as const satisfies readonly (keyof SessionRecord)[]

/** Takes off a fork's record what belongs to its source alone, and `more` with it. */
export function dropNotForked(
  record: SessionRecord,
  more: readonly (typeof OTHER_AGENT_DROPS)[number][] = [],
): void {
  for (const key of [...NOT_FORKED, ...more]) delete record[key]
}

/** The number in an entry id such as `e:12`, which the session's new ids count on from. */
export function idNumber(id: string): number {
  return Number(/^\w+:(\d+)$/.exec(id)?.[1] ?? 0)
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A title without the fork suffix the host adds, in any language it writes in. */
export function forkBase(title: string): string {
  const titleMark = '\u0001'
  const numberMark = '\u0002'
  for (const lng of LOCALES) {
    for (const marked of [
      t('session.forkTitle', { lng, title: titleMark }),
      t('session.forkTitleNumbered', { lng, title: titleMark, n: numberMark }),
    ]) {
      const pattern = escapeRegExp(marked).replace(titleMark, '(.+)').replace(numberMark, '\\d+')
      const match = new RegExp(`^${pattern}$`, 's').exec(title)
      if (match) return match[1]!
    }
  }
  return title
}

/** A fork's title: the first one in a project adds "(fork)", the later ones number it. */
export function forkTitle(base: string, taken: ReadonlySet<string>): string {
  const first = t('session.forkTitle', { title: base })
  if (!taken.has(first)) return first
  for (let n = 1; ; n++) {
    const numbered = t('session.forkTitleNumbered', { title: base, n })
    if (!taken.has(numbered)) return numbered
  }
}

/** The last agent message before the turn in progress, or undefined when it is the first turn. */
/** The agent that had the session when `entryId` was written, by the takeovers before it. */
export function writerOf(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  entryId: string,
  firstAgent: AgentId,
): AgentId {
  let agentId = firstAgent
  for (const id of thread.order) {
    if (id === entryId) break
    const entry = thread.byId[id]
    if (entry?.kind === 'takeover') agentId = entry.agentId
  }
  return agentId
}

/** The turns the thread holds before `entryId`, counted by the user's own messages. */
export function turnsBefore(thread: Pick<ThreadState, 'order' | 'byId'>, entryId: string): number {
  let turns = 0
  for (const id of thread.order) {
    if (id === entryId) break
    const entry = thread.byId[id]
    if (entry?.kind === 'user' && !entry.steered) turns++
  }
  return turns
}

export function replyBeforeTurn(thread: Pick<ThreadState, 'order' | 'byId'>): string | undefined {
  let i = thread.order.length - 1
  while (i >= 0) {
    const entry = thread.byId[thread.order[i]!]
    if (entry?.kind === 'user' && !entry.steered) break
    i--
  }
  for (i--; i >= 0; i--) {
    if (thread.byId[thread.order[i]!]?.kind === 'agent') return thread.order[i]
  }
  return undefined
}

const EXTERNAL_ENTRY_ID_PREFIX = /^(?:m|t|c|sm|p):/

/**
 * Isolates entries copied into a detached/carried session that will open a brand-new underlying
 * agent session: settles unfinished entries, remaps agent-external IDs (`m:`, `t:`, `c:`, `sm:`,
 * `p:`) to fresh host `e:<n>` IDs, preserves host entry IDs so `earlier[].endedAt` stays valid,
 * updates `after` references, and drops stale `agentRef` prompt refs.
 */
export function isolateCopiedEntries(
  entries: readonly ThreadEntry[],
  nextId: () => string,
): ThreadEntry[] {
  const idMap = new Map<string, string>()
  for (const entry of entries) {
    if (EXTERNAL_ENTRY_ID_PREFIX.test(entry.id)) {
      idMap.set(entry.id, nextId())
    }
  }
  return entries.map((raw) => {
    const entry = settled(raw)
    const nextEntryId = idMap.get(entry.id)
    const after =
      'after' in entry && typeof entry.after === 'string' ? idMap.get(entry.after) : undefined
    const drawingOf =
      entry.kind === 'tool' && entry.drawingOf ? idMap.get(entry.drawingOf) : undefined
    const dropAgentRef = entry.kind === 'user' && entry.agentRef !== undefined
    if (nextEntryId === undefined && !after && !drawingOf && !dropAgentRef) return entry
    const copy: Record<string, unknown> = { ...entry }
    if (nextEntryId !== undefined) copy.id = nextEntryId
    if (after !== undefined) copy.after = after
    if (drawingOf !== undefined) copy.drawingOf = drawingOf
    if (dropAgentRef) delete copy.agentRef
    return copy as unknown as ThreadEntry
  })
}

export function isForkCarriedNotice(entry: ThreadEntry | undefined): boolean {
  if (entry?.kind !== 'notice') return false
  return LOCALES.some(
    (lng) =>
      entry.title === t('notice.forkCarried.title', { lng }) ||
      entry.title === t('notice.sideApart.title', { lng }),
  )
}

/**
 * Index in `thread.order` of the latest boundary where a fresh underlying session took over via
 * carried context (a `takeover` entry, a `forkCarried` notice, or a `RECOVERED_CARRY_ID` prompt),
 * or -1 when the current underlying session owns the thread from the start.
 */
export function carriedBoundaryIndex(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  record: Pick<SessionRecord, 'carry' | 'carried' | 'rewound'>,
): number {
  let boundary = lastSwitchAt(thread)
  const noteIndex = (id: string | null | undefined): void => {
    if (!id) return
    const idx = thread.order.indexOf(id)
    if (idx > boundary) boundary = idx
  }
  const noteCarry = (carry: SessionRecord['carry']): void => {
    if (!carry) return
    if (carry.entryId === RECOVERED_CARRY_ID) {
      boundary = Math.max(boundary, thread.order.length)
    } else {
      noteIndex(forkCarryNoticeId(carry) ?? carry.entryId)
    }
  }
  noteCarry(record.carry)
  noteCarry(record.rewound?.carry)
  if (record.carried) {
    const { entryId, carry } = record.carried
    const forkNotice = forkCarryNoticeId(carry)
    if (carry.entryId === RECOVERED_CARRY_ID) {
      noteIndex(entryId)
    } else if (forkNotice !== null) {
      noteIndex(entryId)
      noteIndex(forkNotice)
    } else {
      noteIndex(carry.entryId)
    }
  }
  for (let i = thread.order.length - 1; i > boundary; i--) {
    if (isForkCarriedNotice(thread.byId[thread.order[i]!])) {
      boundary = i
      break
    }
  }
  return boundary
}

/**
 * Slices the thread through the target reply's turn and builds a native `ForkPoint` when the
 * reply carries a message id; returns null when the target ends the latest turn without
 * `forcePoint` (whole-session fork).
 */
export function forkSlice(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  entryId: string,
  forcePoint = false,
  fromIndex = 0,
): { entries: ThreadEntry[]; point: ForkPoint | null } | null {
  const entry = thread.byId[entryId]
  const at = thread.order.indexOf(entryId)
  if (entry?.kind !== 'agent' || at < 0) {
    throw new HostError('invalid_params', t('session.noForkPoint'))
  }
  let end = at + 1
  let sawTurnEnd = false
  while (end < thread.order.length) {
    const next = thread.byId[thread.order[end]!]
    if (
      (next?.kind === 'user' && !next.steered) ||
      next?.kind === 'takeover' ||
      (next?.kind === 'notice' && next.backgroundEnded) ||
      isForkCarriedNotice(next)
    ) {
      break
    }
    // An autonomous or post-compaction turn starting after `turn_end` begins a separate reply,
    // matching `turnsOf` in thread-items so earlier turns remain forkable without a user prompt.
    if (
      sawTurnEnd &&
      (next?.kind === 'agent' ||
        next?.kind === 'thought' ||
        next?.kind === 'tool' ||
        next?.kind === 'compaction')
    ) {
      break
    }
    if (next?.kind === 'turn_end') sawTurnEnd = true
    end++
  }
  // Only the message that ends its reply, since Claude Code's adapter forks at the message itself.
  if (thread.order.slice(at + 1, end).some((id) => thread.byId[id]?.kind === 'agent')) {
    throw new HostError('invalid_params', t('session.noForkPoint'))
  }
  if (end === thread.order.length && !forcePoint) return null
  const entries = thread.order.slice(0, end).map((id) => thread.byId[id]!)
  const messageId = entryMessageId(entryId)
  if (messageId === null) return { entries, point: null }
  // The adapters fall back to the text, the nth agent message with it, when the id is unknown.
  const start = Math.max(0, fromIndex)
  const occurrence = entries
    .slice(start, at + 1)
    .filter(
      (e) => e.kind === 'agent' && entryMessageId(e.id) !== null && e.markdown === entry.markdown,
    ).length
  return { entries, point: { messageId, text: entry.markdown, occurrence } }
}

export function rewindSessionStart(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  record: Pick<SessionRecord, 'carry' | 'carried' | 'rewound'>,
  at: number,
): number {
  let sessionStart = lastSwitchAt(thread) + 1
  for (let i = at - 1; i >= sessionStart; i--) {
    if (isForkCarriedNotice(thread.byId[thread.order[i]!])) {
      sessionStart = i + 1
      break
    }
  }
  if (record.carried) {
    const { entryId, carry } = record.carried
    if (carry.entryId === RECOVERED_CARRY_ID || forkCarryNoticeId(carry) !== null) {
      const carriedIdx = thread.order.indexOf(entryId)
      if (carriedIdx >= 0 && carriedIdx <= at) {
        sessionStart = Math.max(sessionStart, carriedIdx)
      }
    }
  }
  return sessionStart
}

/**
 * Resolves the native fork-based rewind anchor before the user prompt at index `at`:
 * - When `at` is the first user turn in the current underlying agent session (including after
 *   an agent switch or carried-context takeover), returns `{ isFirst: true, previousForkPoint: null }`.
 * - Otherwise locates the latest completed agent reply in the immediately preceding turn within
 *   the current underlying session and builds its `ForkPoint` via `forkSlice`.
 */
export function rewindForkAnchor(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  record: Pick<SessionRecord, 'carry' | 'carried' | 'rewound'>,
  at: number,
): { isFirst: boolean; previousForkPoint: ForkPoint | null } {
  const sessionStart = rewindSessionStart(thread, record, at)
  let prevUserAt = -1
  for (let i = at - 1; i >= sessionStart; i--) {
    const item = thread.byId[thread.order[i]!]
    if (item?.kind === 'user' && !item.steered) {
      prevUserAt = i
      break
    }
  }
  if (prevUserAt < 0) {
    return { isFirst: true, previousForkPoint: null }
  }
  let replyId: string | null = null
  for (let i = at - 1; i > prevUserAt; i--) {
    const id = thread.order[i]!
    const item = thread.byId[id]
    if (item?.kind === 'agent') {
      replyId = id
      break
    }
  }
  if (replyId === null) {
    return { isFirst: false, previousForkPoint: null }
  }
  try {
    const sliced = forkSlice(thread, replyId, true, sessionStart)
    return { isFirst: false, previousForkPoint: sliced?.point ?? null }
  } catch {
    return { isFirst: false, previousForkPoint: null }
  }
}

/**
 * A fork from a reply's agent message: the thread up to the end of its turn, and the fork point
 * that tells the agent where. Null in the latest turn, where the fork takes the whole session.
 */
export function forkCut(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  entryId: string,
  forcePoint = false,
): { entries: ThreadEntry[]; point: ForkPoint } | null {
  const sliced = forkSlice(thread, entryId, forcePoint)
  if (sliced === null) return null
  if (sliced.point === null) throw new HostError('invalid_params', t('session.noForkPoint'))
  return { entries: sliced.entries, point: sliced.point }
}
