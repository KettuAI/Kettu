// Where a comment thread stands, as its card, its pin and its popover say it, and the pins a page
// shows for the threads.

import {
  commentPinState,
  commentStatus,
  isPending,
  type CommentAnchor,
  type CommentThread,
} from '@shared/artifact-comments'
import { DOCUMENT_ENTRY } from '@shared/artifact-document-anchors'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import type { Pin } from '@shared/artifact-runtime/page-messages'
import type { VersionSummary } from '@shared/artifacts'
import { errorMessage } from '@renderer/lib/host'
import type { ShownVersion } from './use-artifact'

export { commentPinState }

/** Where a thread stands, in the order a person reads them. */
export type ThreadState =
  | { kind: 'notSent' }
  | { kind: 'waiting' }
  | { kind: 'changing' }
  | { kind: 'needsReply' }
  | { kind: 'changed' }
  | { kind: 'gone' }
  | { kind: 'resolved'; version: number | null }

/**
 * The version that was the latest when `at` came: the one a thread was resolved in. The host keeps
 * no such version, so it is derived from the host's own times alone, the thread's and the versions',
 * and reads the same on every client.
 */
export function versionAt(versions: readonly VersionSummary[] | null, at: number): number | null {
  if (!versions) return null
  return versions.find((v) => v.createdAt <= at)?.version ?? versions.at(-1)?.version ?? null
}

export function threadState(
  thread: CommentThread,
  versions: readonly VersionSummary[] | null,
  activeThreadIds?: ReadonlySet<string> | null,
): ThreadState {
  if (thread.resolvedAt !== null) {
    return { kind: 'resolved', version: versionAt(versions, thread.resolvedAt) }
  }
  const status = commentStatus(thread, activeThreadIds)
  switch (status) {
    case 'changed':
      return { kind: 'changed' }
    case 'changing':
      return { kind: 'changing' }
    case 'asks':
      return { kind: 'needsReply' }
    case 'waiting':
      return { kind: 'waiting' }
    case 'draft':
    default:
      return thread.anchor.missing ? { kind: 'gone' } : { kind: 'notSent' }
  }
}

/** Each thread's number, the same on its pin and its card: its place among them, oldest first. */
export function threadNumbers(threads: readonly CommentThread[]): Map<string, number> {
  return new Map(threads.map((thread, i) => [thread.id, i + 1]))
}

/** Open threads ordered by review urgency: asks -> changed -> changing/waiting -> draft, then oldest first by pin number. */
export function openOrder(
  threads: readonly CommentThread[],
  activeThreadIds?: ReadonlySet<string> | null,
): CommentThread[] {
  const rank = (thread: CommentThread): number => {
    const status = commentStatus(thread, activeThreadIds)
    if (status === 'asks') return 0
    if (status === 'changed') return 1
    if (status === 'changing') return 2
    if (status === 'waiting') return 3
    return 4
  }
  const index = new Map(threads.map((thread, i) => [thread.id, i]))
  return threads
    .filter((thread) => thread.resolvedAt === null)
    .toSorted((a, b) => rank(a) - rank(b) || (index.get(a.id) ?? 0) - (index.get(b.id) ?? 0))
}

export type OpenCommentGroupKey = 'asks' | 'changed' | 'working' | 'draft'

export interface OpenCommentGroup {
  key: OpenCommentGroupKey
  threads: CommentThread[]
}

/** Groups open threads into the 4 right-card sections, omitting empty groups. */
export function groupOpenThreads(
  threads: readonly CommentThread[],
  activeThreadIds?: ReadonlySet<string> | null,
): OpenCommentGroup[] {
  const asks: CommentThread[] = []
  const changed: CommentThread[] = []
  const working: CommentThread[] = []
  const draft: CommentThread[] = []
  for (const thread of threads) {
    if (thread.resolvedAt !== null) continue
    const status = commentStatus(thread, activeThreadIds)
    if (status === 'asks') asks.push(thread)
    else if (status === 'changed') changed.push(thread)
    else if (status === 'changing' || status === 'waiting') working.push(thread)
    else draft.push(thread)
  }
  const groups: OpenCommentGroup[] = []
  if (asks.length > 0) groups.push({ key: 'asks', threads: asks })
  if (changed.length > 0) groups.push({ key: 'changed', threads: changed })
  if (working.length > 0) groups.push({ key: 'working', threads: working })
  if (draft.length > 0) groups.push({ key: 'draft', threads: draft })
  return groups
}

export interface ResolvedCommentGroup {
  version: number | null
  threads: CommentThread[]
}

/** Groups resolved threads by the version they were resolved in, newest version first. */
export function groupResolvedThreads(
  threads: readonly CommentThread[],
  versions: readonly VersionSummary[] | null,
): ResolvedCommentGroup[] {
  const byVersion = new Map<number | null, CommentThread[]>()
  for (const thread of threads) {
    if (thread.resolvedAt === null) continue
    const ver = versionAt(versions, thread.resolvedAt)
    const list = byVersion.get(ver)
    if (list) list.push(thread)
    else byVersion.set(ver, [thread])
  }
  return [...byVersion.entries()]
    .sort(([a], [b]) => {
      if (a === b) return 0
      if (a === null) return 1
      if (b === null) return -1
      return b - a
    })
    .map(([version, list]) => ({ version, threads: list }))
}

/**
 * The pins each page of the version shows: open threads, and resolved ones too while the Resolved
 * tab is on, a thread whose element is gone waiting dashed on its page.
 */
export function pinsFor(
  threads: readonly CommentThread[] | null,
  shown: ShownVersion,
  options: {
    resolved: boolean
    active: string | null
    activeThreadIds?: ReadonlySet<string> | null
    heldIds?: ReadonlySet<string> | null
  },
): (page: number | null) => Pin[] {
  const all = threads ?? []
  const numbers = threadNumbers(all)
  const showing = all.filter((thread) =>
    options.resolved ? thread.resolvedAt !== null : thread.resolvedAt === null,
  )
  return (page) =>
    showing.flatMap((thread) => {
      const { anchor } = thread
      const canvasPage = page === null ? null : (shown.canvas?.pages[page] ?? null)
      if (page !== null && anchor.page?.number !== canvasPage?.number) return []
      // A frame shows its page's own file, or the entry page of an old canvas; an element of
      // another file pins its page.
      const file = canvasPage?.file ?? ARTIFACT_ENTRY
      const wrongFile = anchor.path !== file
      const pinState = wrongFile ? 'gone' : commentPinState(thread, options.activeThreadIds)
      const lost = wrongFile || pinState === 'gone'
      const pin: Pin = {
        n: numbers.get(thread.id) ?? 0,
        src: wrongFile || anchor.missing ? null : anchor.offset,
        answered: pinState === 'waiting',
        state: pinState,
      }
      if (!wrongFile && (anchor.offset === null || anchor.missing)) {
        if (anchor.point) pin.point = anchor.point
        else if (anchor.area) pin.point = { x: anchor.area.x + anchor.area.w, y: anchor.area.y }
      }
      if (thread.resolvedAt !== null) pin.kind = 'done'
      else if (lost) pin.kind = 'lost'
      if (pinState === 'draft' && options.heldIds?.has(thread.id)) pin.held = true
      if (thread.id === options.active) pin.active = true
      return [pin]
    })
}

/**
 * Which single-thread send action a row's menu offers: unsent open threads can be sent on their
 * own, and already-sent open threads (including legacy reopened rows) can be sent again.
 */
export function rowSendKind(
  thread: CommentThread,
  tab: 'open' | 'resolved',
): 'sendOnly' | 'sendAgain' | null {
  if (tab !== 'open' || thread.resolvedAt !== null) return null
  return isPending(thread) ? 'sendOnly' : 'sendAgain'
}

/** Action kinds shown in a CommentsCard row's overflow (`⋯`) menu, in display order. */
export type ThreadRowActionKind =
  'locate' | 'view' | 'sendOnly' | 'sendAgain' | 'resolve' | 'reopen' | 'delete'

/**
 * The overflow menu actions for one row in `CommentsCard`, aligned with its Open / Resolved state
 * and the host's capabilities.
 */
export function threadRowMenuKinds(
  thread: CommentThread,
  tab: 'open' | 'resolved',
  options: { canResolve: boolean; canDelete: boolean },
): ThreadRowActionKind[] {
  const actions: ThreadRowActionKind[] = []
  const canLocate =
    !thread.anchor.missing &&
    (thread.anchor.offset !== null || thread.anchor.page !== null || thread.anchor.tag !== null)
  actions.push(canLocate ? 'locate' : 'view')
  const send = rowSendKind(thread, tab)
  if (send) actions.push(send)
  if (options.canResolve) {
    if (tab === 'open' && thread.resolvedAt === null) actions.push('resolve')
    else if (tab === 'resolved' && thread.resolvedAt !== null) actions.push('reopen')
  }
  if (options.canDelete) actions.push('delete')
  return actions
}

/** A diagram's nodes are told by their ids, since any number of them may say the same words. */
function sameNodes(a: CommentAnchor['nodes'], b: NonNullable<CommentAnchor['nodes']>): boolean {
  return (
    !!a &&
    a.page === b.page &&
    a.ids.length === b.ids.length &&
    a.ids.every((id) => b.ids.includes(id))
  )
}

/**
 * Finds an existing open, anchored thread on the same element as `anchor`:
 * - For source-anchored elements (`offset !== null`), matches exact `(path, page.number, offset)`
 *   so clicking a distinct child element still starts a new draft.
 * - For script-rendered or slide elements (`offset === null`), matches exact
 *   `(path, page.number, tag, text)`.
 * Prefers `preferredId` if it matches; otherwise returns the newest matching open thread.
 */
export function matchingOpenThread(
  threads: readonly CommentThread[],
  anchor: CommentAnchor,
  preferredId: string | null = null,
): CommentThread | null {
  // Blank-spot point clicks and area drags always create a fresh comment rather than reusing one.
  if (anchor.point || anchor.area) return null
  const page = anchor.page?.number ?? null
  let fallback: CommentThread | null = null
  for (const thread of threads) {
    if (thread.resolvedAt !== null || thread.anchor.missing) continue
    if (thread.anchor.point || thread.anchor.area) continue
    if (thread.anchor.path !== anchor.path) continue
    if ((thread.anchor.page?.number ?? null) !== page) continue
    const sameElement =
      anchor.offset !== null
        ? thread.anchor.offset === anchor.offset
        : thread.anchor.offset === null &&
          thread.anchor.tag === anchor.tag &&
          (anchor.nodes
            ? sameNodes(thread.anchor.nodes, anchor.nodes)
            : anchor.tag === null || thread.anchor.text === anchor.text)
    if (!sameElement) continue
    if (preferredId !== null && thread.id === preferredId) return thread
    fallback = thread
  }
  return fallback
}

/** Whether `DocumentSheet` renders a pin for `thread` and can open it inline under its block. */
export function canInlineDocThread(
  thread: CommentThread,
  options: { latest: boolean; commentsOpen: boolean; showResolved?: boolean },
): boolean {
  const allowedResolved = options.showResolved ? true : thread.resolvedAt === null
  const status = commentStatus(thread)
  const keepDespiteMissing = thread.resolvedAt === null && status !== 'draft'
  return (
    options.latest &&
    options.commentsOpen &&
    allowedResolved &&
    thread.anchor.path === DOCUMENT_ENTRY &&
    thread.anchor.offset !== null &&
    (!thread.anchor.missing || keepDespiteMissing)
  )
}

/** Whether `DeckSheet` renders a pin for `thread` on its slide and can open it inline there. */
export function canInlineDeckThread(
  thread: CommentThread,
  options: { latest: boolean; commentsOpen: boolean; slideCount: number; showResolved?: boolean },
): boolean {
  const slide = thread.anchor.page?.number ?? null
  const allowedResolved = options.showResolved ? true : thread.resolvedAt === null
  return (
    options.latest &&
    options.commentsOpen &&
    allowedResolved &&
    thread.anchor.path === ARTIFACT_ENTRY &&
    slide !== null &&
    slide >= 1 &&
    slide <= options.slideCount
  )
}

/** Whether `WorkbookSheet` renders a pin for `thread` on its cells and can open it inline there. */
export function canInlineBookThread(
  thread: CommentThread,
  options: { latest: boolean; commentsOpen: boolean; showResolved?: boolean },
): boolean {
  const allowedResolved = options.showResolved ? true : thread.resolvedAt === null
  return (
    options.latest &&
    options.commentsOpen &&
    allowedResolved &&
    thread.anchor.path === ARTIFACT_ENTRY &&
    thread.anchor.tag === 'cells' &&
    thread.anchor.page !== null &&
    thread.anchor.page.number >= 1 &&
    !thread.anchor.missing
  )
}

/** Whether `DiagramSheet` renders a pin for `thread` on its nodes and can open it inline there. */
export function canInlineDiagramThread(
  thread: CommentThread,
  options: { latest: boolean; commentsOpen: boolean; showResolved?: boolean },
): boolean {
  const allowedResolved = options.showResolved ? true : thread.resolvedAt === null
  return (
    options.latest &&
    options.commentsOpen &&
    allowedResolved &&
    !!thread.anchor.nodes &&
    !thread.anchor.missing
  )
}

/** Result of toggling one thread or a Shift-click range inside the visible comments list. */
export interface ThreadSelectionUpdate {
  selected: Set<string>
  anchorId: string | null
}

/**
 * Toggles `targetId` in `selected`, or applies its toggled state across the contiguous visible
 * range between `anchorId` and `targetId` when `shiftKey` is held and `anchorId` is still visible.
 */
export function toggleThreadSelection(
  selected: ReadonlySet<string>,
  orderedIds: readonly string[],
  targetId: string,
  anchorId: string | null,
  shiftKey: boolean,
): ThreadSelectionUpdate {
  const next = new Set(selected)
  const wantSelected = !selected.has(targetId)
  if (shiftKey && anchorId !== null) {
    const from = orderedIds.indexOf(anchorId)
    const to = orderedIds.indexOf(targetId)
    if (from >= 0 && to >= 0) {
      const start = Math.min(from, to)
      const end = Math.max(from, to)
      for (let i = start; i <= end; i++) {
        const id = orderedIds[i]!
        if (wantSelected) next.add(id)
        else next.delete(id)
      }
      return { selected: next, anchorId }
    }
  }
  if (wantSelected) next.add(targetId)
  else next.delete(targetId)
  return { selected: next, anchorId: targetId }
}

/** Selects every thread id currently shown in the filtered list. */
export function selectAllVisible(orderedIds: readonly string[]): Set<string> {
  return new Set(orderedIds)
}

/** Drops selected ids that are no longer present in the currently visible list. */
export function pruneSelection(
  selected: ReadonlySet<string>,
  visibleIds: readonly string[],
): Set<string> {
  const visible = new Set(visibleIds)
  const next = new Set<string>()
  for (const id of selected) {
    if (visible.has(id)) next.add(id)
  }
  return next
}

/** Selection counts and checkbox state derived from the currently visible list. */
export function selectionSummary(
  visibleIds: readonly string[],
  selected: ReadonlySet<string>,
): { count: number; total: number; allSelected: boolean; someSelected: boolean } {
  const total = visibleIds.length
  let count = 0
  for (const id of visibleIds) {
    if (selected.has(id)) count += 1
  }
  return {
    count,
    total,
    allSelected: total > 0 && count === total,
    someSelected: count > 0 && count < total,
  }
}

/** Aggregated outcome of a sequential batch operation over comment threads. */
export interface BatchThreadOpResult {
  succeededIds: string[]
  failedIds: string[]
  firstError: string | null
}

/**
 * Runs an async operation over each thread sequentially so host SQLite writes do not contend,
 * continuing past individual failures and reporting both succeeded and failed ids.
 */
export async function runBatchThreadOp(
  threads: readonly CommentThread[],
  op: (thread: CommentThread) => Promise<void>,
  formatError: (reason: unknown) => string = errorMessage,
): Promise<BatchThreadOpResult> {
  const succeededIds: string[] = []
  const failedIds: string[] = []
  let firstError: string | null = null
  for (const thread of threads) {
    try {
      await op(thread)
      succeededIds.push(thread.id)
    } catch (reason) {
      failedIds.push(thread.id)
      if (firstError === null) firstError = formatError(reason)
    }
  }
  return { succeededIds, failedIds, firstError }
}
