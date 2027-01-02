import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { flushSync } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { lazySoon } from '@renderer/components/lazy-part'
import type { ToastId } from '@renderer/components/affect/toaster'
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  useMessageScroller,
  useMessageScrollerScrollable,
  MessageScrollerViewport,
} from '@renderer/components/ui/message-scroller'
import { ThemeRegionBackground } from '@renderer/components/theme-region-background'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { dismissToast, showToast } from '@renderer/components/ui/toast'
import { BotLastSyncLine } from '@renderer/features/bots/bot-last-sync-line'
import { GroupChatIntro } from '@renderer/features/bots/group-chat-intro'
import { SwarmThreadApprovals } from '@renderer/features/swarm/swarm-thread-approval'
import { useLaunchContent } from '@renderer/lib/launch-content'
import { cn } from '@renderer/lib/utils'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { useFindStore } from '@renderer/stores/find'
import { REVEAL_TTL_MS, useRevealStore } from '@renderer/stores/reveal'
import { useSettingsStore } from '@renderer/stores/settings'
import { isThreadWidthDragging, onThreadWidthDragEnd } from '@renderer/stores/thread-width'
import {
  collapseHistoryGap,
  loadForJump,
  loadGap,
  loadOlder,
  useThreadsStore,
  type HistoryGapDirection,
} from '@renderer/stores/threads'
import { useViewStore } from '@renderer/stores/view'
import { createShellResizeDeferrer, isShellResizing } from '@renderer/features/shell/shell-resize'
import { EachVisit } from '@renderer/features/split/each-visit'
import { allPanes } from '@renderer/features/split/layout'
import { Entry } from './entries/entry'
import { EmptyReply } from './entries/empty-reply'
import { ReplyFooter } from './entries/message-actions'
import { RunGroup } from './entries/run-group'
import { SshRunGroup } from './entries/ssh-run-group'
import { ToolGroup } from './entries/tool-group'
import { TurnStepsGroup } from './entries/turn-steps-group'
import { resetTurnStepsExpanded } from './entries/turn-steps-model'
import { FindInSession } from './find/find-in-session'
import { JumpToLatest } from './jump-to-latest'
import { LimitReachedNotice } from './limit-reached-part'
import { AutoArchivedThreadBar } from './session-states'
import { useSideChat } from '@renderer/features/side-window/side-context'
import { SideMarks } from '@renderer/features/side-window/side-slot'
import { MessageOutline } from './outline/message-outline'
import { RevealTarget } from './outline/reveal-target'
import { hoverReply } from './reply-hover'
import { ReplyMarks } from './reply-marks'
import { attachScrollSteady, type ScrollSteady } from './scroll-steady'
import { SubSessionStart } from './subagent/sub-session-start'
import {
  attachReturnAnchor,
  attachScaleHold,
  distanceFromEnd,
  END_KEY_MS,
  END_SEEN_MS,
  isLoadOlderAutoPaused,
  itemAtTop,
  followReading,
  placeAtTop,
  nearStartAction,
  READER_SCROLL_MS,
  readingPosition,
  SCROLL_INTENT_KEYS,
  STICK_TO_BOTTOM_THRESHOLD,
  syncViewportScrollFollow,
  turnsThreadUp,
  type ReadingPosition,
  type ScaleHold,
  type ScrollbarHold,
  type ViewportScrollFollowState,
} from './reading-position'
import { playEntrance, type Entrance } from './thread-entrance'
import { estimateStyleFor, onTextLayoutChange, placeholderStyleFor } from './thread-item-height'
import { TurnStatus } from './turn-status'
import { useSelectedText } from './use-selected-text'
import {
  buildItems,
  estimateOf,
  findItemForEntry,
  isSshRun,
  lastSent,
  lastWork,
  replyKeys,
  type Item,
  type TurnStepChild,
} from './thread-items'
import { useThreadOrder } from './thread-order'
import { WorkflowPlacesContext } from './workflow-places'
import {
  advanceGapForViewport,
  computeIdleWindow,
  computeInitialShownFrom,
  expandWindowForScroll,
  findVisibleIndexRange,
  windowConfigForPanes,
  type IndexRange,
} from './thread-window'

const ReplyToSelection = lazySoon(() =>
  import('./reply-selection').then((module) => ({ default: module.ReplyToSelection })),
)

// Long threads render near the viewport and evict far off-screen items to measured placeholders.
const FIRST_ITEMS = 12
const MAX_INITIAL_ITEMS = 32
// Few, since they mount in one frame; more follow in the next ones while the top is still near.
const MORE_ITEMS = 4
const URGENT_VIEWPORT_BUFFER = 4
const WIDTH_BUCKET_PX = 16
const MAX_WIDTH_BUCKETS = 4

function widthBucketOf(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 0
  return Math.max(WIDTH_BUCKET_PX, Math.round(width / WIDTH_BUCKET_PX) * WIDTH_BUCKET_PX)
}

function findRenderedItem(column: HTMLElement, itemKey: string): HTMLElement | null {
  if (
    typeof column.querySelector === 'function' &&
    typeof CSS !== 'undefined' &&
    typeof CSS.escape === 'function'
  ) {
    return column.querySelector<HTMLElement>(`:scope > [data-message-id="${CSS.escape(itemKey)}"]`)
  }
  for (const child of column.children) {
    if (child instanceof HTMLElement && child.dataset.messageId === itemKey) return child
  }
  return null
}

type PendingScrollAnchor =
  | { kind: 'bottom'; forGapBeforeId?: string | null }
  | {
      kind: 'item'
      key: string
      viewportTop: number
      scrollTop: number
      forGapBeforeId?: string | null
    }

const isWebClient = (): boolean =>
  typeof window !== 'undefined' &&
  (window as { kettu?: { client?: string } }).kettu?.client === 'web'

/** What ends a hold of the scrollbar. */
const RELEASES = ['pointerup', 'pointercancel', 'pointermove', 'pointerdown'] as const

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function sameTurnStepChildren(a: readonly TurnStepChild[], b: readonly TurnStepChild[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const ca = a[i]!
    const cb = b[i]!
    if (ca.type !== cb.type || ca.key !== cb.key) return false
    if (ca.type === 'run' && cb.type === 'run') {
      if (ca.signature !== cb.signature || !sameStringArray(ca.ids, cb.ids)) return false
    } else if (ca.type === 'entry' && cb.type === 'entry') {
      if (ca.id !== cb.id || ca.char !== cb.char) return false
    }
  }
  return true
}

function sameItem(a: Item, b: Item): boolean {
  if (a === b) return true
  if (a.type !== b.type || a.key !== b.key) return false
  switch (a.type) {
    case 'entry': {
      const o = b as Extract<Item, { type: 'entry' }>
      return (
        a.id === o.id && a.endId === o.endId && a.turnStart === o.turnStart && a.char === o.char
      )
    }
    case 'run': {
      const o = b as Extract<Item, { type: 'run' }>
      return a.signature === o.signature && sameStringArray(a.ids, o.ids)
    }
    case 'turn_steps': {
      const o = b as Extract<Item, { type: 'turn_steps' }>
      return sameStringArray(a.ids, o.ids) && sameTurnStepChildren(a.items, o.items)
    }
    case 'group': {
      const o = b as Extract<Item, { type: 'group' }>
      return sameStringArray(a.ids, o.ids)
    }
    case 'reply': {
      const o = b as Extract<Item, { type: 'reply' }>
      return (
        a.endId === o.endId &&
        a.latest === o.latest &&
        sameStringArray(a.agentIds, o.agentIds) &&
        sameStringArray(a.toolIds, o.toolIds)
      )
    }
    case 'status': {
      const o = b as Extract<Item, { type: 'status' }>
      return a.afterSent === o.afterSent
    }
    case 'history_gap':
      return true
  }
}

interface ThreadItemProps {
  item: Item
  sessionId: string
  projectPath: string
  agentName: string
  spacingClass: string
  replyKey: string | null
  estimate: number
  gapPlaceholder: boolean
  virtualizedHeight: number | null
  /** `virtualizedHeight` was measured, not estimated. */
  heightMeasured: boolean
  isTail: boolean
  isLatestRun: boolean
  isReturnTarget: boolean
  isFindTarget: boolean
  onLoadGap: (direction: HistoryGapDirection) => void
}

function sameThreadItem(a: ThreadItemProps, b: ThreadItemProps): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.projectPath === b.projectPath &&
    a.agentName === b.agentName &&
    a.spacingClass === b.spacingClass &&
    a.replyKey === b.replyKey &&
    a.estimate === b.estimate &&
    a.gapPlaceholder === b.gapPlaceholder &&
    a.virtualizedHeight === b.virtualizedHeight &&
    a.heightMeasured === b.heightMeasured &&
    a.isTail === b.isTail &&
    a.isLatestRun === b.isLatestRun &&
    a.isReturnTarget === b.isReturnTarget &&
    a.isFindTarget === b.isFindTarget &&
    a.onLoadGap === b.onLoadGap &&
    sameItem(a.item, b.item)
  )
}

const ThreadItem = memo(function ThreadItem({
  item,
  sessionId,
  projectPath,
  agentName,
  spacingClass,
  replyKey,
  estimate,
  gapPlaceholder,
  virtualizedHeight,
  heightMeasured,
  isTail,
  isLatestRun,
  isReturnTarget,
  isFindTarget,
  onLoadGap,
}: ThreadItemProps) {
  if (item.type === 'history_gap') {
    return (
      <MessageScrollerItem
        messageId={item.key}
        data-history-gap=""
        className={spacingClass || undefined}
      >
        <HistoryGapRow sessionId={sessionId} onLoadGap={onLoadGap} />
      </MessageScrollerItem>
    )
  }
  if (gapPlaceholder) {
    return (
      <MessageScrollerItem
        messageId={item.key}
        style={placeholderStyleFor(estimate, false)}
        className={spacingClass || undefined}
      />
    )
  }
  if (virtualizedHeight !== null) {
    return (
      <MessageScrollerItem
        messageId={item.key}
        style={placeholderStyleFor(virtualizedHeight, heightMeasured)}
        className={spacingClass || undefined}
      />
    )
  }
  return (
    <MessageScrollerItem
      messageId={item.key}
      data-reply-key={replyKey ?? undefined}
      data-return-item={isReturnTarget ? '' : undefined}
      data-find-active={isFindTarget ? '' : undefined}
      data-thread-tail={isTail ? '' : undefined}
      style={estimateStyleFor(estimate)}
      className={cn(
        // content-visibility's paint containment clips at the item's edge, but a card's shadow
        // reaches past it: the farthest is `--artifact-card-shadow-hover`, 16 px down with a
        // 36 px blur. Fold lines, tool rows and their focus rings need 10 px.
        '[overflow-clip-margin:52px]',
        // An open Popover, sticky expanded block, or elevated approval card marks its enclosing
        // item so paint containment lifts without per-item `:has(...)` subtree invalidation.
        'data-[popover-open]:[content-visibility:visible]',
        'data-[sticky-open]:[content-visibility:visible]',
        'data-[elevated-open]:[content-visibility:visible]',
        spacingClass,
        // The page button beside a file name at the end of a line floats past the column. The
        // pointer does not lift containment, which would lay out the whole reply each time.
        item.type === 'reply' &&
          '[overflow-clip-margin:160px] focus-within:[content-visibility:visible]',
        // The growing tail would flip between skipped and rendered on every chunk,
        // recalculating its whole subtree each time. With the status last, the entry
        // before it grows the same way.
        isTail && '[content-visibility:visible]',
      )}
    >
      {item.type === 'status' ? (
        <TurnStatus sessionId={sessionId} afterSent={item.afterSent} />
      ) : item.type === 'reply' ? (
        <>
          {item.endId !== null && (
            <EmptyReply sessionId={sessionId} endId={item.endId} replyId={item.agentIds.at(-1)} />
          )}
          <ReplyFooter
            replyKey={item.key}
            sessionId={sessionId}
            projectPath={projectPath}
            agentIds={item.agentIds}
            toolIds={item.toolIds}
            endId={item.endId}
            latest={item.latest}
          />
        </>
      ) : item.type === 'run' && isSshRun(item.signature) ? (
        <SshRunGroup
          sessionId={sessionId}
          entryIds={item.ids}
          projectPath={projectPath}
          agentName={agentName}
        />
      ) : item.type === 'run' ? (
        <RunGroup
          sessionId={sessionId}
          entryIds={item.ids}
          signature={item.signature}
          projectPath={projectPath}
          agentName={agentName}
          latest={isLatestRun}
        />
      ) : item.type === 'turn_steps' ? (
        <TurnStepsGroup
          sessionId={sessionId}
          itemKey={item.key}
          entryIds={item.ids}
          childrenItems={item.items}
          projectPath={projectPath}
          agentName={agentName}
        />
      ) : item.type === 'group' ? (
        <ToolGroup
          sessionId={sessionId}
          entryIds={item.ids}
          projectPath={projectPath}
          agentName={agentName}
        />
      ) : (
        <>
          <Entry
            sessionId={sessionId}
            entryId={item.id}
            endId={item.endId}
            projectPath={projectPath}
            agentName={agentName}
          />
          {(item.endId || item.char === 'e') && (
            <EmptyReply sessionId={sessionId} endId={item.endId ?? item.id} />
          )}
        </>
      )}
    </MessageScrollerItem>
  )
}, sameThreadItem)

/** The entry an item starts with; a reply's footer and the turn's status start with none. */
function firstEntryOf(item: Item | undefined): string | null {
  if (item?.type === 'entry') return item.id
  if (item?.type === 'run' || item?.type === 'group' || item?.type === 'turn_steps') {
    return item.ids[0] ?? null
  }
  return null
}

/** The entry that starts the first item at or after `index` that starts with one. */
function entryFrom(items: readonly Item[], index: number): string | null {
  for (let i = Math.max(0, index); i < items.length; i++) {
    const id = firstEntryOf(items[i])
    if (id !== null) return id
  }
  return null
}

/**
 * Where a thread returning to the item at `index` starts rendering: at most `FIRST_ITEMS` items
 * above `index` (clamped by where it started when left), so there is enough rendered height above
 * the target while it settles without synchronously mounting hundreds of off-screen older items.
 */
function returnStart(items: readonly Item[], position: ReadingPosition, index: number): number {
  const left =
    position.from === null ? -1 : items.findIndex((i) => firstEntryOf(i) === position.from)
  const floor = Math.max(0, index - FIRST_ITEMS)
  if (left >= 0 && left <= index) {
    const start = Math.max(left, floor)
    for (let i = start; i <= index; i++) if (firstEntryOf(items[i]) !== null) return i
  }
  for (let i = index; i > 0; i--) if (firstEntryOf(items[i]) !== null) return i
  return 0
}

/** Where the item a thread was read at is now: by its key, else the item holding its entry. */
function itemOf(items: readonly Item[], position: ReadingPosition): number {
  const at = items.findIndex((item) => item.key === position.item)
  const entry = position.entry
  if (at >= 0 || entry === null) return at
  return items.findIndex((item) =>
    item.type === 'entry'
      ? item.id === entry
      : (item.type === 'run' || item.type === 'group' || item.type === 'turn_steps') &&
        item.ids.includes(entry),
  )
}

/**
 * The index of the first rendered item. The rendered items start at an entry rather than an
 * index, so items arriving at the end never push older ones out, and a page loaded before them
 * shows only as the view comes near it. The first render starts at `first` at the latest.
 */
function useShownFrom(
  items: readonly Item[],
  order: readonly string[],
  first: number,
  defaultStart: number,
): { shownFrom: number; showFrom: (index: number) => void; setFrom: (id: string | null) => void } {
  const [from, setFrom] = useState(() => entryFrom(items, Math.min(first, defaultStart)))
  const shownFrom = useMemo(() => {
    if (from === null) return defaultStart
    const start = order.indexOf(from)
    if (start < 0) return defaultStart
    for (let i = 0; i < items.length; i++) {
      if (firstEntryOf(items[i]) === from) return i
    }
    let cursor = 0
    for (let i = 0; i < items.length; i++) {
      const id = firstEntryOf(items[i])
      if (id === null) continue
      const pos = order.indexOf(id, cursor)
      if (pos >= 0) {
        cursor = pos
        if (pos >= start) return i
      }
    }
    return items.length
  }, [from, order, items, defaultStart])
  // A near-start frame from before a jump must not hide the new target.
  const showFrom = useCallback(
    (index: number) => setFrom((prev) => (prev === from ? entryFrom(items, index) : prev)),
    [items, from],
  )
  return { shownFrom, showFrom, setFrom }
}

/** The index past the items from `from` that fill a window by their estimates, at most `to`. */
function windowEnd(
  items: readonly Item[],
  from: number,
  to: number,
  byId: Parameters<typeof estimateOf>[1],
): number {
  let end = from
  for (let height = 0; end < to && height < window.innerHeight; end++) {
    height += estimateOf(items[end]!, byId)
  }
  return end
}

/** Placeholder gap between the restored viewport window and the pinned tail of a long thread. */
function computeReturnGap(
  items: readonly Item[],
  at: number,
  byId: Parameters<typeof estimateOf>[1],
): { start: string; end: string } | null {
  const tailAnchor = items.length - FIRST_ITEMS
  if (at < 0 || tailAnchor <= at + FIRST_ITEMS) return null
  const start = windowEnd(items, at, tailAnchor, byId)
  return start < tailAnchor ? { start: items[start]!.key, end: items[tailAnchor]!.key } : null
}

function hasPendingReveal(sessionId: string): boolean {
  const target = useRevealStore.getState().target
  return (
    target !== null && target.sessionId === sessionId && Date.now() - target.at <= REVEAL_TTL_MS
  )
}

/** What a jump in the outline needs of the thread. */
export interface ThreadJumps {
  /**
   * Resolves with the rendered top-level item key once `key` (or the run/group holding it) is
   * rendered, or `undefined` if superseded, unmounted, or not rendered.
   */
  reveal(key: string): Promise<string | void>
  /**
   * Holds the rendering of older items and the loading of older pages while a jump's scroll
   * settles: either would prepend items and cut the scroll short. Returns an idempotent release
   * callback so overlapping or interrupted jumps cannot leak the hold.
   */
  hold(): () => void
}

/**
 * Brings a message you send into view, even while you read further up; the thread then follows
 * its end. No message is a scroll anchor: MessageScroller pads the end with a spacer so an anchor
 * can sit at the top, and after a short reply that padding stayed as room to scroll into.
 */
function ScrollOnSend({ sent, onSend }: { sent: string | null; onSend: () => void }) {
  const { scrollToEnd } = useMessageScroller()
  const seen = useRef(sent)
  useEffect(() => {
    if (sent === seen.current) return
    seen.current = sent
    if (sent) {
      onSend()
      scrollToEnd({ behavior: 'auto' })
    }
  }, [sent, onSend, scrollToEnd])
  return null
}

/**
 * Scrolls to the end as the thread returns to following it, when `behindRef` says it is not there:
 * MessageScroller follows again only from near the end, which a fast reply outgrows in a frame.
 */
function CatchUp({ following, behindRef }: { following: boolean; behindRef: RefObject<boolean> }) {
  const { scrollToEnd } = useMessageScroller()
  useLayoutEffect(() => {
    if (!following || !behindRef.current) return
    behindRef.current = false
    scrollToEnd({ behavior: 'auto' })
  }, [following, behindRef, scrollToEnd])
  return null
}

/**
 * Restores a returning thread to the item it was read at synchronously before the first paint,
 * then holds that item in place against asynchronous height changes or snapshot refreshes until
 * layout quiets down or the reader takes over. Falls back to the end when the item is gone.
 */
function ReturnTo({
  item,
  offset,
  block,
  viewport,
  content,
  isSettling,
  onPositioned,
  onFallbackEnd,
  onDone,
}: {
  item: string | null
  offset: number
  block: ReadingPosition['block']
  viewport: RefObject<HTMLDivElement | null>
  content: RefObject<HTMLDivElement | null>
  isSettling: () => boolean
  onPositioned: () => void
  onFallbackEnd: () => void
  onDone: () => void
}) {
  const { scrollToEnd } = useMessageScroller()
  useLayoutEffect(() => {
    const view = viewport.current
    const column = content.current
    if (!view || !column) return
    return attachReturnAnchor({
      viewport: view,
      content: column,
      itemKey: item,
      offset,
      block,
      isSettling,
      onPositioned,
      onFallbackEnd: () => {
        onFallbackEnd()
        scrollToEnd({ behavior: 'auto' })
      },
      onDone,
    })
  }, [
    item,
    offset,
    block,
    viewport,
    content,
    isSettling,
    onPositioned,
    onFallbackEnd,
    onDone,
    scrollToEnd,
  ])
  return null
}

/** Keeps the end of the thread, or the line at its top, when the zoom or the text size changes. */
function HoldOnScale({
  holdRef,
  viewport,
  content,
  following,
  paused,
}: {
  holdRef: RefObject<ScaleHold | null>
  viewport: RefObject<HTMLDivElement | null>
  content: RefObject<HTMLDivElement | null>
  following: () => boolean
  paused: () => boolean
}) {
  const { scrollToEnd } = useMessageScroller()
  useLayoutEffect(() => {
    const view = viewport.current
    const column = content.current
    if (!view || !column) return
    const attached = attachScaleHold({
      viewport: view,
      content: column,
      following,
      paused,
      toEnd: () => scrollToEnd({ behavior: 'auto' }),
    })
    holdRef.current = attached
    return () => {
      attached.dispose()
      holdRef.current = null
    }
  }, [holdRef, viewport, content, following, paused, scrollToEnd])
  return null
}

/** Shown at the top while an older page loads there, after a beat so a quick one never flashes. */
function OlderLoading({ sessionId }: { sessionId: string }) {
  const loading = useThreadsStore((s) => s.replicas[sessionId]?.loadingOlder ?? false)
  const { start } = useMessageScrollerScrollable()
  if (!loading || start) return null
  return (
    <div
      aria-hidden
      className="ks-older-loading pointer-events-none absolute inset-x-0 top-3 z-10 flex animate-in justify-center animation-duration-(--duration-base) animation-delay-(--duration-base) fade-in [animation-fill-mode:both]"
    >
      <Spinner className="ks-older-loading__spinner size-4 text-muted-foreground" />
    </div>
  )
}

/** At the top when automatic older-page loading paused (e.g. folded giant turn); lets the user load on demand. */
function OlderLoadMore({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('session')
  const show = useThreadsStore((s) => {
    const replica = s.replicas[sessionId]
    return Boolean(
      replica && replica.older !== null && !replica.loadingOlder && !replica.olderFailure,
    )
  })
  if (!show) return null
  return (
    <div className="flex items-center justify-center pb-4">
      <Button size="xs" variant="ghost" onClick={() => void loadOlder(sessionId, true)}>
        {t('thread.loadOlder')}
      </Button>
    </div>
  )
}

/** Between an earlier jumped window and the live tail: loads skipped history on demand or retries. */
function HistoryGapRow({
  sessionId,
  onLoadGap,
}: {
  sessionId: string
  onLoadGap: (direction: HistoryGapDirection) => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const gap = useThreadsStore((s) => s.replicas[sessionId]?.gap ?? null)
  if (!gap) return null
  if (gap.loading) {
    return (
      <div
        role="status"
        aria-label={t('thread.outline.loading')}
        className="flex items-center justify-center gap-3 py-2 text-small text-muted-foreground"
      >
        <span aria-hidden className="h-px flex-1 bg-border" />
        <Spinner className="size-3.5 text-muted-foreground" />
        <span aria-hidden className="h-px flex-1 bg-border" />
      </div>
    )
  }
  if (gap.failure) {
    const direction = gap.failure.direction
    return (
      <div
        role="alert"
        className="flex animate-in items-center justify-center gap-2 py-2 text-small text-muted-foreground fade-in animation-duration-(--duration-base)"
      >
        <span aria-hidden className="h-px flex-1 bg-border" />
        <span className="min-w-0 truncate" title={gap.failure.message}>
          {t('thread.gapFailed')}
        </span>
        <Button size="xs" variant="outline" onClick={() => onLoadGap(direction)}>
          {t('common:actions.retry')}
        </Button>
        <span aria-hidden className="h-px flex-1 bg-border" />
      </div>
    )
  }
  return (
    <div className="flex items-center justify-center gap-3 py-2">
      <span aria-hidden className="h-px flex-1 bg-border" />
      <Button size="xs" variant="ghost" onClick={() => onLoadGap('after')}>
        {t('thread.loadMore')}
      </Button>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  )
}

/** At the top when the page before failed to load: what failed, and Retry. */
function OlderFailed({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation(['session', 'common'])
  const failure = useThreadsStore((s) => {
    const replica = s.replicas[sessionId]
    return replica && !replica.loadingOlder ? (replica.olderFailure?.message ?? null) : null
  })
  if (failure === null) return null
  return (
    <div
      role="alert"
      className="flex animate-in items-center justify-center gap-2 pb-4 text-small text-muted-foreground fade-in animation-duration-(--duration-base)"
    >
      <span className="min-w-0 truncate" title={failure}>
        {t('thread.olderFailed')}
      </span>
      <Button size="xs" variant="outline" onClick={() => void loadOlder(sessionId, true)}>
        {t('common:actions.retry')}
      </Button>
    </div>
  )
}

const isSent = (item: Item): boolean =>
  item.type === 'entry' && (item.char === 'u' || item.char === 's')

const isText = (item: Item): boolean => item.type === 'entry' && item.char === 'a'

/** A folded line of work: a run, a finished turn's folded work, a group of lookups or an answered request. */
const isRow = (item: Item): boolean =>
  item.type === 'run' ||
  item.type === 'turn_steps' ||
  item.type === 'group' ||
  (item.type === 'entry' && item.char === 'r')

/**
 * The thread's rhythm, as affectUI's chat screen sets it: 22 px between a message you sent and
 * what comes after it, and between turns; 14 px between the parts of a reply, its text, tool calls
 * and cards, but 6 px between a row of work and the text beside it, since the row's own height
 * already pads its one line; 6 px above a reply's actions. The running turn's status sets its own
 * room, so it can take none while the reply's own label carries the turn.
 */
function spacing(item: Item, previous: Item): string {
  if (item.type === 'status') return ''
  if (item.type === 'history_gap' || previous.type === 'history_gap') return 'pt-4'
  if (item.type === 'entry' && item.turnStart) return 'pt-[22px]'
  if (item.type === 'reply') return 'pt-1.5'
  if (isSent(previous) || (item.type === 'entry' && item.char === 's')) return 'pt-[22px]'
  if ((isRow(item) && isText(previous)) || (isText(item) && isRow(previous))) return 'pt-1.5'
  return 'pt-3.5'
}

export const Thread = memo(function Thread({
  sessionId,
  projectPath,
  agentName,
  working,
  commenting,
  locked = false,
}: {
  sessionId: string
  projectPath: string
  agentName: string
  /** A turn is running. */
  working: boolean
  /** The session has a composer, which takes comments on passages. */
  commenting: boolean
  /** The enclosing page locks messaging (such as a paused Bot). */
  locked?: boolean
}) {
  const { t } = useTranslation(['session', 'common'])
  const inSide = useSideChat() !== null
  const autoCollapseAfterTurn = useSettingsStore(
    (s) => s.settings.thread.autoCollapseAfterTurn ?? DEFAULT_SETTINGS.thread.autoCollapseAfterTurn,
  )
  useEffect(() => {
    if (!autoCollapseAfterTurn) resetTurnStepsExpanded()
  }, [autoCollapseAfterTurn])
  const { allOrder, order, signature, gapIndex, gapBeforeId, places } = useThreadOrder(sessionId)
  const hasHistoryGap = gapBeforeId !== null
  const items = useMemo(
    () => buildItems(order, signature, working, autoCollapseAfterTurn, gapIndex),
    [order, signature, working, autoCollapseAfterTurn, gapIndex],
  )
  const statusLast = useMemo(() => items.at(-1)?.type === 'status', [items])
  const latestRun = useMemo(() => (statusLast ? lastWork(items) : -1), [items, statusLast])
  const replies = useMemo(() => replyKeys(items), [items])
  // Another session's footer may share a key, so a switch made from the keyboard starts clear.
  useEffect(() => () => hoverReply(null), [sessionId])
  const sent = lastSent(order, signature)
  const holdsRef = useRef(new Set<symbol>())
  const [held, setHeld] = useState(false)
  // Reopening a session restores its saved reading position unless Search asked to reveal a message.
  const [returning] = useState(() =>
    hasPendingReveal(sessionId) ? null : readingPosition(sessionId),
  )
  const [returnTo, setReturnTo] = useState(returning)
  const [returnPositioned, setReturnPositioned] = useState(() => returning === null)
  const [followBottom, setFollowBottom] = useState(() => returning === null)
  const detachedRef = useRef(returning !== null)
  const userScrolledRef = useRef(false)
  const readerDownUntilRef = useRef(0)
  const lastTopRef = useRef(0)
  const endSeenRef = useRef({ top: 0, until: 0 })
  const behindRef = useRef(false)
  const heldRef = useRef<ScrollbarHold | null>(null)
  const touchYRef = useRef<number | null>(null)
  const returnAt = useMemo(() => (returnTo ? itemOf(items, returnTo) : -1), [items, returnTo])
  const defaultBottomStart = useMemo(() => {
    const byId = useThreadsStore.getState().replicas[sessionId]?.state?.byId
    const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 900
    return computeInitialShownFrom(
      items,
      (item) => estimateOf(item, byId),
      viewportHeight,
      FIRST_ITEMS,
      MAX_INITIAL_ITEMS,
    )
  }, [items, sessionId])
  const { shownFrom, showFrom, setFrom } = useShownFrom(
    items,
    order,
    returnTo && returnAt >= 0 ? returnStart(items, returnTo, returnAt) : items.length,
    defaultBottomStart,
  )
  const revealing = useRef<{ key: string; resolve: (itemKey?: string) => void } | null>(null)
  const [revealTick, setRevealTick] = useState(0)
  useEffect(
    () => () => {
      const pending = revealing.current
      revealing.current = null
      pending?.resolve(undefined)
    },
    [sessionId],
  )
  // A jump far back (or returning mid-thread) renders a window's worth from its target; the items
  // past that window, from `start` up to `end`, hold their estimated height and render a window's
  // worth at a time in transitions, nearest the target first.
  const [gap, setGap] = useState<{ start: string; end: string } | null>(() => {
    if (!returning) return null
    const at = itemOf(items, returning)
    const byId = useThreadsStore.getState().replicas[sessionId]?.state?.byId
    return computeReturnGap(items, at, byId)
  })
  const revealFrom = useCallback(
    (index: number) => {
      const byId = useThreadsStore.getState().replicas[sessionId]?.state?.byId
      const start = windowEnd(items, index, shownFrom, byId)
      setGap(start < shownFrom ? { start: items[start]!.key, end: items[shownFrom]!.key } : null)
      setFrom(entryFrom(items, index))
    },
    [sessionId, items, shownFrom, setFrom],
  )
  const [pinnedKey, setPinnedKey] = useState<string | null>(null)
  const gapStart = gap ? items.findIndex((item) => item.key === gap.start) : -1
  const gapEnd = gap ? items.findIndex((item) => item.key === gap.end) : -1
  const gapOpen = gapStart >= 0 && gapStart < gapEnd
  const gapOpenRef = useRef(false)
  const gapBoundsRef = useRef<{
    gap: { start: string; end: string } | null
    start: number
    end: number
  }>({ gap: null, start: -1, end: -1 })
  const returnToRef = useRef(returnTo)
  const followBottomRef = useRef(followBottom)
  useLayoutEffect(() => {
    gapOpenRef.current = gapOpen
    gapBoundsRef.current = { gap, start: gapStart, end: gapEnd }
    returnToRef.current = returnTo
    followBottomRef.current = followBottom
  }, [gap, gapOpen, gapStart, gapEnd, returnTo, followBottom])
  const returnFailureToast = useRef<ToastId | null>(null)
  const dismissReturnFailure = useCallback(() => {
    if (returnFailureToast.current !== null) {
      dismissToast(returnFailureToast.current)
      returnFailureToast.current = null
    }
  }, [])
  useEffect(() => () => dismissReturnFailure(), [sessionId, dismissReturnFailure])
  useEffect(() => {
    if (returnTo === null) dismissReturnFailure()
  }, [returnTo, dismissReturnFailure])
  const [pagesLoaded, setPagesLoaded] = useState(false)
  const [returnFailed, setReturnFailed] = useState(false)
  const [returnAttempt, setReturnAttempt] = useState(0)
  useLaunchContent('session', returnPositioned || returnFailed)
  // 不再在后台无条件连续展开整个离屏 gap：仅当用户滚动接近 gap 时按需展开，
  // 避免切回长会话或大纲跳转后在视口外一口气挂载数百条消息导致 CPU 暴涨。
  const jumps = useMemo<ThreadJumps>(
    () => ({
      reveal: (key) =>
        new Promise((resolve) => {
          detachedRef.current = true
          // A scroll the reader made before the jump must not reattach to the end where it lands.
          userScrolledRef.current = false
          readerDownUntilRef.current = 0
          followBottomRef.current = false
          returnToRef.current = null
          dismissReturnFailure()
          setFollowBottom(false)
          setReturnTo(null)
          setReturnFailed(false)
          setReturnPositioned(true)
          setPinnedKey(key)
          const previous = revealing.current
          revealing.current = { key, resolve }
          previous?.resolve(undefined)
          setRevealTick((tick) => tick + 1)
        }),
      hold: () => {
        const token = Symbol()
        holdsRef.current.add(token)
        setHeld(true)
        return () => {
          if (holdsRef.current.delete(token) && holdsRef.current.size === 0) {
            setHeld(false)
          }
        }
      },
    }),
    [dismissReturnFailure],
  )
  const older = useThreadsStore((s) => s.replicas[sessionId]?.older ?? null)
  const hasOlder = older !== null
  // A replica dropped since holds only the latest page: the pages it was read in load first.
  const loadTo = returnTo?.older ?? 0
  const needsPages =
    returnTo !== null &&
    returnAt < 0 &&
    !pagesLoaded &&
    ((older !== null && older > loadTo) || hasHistoryGap)
  useEffect(() => {
    if (!needsPages || !returnTo || returnFailed) return
    let live = true
    dismissReturnFailure()
    void loadForJump(sessionId, {
      pos: returnTo.entry ? null : loadTo,
      entryId: returnTo.entry ?? undefined,
    }).then((loaded) => {
      if (!live) return
      if (loaded.ok) {
        setPagesLoaded(true)
        return
      }
      setReturnFailed(true)
      if (loaded.error) {
        returnFailureToast.current = showToast(
          t('thread.outline.jumpFailed'),
          {
            label: t('common:actions.retry'),
            onClick: () => {
              returnFailureToast.current = null
              if (returnToRef.current === null) return
              setReturnFailed(false)
              setReturnAttempt((attempt) => attempt + 1)
            },
          },
          { tone: 'warning', description: loaded.error },
        )
      }
    })
    return () => {
      live = false
    }
  }, [
    needsPages,
    sessionId,
    loadTo,
    returnTo,
    returnFailed,
    returnAttempt,
    dismissReturnFailure,
    t,
  ])
  const prepareReturnWindow = useCallback(
    (position: ReadingPosition, at: number) => {
      const byId = useThreadsStore.getState().replicas[sessionId]?.state?.byId
      setGap(computeReturnGap(items, at, byId))
      showFrom(returnStart(items, position, at))
    },
    [sessionId, items, showFrom],
  )
  useEffect(() => {
    if (returnTo && returnAt >= 0 && returnAt < shownFrom) {
      startTransition(() => prepareReturnWindow(returnTo, returnAt))
    }
  }, [returnTo, returnAt, shownFrom, prepareReturnWindow])
  const returnShown = returnTo !== null && returnAt >= shownFrom
  const returnLost = returnTo !== null && returnAt < 0 && !needsPages
  const returnPending = returnTo !== null
  // gap 已改为按滚动按需展开，不再拖延锚定守卫的静默释放。
  const isGapSettling = useCallback(() => false, [])
  const markReturnPositioned = useCallback(() => setReturnPositioned(true), [])
  const finishReturn = useCallback(() => {
    returnToRef.current = null
    dismissReturnFailure()
    setReturnTo(null)
    setReturnFailed(false)
  }, [dismissReturnFailure])
  const resumeFollowBottom = useCallback(() => {
    collapseHistoryGap(sessionId)
    detachedRef.current = false
    userScrolledRef.current = false
    readerDownUntilRef.current = 0
    returnToRef.current = null
    followBottomRef.current = true
    dismissReturnFailure()
    setReturnTo(null)
    setReturnFailed(false)
    setReturnPositioned(true)
    setFollowBottom(true)
  }, [sessionId, dismissReturnFailure])
  // Before the button scrolls, since MessageScroller follows only from a scroll made while it may.
  const jumpToEnd = useCallback(() => flushSync(resumeFollowBottom), [resumeFollowBottom])
  const sendResumes = useCallback(() => {
    behindRef.current = !followBottomRef.current
    resumeFollowBottom()
  }, [resumeFollowBottom])
  const viewport = useRef<HTMLDivElement | null>(null)
  const content = useRef<HTMLDivElement | null>(null)
  const selected = useSelectedText(viewport)
  const findEntry = useFindStore((s) => s.shown[sessionId]?.currentId ?? null)
  // Only the message a find is at lifts its chunks' containment, for its ranges to be measured:
  // lifted from the whole thread, a long reply being written would be drawn in full every frame.
  const findAt = useMemo(
    () => (findEntry === null ? -1 : findItemForEntry(items, findEntry)),
    [items, findEntry],
  )
  // 仅订阅分屏总数（标量），分屏拖拽或焦点切换不会触发重渲染；多屏时自动收紧离屏挂载阈值。
  const paneCount = useViewStore((s) => allPanes(s.layout).length)
  const windowConfig = windowConfigForPanes(paneCount, isWebClient())
  const keyToIndex = useMemo(() => {
    const map = new Map<string, number>()
    for (let i = shownFrom; i < items.length; i++) map.set(items[i]!.key, i)
    return map
  }, [items, shownFrom])
  // Per-width-bucket outer height cache (bounded LRU) recorded right before an off-screen item is
  // evicted so placeholders stay accurate across column/window width changes without scanning the
  // whole column during scrolling.
  const measuredHeightsByBucket = useRef(new Map<number, Map<string, number>>())
  const activeWidthBucket = useRef(0)
  const measuredHeights = useRef(new Map<string, number>())
  const pendingScrollAnchor = useRef<PendingScrollAnchor | null>(null)
  const getBucketHeights = useCallback((bucket: number): Map<string, number> => {
    const buckets = measuredHeightsByBucket.current
    let map = buckets.get(bucket)
    if (map) {
      buckets.delete(bucket)
      buckets.set(bucket, map)
      return map
    }
    map = new Map<string, number>()
    buckets.set(bucket, map)
    if (buckets.size > MAX_WIDTH_BUCKETS) {
      const oldest = buckets.keys().next().value
      if (oldest !== undefined) buckets.delete(oldest)
    }
    return map
  }, [])
  useEffect(() => {
    for (const map of measuredHeightsByBucket.current.values()) {
      if (map.size === 0) continue
      for (const key of map.keys()) {
        if (!keyToIndex.has(key)) map.delete(key)
      }
    }
    const active = measuredHeights.current
    if (active.size > 0) {
      for (const key of active.keys()) {
        if (!keyToIndex.has(key)) active.delete(key)
      }
    }
  }, [keyToIndex])
  const [windowState, setWindowState] = useState<{
    start: number
    end: number
    widthBucket: number
    heights: ReadonlyMap<string, number>
  } | null>(null)
  // An older page moves every index, and the window goes with its items: left where it was, it
  // would swap what the reader sees for placeholders.
  const [windowItems, setWindowItems] = useState(items)
  if (windowItems !== items) {
    setWindowItems(items)
    const first = windowState && windowItems[windowState.start]
    if (first && items[windowState.start]?.key !== first.key) {
      const start = items.findIndex((item) => item.key === first.key)
      const by = start - windowState.start
      if (start >= 0) setWindowState({ ...windowState, start, end: windowState.end + by })
    }
  }
  const windowStateRef = useRef(windowState)
  const pendingWindowRef = useRef<IndexRange | null>(null)
  const itemsRef = useRef(items)
  const shownFromRef = useRef(shownFrom)
  const pinnedKeyRef = useRef(pinnedKey)
  const pinTailRef = useRef(windowConfig.pinTail)
  const heightAt = useCallback(
    (index: number): number => {
      const item = itemsRef.current[index]
      if (!item) return 1
      const measured = measuredHeights.current.get(item.key)
      if (measured !== undefined) return measured
      return estimateOf(item, useThreadsStore.getState().replicas[sessionId]?.state?.byId)
    },
    [sessionId],
  )
  useLayoutEffect(() => {
    itemsRef.current = items
    shownFromRef.current = shownFrom
    pinnedKeyRef.current = pinnedKey
    pinTailRef.current = windowConfig.pinTail
  }, [items, shownFrom, pinnedKey, windowConfig.pinTail])
  useLayoutEffect(() => {
    windowStateRef.current = windowState
    pendingWindowRef.current = null
    const anchor = pendingScrollAnchor.current
    if (!anchor) return
    const keepForGap = anchor.forGapBeforeId !== undefined && anchor.forGapBeforeId === gapBeforeId
    if (!keepForGap) pendingScrollAnchor.current = null
    if (returnToRef.current !== null) return
    const view = viewport.current
    const column = content.current
    if (!view || !column) return
    if (anchor.kind === 'bottom') {
      if (followBottomRef.current && !detachedRef.current) {
        const maxTop = Math.max(0, view.scrollHeight - view.clientHeight)
        if (Math.abs(maxTop - view.scrollTop) > 0.5) {
          view.scrollTop = maxTop
        }
      }
      return
    }
    const target = findRenderedItem(column, anchor.key)
    if (!target) return
    const currentViewportTop = target.getBoundingClientRect().top - view.getBoundingClientRect().top
    const delta = currentViewportTop - anchor.viewportTop
    if (Math.abs(delta) > 0.5) {
      view.scrollTop = Math.max(0, view.scrollTop + delta)
    }
    if (keepForGap) {
      anchor.scrollTop = view.scrollTop
    }
  }, [windowState, gapBeforeId])
  const steady = useRef<ScrollSteady | null>(null)
  const entrance = useRef<Entrance | null>(null)
  const heldForJumpRef = useRef(held)
  useLayoutEffect(() => {
    const view = viewport.current
    const column = content.current
    if (!view || !column) return
    const attached = attachScrollSteady({
      viewport: view,
      content: column,
      // An entrance moves the items by itself, which would be taken for a change of height.
      holds: () =>
        !followBottomRef.current &&
        returnToRef.current === null &&
        !heldForJumpRef.current &&
        !entrance.current?.playing(),
      onShift: (by) => {
        // The anchor counts the reader's own scrolls, which this is none of.
        const anchor = pendingScrollAnchor.current
        if (anchor?.kind === 'item') anchor.scrollTop += by
      },
    })
    steady.current = attached
    return () => {
      attached.dispose()
      steady.current = null
    }
  }, [sessionId])
  // After a commit that may move the items, once the anchor above has placed the thread.
  useLayoutEffect(() => {
    heldForJumpRef.current = held
    steady.current?.settle()
  }, [items, shownFrom, windowState, gap, held, followBottom, returnTo])
  useEffect(() => {
    void revealTick
    const waiting = revealing.current
    if (!waiting) return
    const index = findItemForEntry(items, waiting.key)
    if (index < 0) {
      if (allOrder?.includes(waiting.key)) {
        revealing.current = null
        waiting.resolve(undefined)
      }
      return
    }
    const itemKey = items[index]!.key
    if (pinnedKey !== itemKey) {
      setPinnedKey(itemKey)
      return
    }
    if (shownFrom > index) {
      pendingWindowRef.current = null
      setWindowState(null)
      revealFrom(index)
      return
    }
    if (gapOpen && index >= gapStart && index < gapEnd) {
      setGap(null)
      return
    }
    if (windowState !== null && (index < windowState.start || index > windowState.end)) {
      pendingWindowRef.current = null
      setWindowState(null)
      return
    }
    entrance.current?.cancel() // Let scroll anchoring hold the target as older rows mount.
    revealing.current = null
    waiting.resolve(itemKey)
  }, [
    items,
    pinnedKey,
    shownFrom,
    allOrder,
    revealFrom,
    revealTick,
    gapOpen,
    gapStart,
    gapEnd,
    windowState,
  ])
  const windowFrame = useRef(0)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const idleHandle = useRef<number | null>(null)

  const captureScrollAnchor = useCallback(
    (
      view: HTMLElement | null,
      column: HTMLElement | null,
      options?: { forGapBeforeId?: string | null; skipHistoryGap?: boolean },
    ): PendingScrollAnchor | null => {
      if (!view || !column || returnToRef.current !== null) return null
      const distance = distanceFromEnd(view, column)
      if (
        followBottomRef.current &&
        !detachedRef.current &&
        (distance === null || distance <= STICK_TO_BOTTOM_THRESHOLD)
      ) {
        const anchor: PendingScrollAnchor = {
          kind: 'bottom',
          ...(options?.forGapBeforeId !== undefined && {
            forGapBeforeId: options.forGapBeforeId,
          }),
        }
        pendingScrollAnchor.current = anchor
        return anchor
      }
      let top = itemAtTop(view, column, {
        edgeThreshold: -1,
        detached: true,
      })
      if (!top) return null
      if (options?.skipHistoryGap && top.item === 'history-gap') {
        const gapEl = findRenderedItem(column, 'history-gap')
        let next = gapEl?.nextElementSibling ?? null
        while (next && !(next instanceof HTMLElement && next.dataset.messageId)) {
          next = next.nextElementSibling
        }
        if (next instanceof HTMLElement && next.dataset.messageId) {
          top = {
            item: next.dataset.messageId,
            offset: next.getBoundingClientRect().top - view.getBoundingClientRect().top,
          }
        }
      }
      const anchor: PendingScrollAnchor = {
        kind: 'item',
        key: top.item,
        viewportTop: top.offset,
        scrollTop: view.scrollTop,
        ...(options?.forGapBeforeId !== undefined && { forGapBeforeId: options.forGapBeforeId }),
      }
      pendingScrollAnchor.current = anchor
      return anchor
    },
    [],
  )

  const loadHistoryGap = useCallback(
    (direction: HistoryGapDirection, now = false): Promise<boolean> | undefined => {
      const beforeId = useThreadsStore.getState().replicas[sessionId]?.gap?.beforeEntryId ?? null
      const started = loadGap(sessionId, direction, now)
      if (!started) return undefined
      if (direction === 'before') {
        const view = viewport.current
        const column = content.current
        if (view && column) {
          const captured = captureScrollAnchor(view, column, {
            forGapBeforeId: beforeId,
            skipHistoryGap: true,
          })
          if (windowStateRef.current !== null) {
            pendingWindowRef.current = null
            setWindowState(null)
          }
          if (captured) {
            void started.then((ok) => {
              const currentGapBeforeId =
                useThreadsStore.getState().replicas[sessionId]?.gap?.beforeEntryId ?? null
              if (
                (!ok || currentGapBeforeId === beforeId) &&
                pendingScrollAnchor.current === captured
              ) {
                pendingScrollAnchor.current = null
              }
            })
          }
        }
      }
      return started
    },
    [sessionId, captureScrollAnchor],
  )

  const onGapRowLoad = useCallback(
    (direction: HistoryGapDirection) => {
      void loadHistoryGap(direction, true)
    },
    [loadHistoryGap],
  )

  const syncWidthBucket = useCallback(
    (nextWidth: number) => {
      const nextBucket = widthBucketOf(nextWidth)
      if (nextBucket === 0) return
      const prevBucket = activeWidthBucket.current
      if (prevBucket === nextBucket) return
      activeWidthBucket.current = nextBucket
      const nextHeights = getBucketHeights(nextBucket)
      if (prevBucket === 0) {
        if (measuredHeights.current.size > 0) {
          for (const [key, height] of measuredHeights.current) nextHeights.set(key, height)
        }
        measuredHeights.current = nextHeights
        return
      }
      // Clear keys for currently mounted items so they always re-measure fresh at the settled
      // width before eviction, while evicted items fall back to estimates or prior measurements
      // taken at this exact width bucket.
      const currentWindow = windowStateRef.current
      if (currentWindow === null) {
        nextHeights.clear()
      } else {
        const currentItems = itemsRef.current
        const tailFrom = Math.max(0, currentItems.length - pinTailRef.current)
        const start = Math.max(shownFromRef.current, currentWindow.start)
        const end = Math.min(currentItems.length - 1, currentWindow.end)
        for (let i = start; i <= end; i++) nextHeights.delete(currentItems[i]!.key)
        for (let i = tailFrom; i < currentItems.length; i++)
          nextHeights.delete(currentItems[i]!.key)
        if (pinnedKeyRef.current) nextHeights.delete(pinnedKeyRef.current)
      }
      measuredHeights.current = nextHeights
      if (currentWindow !== null) {
        captureScrollAnchor(viewport.current, content.current)
        setWindowState((prev) =>
          prev
            ? {
                start: prev.start,
                end: prev.end,
                widthBucket: nextBucket,
                heights: nextHeights,
              }
            : null,
        )
      }
    },
    [getBucketHeights, captureScrollAnchor],
  )

  // Other sizes, fonts or another theme lay every item out anew, so no measured height holds. The
  // items that are placeholders now keep theirs until the window next moves.
  useEffect(() => {
    return onTextLayoutChange(() => {
      for (const heights of measuredHeightsByBucket.current.values()) heights.clear()
    })
  }, [])

  const measureBeforeEvict = useCallback(
    (
      column: HTMLElement,
      keepStart: number,
      keepEnd: number,
      previousWindow: { start: number; end: number } | null,
    ) => {
      if (isThreadWidthDragging() || isShellResizing(column)) return
      const currentBucket = widthBucketOf(column.clientWidth)
      if (currentBucket !== 0 && currentBucket !== activeWidthBucket.current) {
        activeWidthBucket.current = currentBucket
        const nextHeights = getBucketHeights(currentBucket)
        nextHeights.clear()
        measuredHeights.current = nextHeights
      }
      const tailFrom = items.length - windowConfig.pinTail
      const toMeasure = new Set<string>()
      // 若之前已处于虚拟化状态，仅测量刚离开旧窗口边界的项，避免全表扫描与离屏重排。
      const scanStart = previousWindow ? Math.max(shownFrom, previousWindow.start) : shownFrom
      const scanEnd = previousWindow ? Math.min(tailFrom, previousWindow.end + 1) : tailFrom
      const { start: gStart, end: gEnd } = gapBoundsRef.current
      for (let i = scanStart; i < scanEnd; i++) {
        if (i >= keepStart && i <= keepEnd) continue
        if (gStart >= 0 && i >= gStart && i < gEnd) continue
        const key = items[i]!.key
        if (key === pinnedKey) continue
        // 首次建窗时跳过尚未被访问过且已有缓存高度的项，减少强制布局数量。
        if (!previousWindow && measuredHeights.current.has(key)) continue
        toMeasure.add(key)
      }
      if (toMeasure.size === 0) return
      let remaining = toMeasure.size
      for (
        let child = column.firstElementChild;
        child && remaining > 0;
        child = child.nextElementSibling
      ) {
        if (!(child instanceof HTMLElement) || child.childElementCount === 0) continue
        const key = child.dataset.messageId
        if (!key || !toMeasure.has(key)) continue
        const height = child.offsetHeight
        if (height > 0) measuredHeights.current.set(key, height)
        remaining--
      }
    },
    [items, shownFrom, pinnedKey, windowConfig.pinTail, getBucketHeights],
  )

  const evictWindowIdle = useCallback(() => {
    idleTimer.current = null
    idleHandle.current = null
    const renderedCount = items.length - shownFrom
    if (renderedCount <= windowConfig.windowThreshold) {
      if (windowStateRef.current !== null) {
        captureScrollAnchor(viewport.current, content.current)
        pendingWindowRef.current = null
        setWindowState(null)
      }
      return
    }
    if (selected || returnPending || held || revealing.current !== null) return
    const view = viewport.current
    const column = content.current
    if (!view || !column || view.clientHeight <= 0) return
    if (isThreadWidthDragging() || isShellResizing(column)) return

    const visible = findVisibleIndexRange(view, column, keyToIndex, shownFrom, items.length, {
      allowHitTest: true,
      heightAt,
    })
    if (!visible) return

    const next = computeIdleWindow(
      windowStateRef.current,
      visible,
      shownFrom,
      items.length,
      windowConfig,
    )
    if (!next) return

    if (next.start <= shownFrom && next.end >= items.length - 1 - windowConfig.pinTail) {
      if (windowStateRef.current !== null) {
        captureScrollAnchor(view, column)
        pendingWindowRef.current = null
        startTransition(() => setWindowState(null))
      }
      return
    }

    // Hand off an open placeholder gap to bidirectional windowing once enough items sit above it.
    if (gapOpenRef.current) {
      const mountedAboveGap = Math.max(0, gapBoundsRef.current.start - shownFrom)
      if (mountedAboveGap <= windowConfig.windowThreshold) return
      measureBeforeEvict(column, next.start, next.end, windowStateRef.current)
      const heights = measuredHeights.current
      const widthBucket = activeWidthBucket.current
      captureScrollAnchor(view, column)
      pendingWindowRef.current = next
      startTransition(() => {
        setGap(null)
        setWindowState({ start: next.start, end: next.end, widthBucket, heights })
      })
      return
    }

    measureBeforeEvict(column, next.start, next.end, windowStateRef.current)
    const heights = measuredHeights.current
    const widthBucket = activeWidthBucket.current
    captureScrollAnchor(view, column)
    pendingWindowRef.current = next
    startTransition(() =>
      setWindowState({ start: next.start, end: next.end, widthBucket, heights }),
    )
  }, [
    items.length,
    shownFrom,
    selected,
    returnPending,
    held,
    keyToIndex,
    windowConfig,
    heightAt,
    measureBeforeEvict,
    captureScrollAnchor,
  ])

  const scheduleIdleEvict = useCallback(() => {
    if (idleTimer.current !== null) {
      clearTimeout(idleTimer.current)
      idleTimer.current = null
    }
    if (idleHandle.current !== null && typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(idleHandle.current)
      idleHandle.current = null
    }
    if (items.length - shownFrom <= windowConfig.windowThreshold) return
    idleTimer.current = setTimeout(() => {
      idleTimer.current = null
      if (typeof requestIdleCallback === 'function') {
        idleHandle.current = requestIdleCallback(() => evictWindowIdle(), { timeout: 250 })
      } else {
        evictWindowIdle()
      }
    }, windowConfig.idleEvictMs)
  }, [items.length, shownFrom, windowConfig, evictWindowIdle])

  const scheduleIdleEvictRef = useRef(scheduleIdleEvict)
  useLayoutEffect(() => {
    scheduleIdleEvictRef.current = scheduleIdleEvict
  }, [scheduleIdleEvict])

  useLayoutEffect(() => {
    const column = content.current
    if (!column) return
    if (typeof ResizeObserver === 'undefined') {
      syncWidthBucket(column.clientWidth)
      return
    }
    let deferredByDrag = false
    const settleWidth = (): void => {
      syncWidthBucket(column.clientWidth)
      scheduleIdleEvictRef.current()
    }
    const resizeDefer = createShellResizeDeferrer(column, settleWidth)
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1]
      const observedWidth = entry?.borderBoxSize?.[0]?.inlineSize ?? column.clientWidth
      const nextBucket = widthBucketOf(observedWidth)
      if (nextBucket === 0 || nextBucket === activeWidthBucket.current) return
      if (isThreadWidthDragging()) {
        deferredByDrag = true
        return
      }
      if (resizeDefer.defer()) return
      syncWidthBucket(observedWidth)
    })
    const unsubscribeDragEnd = onThreadWidthDragEnd(() => {
      if (!deferredByDrag) return
      deferredByDrag = false
      settleWidth()
    })
    observer.observe(column)
    return () => {
      unsubscribeDragEnd()
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [syncWidthBucket])

  const syncWindowActive = useCallback(() => {
    windowFrame.current = 0
    const view = viewport.current
    const column = content.current
    if (!view || !column || view.clientHeight <= 0) return

    // Expand a return/jump placeholder gap on demand as the viewport approaches or enters it.
    if (gapOpenRef.current && returnPositioned && !held && revealing.current === null) {
      const { gap: curGap, start: gStart, end: gEnd } = gapBoundsRef.current
      if (curGap && gStart >= 0 && gStart < gEnd) {
        const visible = findVisibleIndexRange(view, column, keyToIndex, shownFrom, items.length, {
          allowHitTest: true,
          heightAt,
        })
        if (visible) {
          const byId = useThreadsStore.getState().replicas[sessionId]?.state?.byId
          const decision = advanceGapForViewport(
            gStart,
            gEnd,
            visible,
            shownFrom,
            items.length,
            windowConfig,
            windowEnd(items, gStart, gEnd, byId),
          )
          const visibleInGap = visible.end >= gStart && visible.start < gEnd
          const commitGap = (update: () => void): void => {
            if (visibleInGap) update()
            else startTransition(update)
          }
          if (decision.kind === 'advance') {
            commitGap(() => setGap({ start: items[decision.nextStart]!.key, end: curGap.end }))
          } else if (decision.kind === 'clear') {
            commitGap(() => setGap(null))
          } else if (decision.kind === 'window') {
            const heights = measuredHeights.current
            const widthBucket = activeWidthBucket.current
            captureScrollAnchor(view, column)
            pendingWindowRef.current = visibleInGap
              ? null
              : { start: decision.start, end: decision.end }
            commitGap(() => {
              setGap(null)
              setWindowState({ start: decision.start, end: decision.end, widthBucket, heights })
            })
            scheduleIdleEvict()
            return
          }
        }
      }
    }

    const renderedCount = items.length - shownFrom
    if (renderedCount <= windowConfig.windowThreshold) {
      if (windowStateRef.current !== null) {
        captureScrollAnchor(view, column)
        pendingWindowRef.current = null
        setWindowState(null)
      }
      return
    }
    if (selected || returnPending || held || revealing.current !== null) return

    const prev = windowStateRef.current
    if (prev === null && !gapOpenRef.current && renderedCount > windowConfig.hardCapMounted) {
      const visible = findVisibleIndexRange(view, column, keyToIndex, shownFrom, items.length, {
        allowHitTest: true,
        heightAt,
      })
      const next =
        visible && expandWindowForScroll(null, visible, shownFrom, items.length, windowConfig)
      if (next) {
        measureBeforeEvict(column, next.start, next.end, null)
        captureScrollAnchor(view, column)
        pendingWindowRef.current = null
        setWindowState({
          ...next,
          widthBucket: activeWidthBucket.current,
          heights: measuredHeights.current,
        })
      }
    }
    if (prev !== null) {
      const visible = findVisibleIndexRange(view, column, keyToIndex, shownFrom, items.length, {
        allowHitTest: true,
        heightAt,
      })
      if (visible) {
        const tailCutoff = items.length - windowConfig.pinTail
        const hasUnpinnedVisible = visible.start < tailCutoff
        const visibleEndUnpinned = Math.min(visible.end, tailCutoff - 1)
        const hasUnmountedVisible =
          hasUnpinnedVisible && (visible.start < prev.start || visibleEndUnpinned > prev.end)

        if (hasUnmountedVisible) {
          // Placeholders are already in view: mount a tight band urgently so continuous fast
          // scrolling never starves behind interrupted transitions.
          const urgentConfig =
            windowConfig.expandBufferItems > URGENT_VIEWPORT_BUFFER
              ? { ...windowConfig, expandBufferItems: URGENT_VIEWPORT_BUFFER }
              : windowConfig
          const next = expandWindowForScroll(prev, visible, shownFrom, items.length, urgentConfig)
          if (next) {
            if (next.start > prev.start || next.end < prev.end) {
              measureBeforeEvict(column, next.start, next.end, prev)
            }
            if (next.start !== prev.start || visible.start > prev.end + 1) {
              captureScrollAnchor(view, column)
            }
            const heights = measuredHeights.current
            const widthBucket = activeWidthBucket.current
            pendingWindowRef.current = null
            setWindowState({ start: next.start, end: next.end, widthBucket, heights })
          }
        } else {
          const pending = pendingWindowRef.current
          if (
            pending === null ||
            (hasUnpinnedVisible &&
              (visible.start < pending.start || visibleEndUnpinned > pending.end))
          ) {
            const base = pending ?? prev
            const next = expandWindowForScroll(base, visible, shownFrom, items.length, windowConfig)
            if (next) {
              if (next.start > prev.start || next.end < prev.end) {
                measureBeforeEvict(column, next.start, next.end, prev)
              }
              if (next.start !== prev.start || visible.start > prev.end + 1) {
                captureScrollAnchor(view, column)
              }
              const heights = measuredHeights.current
              const widthBucket = activeWidthBucket.current
              pendingWindowRef.current = next
              startTransition(() =>
                setWindowState({ start: next.start, end: next.end, widthBucket, heights }),
              )
            }
          }
        }
      }
    }
    scheduleIdleEvict()
  }, [
    sessionId,
    items,
    shownFrom,
    returnPositioned,
    selected,
    returnPending,
    held,
    keyToIndex,
    windowConfig,
    heightAt,
    measureBeforeEvict,
    captureScrollAnchor,
    scheduleIdleEvict,
  ])

  const hasMoreHistory = shownFrom > 0 || hasOlder || hasHistoryGap
  const canCheckNearStart = hasMoreHistory && !held && !returnPending
  const needsWindowSync =
    gapOpen || items.length - shownFrom > windowConfig.windowThreshold || windowState !== null
  const pendingCheckStart = useRef(false)
  const restingAutoLoadsRef = useRef(0)
  const lastAutoLoadRef = useRef<{
    older: number | null
    scrollHeight: number
    resting: boolean
  } | null>(null)
  const stalledWithoutScrollRef = useRef(false)
  const lastGapAutoLoadRef = useRef<{
    from: number
    before: number
    scrollHeight: number
  } | null>(null)
  const stalledGapRef = useRef(false)
  const [olderAutoPausedSession, setOlderAutoPausedSession] = useState<string | null>(null)
  const olderAutoPaused = olderAutoPausedSession === sessionId

  useEffect(() => {
    restingAutoLoadsRef.current = 0
    lastAutoLoadRef.current = null
    stalledWithoutScrollRef.current = false
    lastGapAutoLoadRef.current = null
    stalledGapRef.current = false
  }, [sessionId])

  const checkNearStart = useCallback(() => {
    const view = viewport.current
    const replica = useThreadsStore.getState().replicas[sessionId]
    const loadedEntries = replica?.state?.order.length ?? order.length
    const restingAtBottom =
      followBottomRef.current && !detachedRef.current && !userScrolledRef.current

    const lastLoad = lastAutoLoadRef.current
    if (lastLoad && view && !replica?.loadingOlder && replica?.older !== lastLoad.older) {
      if (!lastLoad.resting && view.scrollHeight - lastLoad.scrollHeight < 80) {
        stalledWithoutScrollRef.current = true
      }
      lastAutoLoadRef.current = null
    }

    const nearOptions = {
      held,
      returnPending,
      shownFrom,
      hasOlder,
      restingAtBottom,
      restingAutoLoads: restingAutoLoadsRef.current,
      loadedEntries,
      stalledWithoutScroll: stalledWithoutScrollRef.current,
    }
    const action = nearStartAction(view, nearOptions)
    const nextPaused =
      action === 'none' && isLoadOlderAutoPaused(view, nearOptions) ? sessionId : null
    setOlderAutoPausedSession((prev) => (prev === nextPaused ? prev : nextPaused))

    if (action === 'show-more') {
      startTransition(() => showFrom(shownFrom - MORE_ITEMS))
    } else if (action === 'load-older') {
      if (replica?.loadingOlder) return
      const started = loadOlder(sessionId)
      if (started) {
        if (restingAtBottom) restingAutoLoadsRef.current += 1
        if (view) {
          lastAutoLoadRef.current = {
            older: replica?.older ?? null,
            scrollHeight: view.scrollHeight,
            resting: restingAtBottom,
          }
        }
      }
    }

    const gap = replica?.gap
    const lastGapLoad = lastGapAutoLoadRef.current
    if (
      lastGapLoad &&
      view &&
      (!gap ||
        (!gap.loading && (gap.from !== lastGapLoad.from || gap.before !== lastGapLoad.before)))
    ) {
      if (view.scrollHeight - lastGapLoad.scrollHeight < 80) {
        stalledGapRef.current = true
      }
      lastGapAutoLoadRef.current = null
    }
    const column = content.current
    if (
      hasHistoryGap &&
      gap &&
      !gap.loading &&
      !gap.failure &&
      !held &&
      !returnPending &&
      userScrolledRef.current &&
      !stalledGapRef.current &&
      view &&
      column
    ) {
      const gapEl = column.querySelector<HTMLElement>(':scope > [data-history-gap]')
      if (gapEl) {
        const viewRect = view.getBoundingClientRect()
        const gapRect = gapEl.getBoundingClientRect()
        const threshold = Math.min(view.clientHeight * 0.85, 720)
        if (gapRect.top <= viewRect.bottom + threshold && gapRect.bottom >= viewRect.top - 120) {
          const started = loadHistoryGap('after')
          if (started) {
            lastGapAutoLoadRef.current = {
              from: gap.from,
              before: gap.before,
              scrollHeight: view.scrollHeight,
            }
          }
        } else if (gapRect.bottom >= viewRect.top - threshold && gapRect.bottom < viewRect.top) {
          const started = loadHistoryGap('before')
          if (started) {
            lastGapAutoLoadRef.current = {
              from: gap.from,
              before: gap.before,
              scrollHeight: view.scrollHeight,
            }
          }
        }
      }
    }
  }, [
    sessionId,
    order.length,
    held,
    returnPending,
    hasOlder,
    hasHistoryGap,
    shownFrom,
    showFrom,
    loadHistoryGap,
  ])

  const scheduleScrollSync = useCallback(
    (options?: { checkStart?: boolean }) => {
      const wantStart = options?.checkStart !== false && canCheckNearStart
      if (wantStart) pendingCheckStart.current = true
      if (!wantStart && !needsWindowSync) return
      if (windowFrame.current !== 0) return
      windowFrame.current = requestAnimationFrame(() => {
        const shouldCheckStart = pendingCheckStart.current
        pendingCheckStart.current = false
        syncWindowActive()
        if (shouldCheckStart) checkNearStart()
      })
    },
    [canCheckNearStart, needsWindowSync, syncWindowActive, checkNearStart],
  )

  const stepOlderAtNonScrollableTop = useCallback((): boolean => {
    const view = viewport.current
    if (!view || view.scrollTop > 0 || view.scrollHeight > view.clientHeight + 80) return false
    if (held || returnPending) return true
    if (shownFrom > 0) {
      startTransition(() => showFrom(shownFrom - MORE_ITEMS))
      return true
    }
    if (hasOlder) {
      const replica = useThreadsStore.getState().replicas[sessionId]
      if (!replica?.loadingOlder) void loadOlder(sessionId)
      return true
    }
    return false
  }, [sessionId, held, returnPending, shownFrom, showFrom, hasOlder])

  const markUserScroll = useCallback(() => {
    userScrolledRef.current = true
    restingAutoLoadsRef.current = 0
    stalledWithoutScrollRef.current = false
    lastAutoLoadRef.current = null
    stalledGapRef.current = false
    lastGapAutoLoadRef.current = null
  }, [])

  /**
   * The reader turns up: the thread stops following its end at once, before the next streamed
   * update could scroll it back, and only their own scroll down to the end follows it again.
   */
  const leaveEnd = useCallback((target: EventTarget | null) => {
    readerDownUntilRef.current = 0
    endSeenRef.current.until = 0
    behindRef.current = false
    const view = viewport.current
    if (!followBottomRef.current || !view || !turnsThreadUp(target, view)) return
    lastTopRef.current = view.scrollTop
    detachedRef.current = true
    followBottomRef.current = false
    flushSync(() => setFollowBottom(false))
  }, [])

  const returnToEnd = useCallback((behind: boolean) => {
    behindRef.current = behind
    detachedRef.current = false
    userScrolledRef.current = false
    followBottomRef.current = true
    // At once, while the end is still this near: a fast reply outgrows it within a frame.
    flushSync(() => setFollowBottom(true))
  }, [])

  const syncFollow = useCallback((): ViewportScrollFollowState => {
    const state: ViewportScrollFollowState = {
      followBottom: followBottomRef.current,
      detached: detachedRef.current,
      userScrolled: userScrolledRef.current,
      returnPending: returnToRef.current !== null,
      gapOpen: gapOpenRef.current,
      readerDownUntil: readerDownUntilRef.current,
      lastTop: lastTopRef.current,
      endTop: endSeenRef.current.top,
      endUntil: endSeenRef.current.until,
      held: heldRef.current,
      behind: false,
    }
    const reattach = syncViewportScrollFollow(
      viewport.current,
      content.current,
      state,
      performance.now(),
    )
    detachedRef.current = state.detached
    userScrolledRef.current = state.userScrolled
    readerDownUntilRef.current = state.readerDownUntil
    lastTopRef.current = state.lastTop
    endSeenRef.current = { top: state.endTop, until: state.endUntil }
    if (reattach) returnToEnd(state.behind)
    return state
  }, [returnToEnd])

  const readerTurnsDown = useCallback((toEnd = false) => {
    const now = performance.now()
    readerDownUntilRef.current = now + READER_SCROLL_MS
    const view = viewport.current
    if (followBottomRef.current || !view || (!toEnd && now < endSeenRef.current.until)) return
    endSeenRef.current = {
      top: view.scrollHeight - view.clientHeight,
      until: now + (toEnd ? END_KEY_MS : END_SEEN_MS),
    }
  }, [])

  const onViewportWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      const wasStalled = stalledWithoutScrollRef.current || stalledGapRef.current
      stalledWithoutScrollRef.current = false
      lastAutoLoadRef.current = null
      stalledGapRef.current = false
      lastGapAutoLoadRef.current = null
      if (event.deltaY < 0 && stepOlderAtNonScrollableTop()) return
      userScrolledRef.current = true
      restingAutoLoadsRef.current = 0
      // With Ctrl held, or by a pinch, it zooms.
      if (!event.ctrlKey) {
        if (event.deltaY < 0) leaveEnd(event.target)
        else if (event.deltaY > 0) readerTurnsDown()
      }
      if (wasStalled) scheduleScrollSync()
    },
    [stepOlderAtNonScrollableTop, scheduleScrollSync, leaveEnd, readerTurnsDown],
  )

  const onViewportTouchStart = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    touchYRef.current = event.touches[0]?.clientY ?? null
  }, [])

  const onViewportTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      markUserScroll()
      const y = event.touches[0]?.clientY ?? null
      const from = touchYRef.current
      touchYRef.current = y
      if (y === null || from === null || event.touches.length > 1) return
      if (y > from) leaveEnd(event.target)
      else if (y < from) readerTurnsDown()
    },
    [markUserScroll, leaveEnd, readerTurnsDown],
  )

  const onViewportPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || event.target !== event.currentTarget) return
      markUserScroll()
      // Which way the scrollbar goes shows only as it moves, so a press on it leaves the end.
      const wasAtEnd = followBottomRef.current
      leaveEnd(null)
      const from = event.currentTarget.scrollTop
      lastTopRef.current = from
      const held: ScrollbarHold = { from, atEnd: wasAtEnd }
      heldRef.current = held
      const stop = (): void => {
        for (const name of RELEASES) window.removeEventListener(name, released, true)
      }
      // A move with no button down, or another press, stands for a release that was not told.
      const released = (next: PointerEvent): void => {
        if (next.type === 'pointermove' && next.buttons !== 0) return
        stop()
        if (heldRef.current !== held) return
        heldRef.current = null
        if (held.atEnd && !followBottomRef.current && returnToRef.current === null) {
          returnToEnd(true)
        } else if (lastTopRef.current > from) {
          readerTurnsDown()
        }
      }
      for (const name of RELEASES) window.addEventListener(name, released, true)
    },
    [markUserScroll, leaveEnd, readerTurnsDown, returnToEnd],
  )

  const onViewportKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!SCROLL_INTENT_KEYS.has(event.key)) return
      const wasStalled = stalledWithoutScrollRef.current || stalledGapRef.current
      stalledWithoutScrollRef.current = false
      lastAutoLoadRef.current = null
      stalledGapRef.current = false
      lastGapAutoLoadRef.current = null
      const upward =
        event.key === 'ArrowUp' ||
        event.key === 'PageUp' ||
        event.key === 'Home' ||
        (event.key === ' ' && event.shiftKey)
      if (upward && stepOlderAtNonScrollableTop()) return
      userScrolledRef.current = true
      restingAutoLoadsRef.current = 0
      const typing =
        event.target instanceof Element &&
        event.target.closest('input, textarea, select, [contenteditable="true"]') !== null
      if (!event.defaultPrevented && !typing) {
        if (upward) leaveEnd(event.target)
        else readerTurnsDown(event.key === 'End')
      }
      if (wasStalled) scheduleScrollSync()
    },
    [stepOlderAtNonScrollableTop, scheduleScrollSync, leaveEnd, readerTurnsDown],
  )

  const scaleHold = useRef<ScaleHold | null>(null)
  const selectedRef = useRef(selected)
  useLayoutEffect(() => {
    selectedRef.current = selected
  }, [selected])
  // A selection holds the thread, so a reply that streams on may have left the view behind.
  const isFollowing = useCallback(
    () => followBottomRef.current && !detachedRef.current && !selectedRef.current,
    [],
  )
  const isReturning = useCallback(() => returnToRef.current !== null, [])
  const onViewportScroll = useCallback(() => {
    steady.current?.scrolled()
    if (scaleHold.current?.scrolled()) return
    const anchor = pendingScrollAnchor.current
    if (anchor?.kind === 'item' && viewport.current) {
      const st = viewport.current.scrollTop
      anchor.viewportTop -= st - anchor.scrollTop
      anchor.scrollTop = st
    }
    const state = syncFollow()
    // Auto-following scroll at the bottom only moves downward; skip near-start layout reads until
    // the user scrolls or detaches from the bottom.
    if (state.followBottom && !state.detached && !state.userScrolled) {
      if (needsWindowSync) scheduleScrollSync({ checkStart: false })
      return
    }
    scheduleScrollSync()
  }, [needsWindowSync, scheduleScrollSync, syncFollow])

  useEffect(() => {
    scheduleScrollSync()
  }, [scheduleScrollSync, items.length, shownFrom])

  useEffect(
    () => () => {
      pendingCheckStart.current = false
      pendingScrollAnchor.current = null
      pendingWindowRef.current = null
      if (windowFrame.current !== 0) {
        cancelAnimationFrame(windowFrame.current)
        windowFrame.current = 0
      }
      if (idleTimer.current !== null) {
        clearTimeout(idleTimer.current)
        idleTimer.current = null
      }
      if (idleHandle.current !== null && typeof cancelIdleCallback === 'function') {
        cancelIdleCallback(idleHandle.current)
        idleHandle.current = null
      }
    },
    [],
  )
  // From the first paint of its items, so the thread never shows before it enters.
  useLayoutEffect(() => {
    if (entrance.current || items.length === 0 || !returnPositioned) return
    if (!viewport.current || !content.current) return
    entrance.current = playEntrance(viewport.current, content.current)
  }, [items.length, returnPositioned])
  // Where it was read when it is left, so returning to the session restores that position.
  const latest = useRef({ items, shownFrom, returnPositioned })
  useLayoutEffect(() => {
    latest.current = { items, shownFrom, returnPositioned }
  })
  useLayoutEffect(() => {
    const view = viewport.current
    const column = content.current
    return followReading(sessionId, () => {
      if (!view || !column || !latest.current.returnPositioned) return undefined
      const top = placeAtTop(view, column, {
        edgeThreshold: STICK_TO_BOTTOM_THRESHOLD,
        detached: detachedRef.current,
      })
      const { items, shownFrom } = latest.current
      const item = top && items.find((each) => each.key === top.item)
      const from = entryFrom(items, shownFrom)
      const older = useThreadsStore.getState().replicas[sessionId]?.older ?? null
      return top && { ...top, entry: firstEntryOf(item ?? undefined), from, older }
    })
  }, [sessionId])
  // Cleared too, so StrictMode's remount plays it again.
  useEffect(
    () => () => {
      entrance.current?.cancel()
      entrance.current = null
    },
    [],
  )

  const onContentPointerOver = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const target = event.target
    const item =
      target instanceof Element
        ? target.closest<HTMLElement>('[data-slot="message-scroller-item"]')
        : null
    hoverReply(item?.dataset.replyKey || null)
  }, [])

  const onContentPointerLeave = useCallback(() => hoverReply(null), [])

  const renderedCount = items.length - shownFrom
  const canVirtualize = windowState !== null && renderedCount > windowConfig.windowThreshold
  const tailCutoff = items.length - windowConfig.pinTail

  return (
    // Restored threads keep autoScroll off until the reader scrolls back to the bottom, jumps to
    // latest, or sends a message, so async layout changes or snapshots never yank them to the end.
    <MessageScrollerProvider
      autoScroll={followBottom && returnPositioned && !returnPending && !selected}
      defaultScrollPosition={returning ? 'start' : 'end'}
      scrollEdgeThreshold={STICK_TO_BOTTOM_THRESHOLD}
    >
      <CatchUp following={followBottom} behindRef={behindRef} />
      <EachVisit>
        <ScrollOnSend sent={sent} onSend={sendResumes} />
      </EachVisit>
      <MessageScroller
        data-kettu-region="thread"
        className="ks-thread min-h-0 flex-1 scroll-fade-y-overlay"
      >
        <ThemeRegionBackground region="thread" />
        <MessageScrollerViewport
          ref={viewport}
          // While the reader has the thread, `steady` keeps its place instead.
          preserveScrollOnPrepend={followBottom || returnPending || held}
          onScroll={onViewportScroll}
          onWheel={onViewportWheel}
          onTouchStart={onViewportTouchStart}
          onTouchMove={onViewportTouchMove}
          onPointerDown={onViewportPointerDown}
          onKeyDown={onViewportKeyDown}
          aria-label={t('thread.label')}
          className={cn(
            'outline-none [scroll-timeline:--scroll-fade-y_y]',
            !returnPositioned && !returnFailed && returnAttempt === 0 && 'invisible',
          )}
        >
          <div className="ks-thread__slot min-h-full w-full">
            <MessageScrollerContent
              ref={content}
              className="ks-thread__column relative mx-auto w-full gap-0 px-8 pt-8 pb-14"
              onPointerOver={onContentPointerOver}
              onPointerLeave={onContentPointerLeave}
            >
              {shownFrom === 0 && !hasOlder && <SubSessionStart sessionId={sessionId} />}
              {shownFrom === 0 && !hasOlder && <GroupChatIntro sessionId={sessionId} />}
              {shownFrom === 0 && hasOlder && <OlderFailed sessionId={sessionId} />}
              {shownFrom === 0 && hasOlder && olderAutoPaused && (
                <OlderLoadMore sessionId={sessionId} />
              )}
              <WorkflowPlacesContext value={places}>
                {items.slice(shownFrom).map((item, shownIndex) => {
                  const index = shownFrom + shownIndex
                  // Read, not watched. Read above, every callback would keep the thread it saw.
                  const { state } = useThreadsStore.getState().replicas[sessionId] ?? {}
                  const estimate = estimateOf(item, state?.byId)
                  const spacingClass = index > 0 ? spacing(item, items[index - 1]!) : ''
                  const gapPlaceholder = gapOpen && index >= gapStart && index < gapEnd
                  const measured = canVirtualize ? windowState.heights.get(item.key) : undefined
                  const virtualizedHeight =
                    !gapPlaceholder &&
                    canVirtualize &&
                    index < tailCutoff &&
                    item.key !== pinnedKey &&
                    (index < windowState.start || index > windowState.end)
                      ? (measured ?? estimate)
                      : null
                  const isTail =
                    index === items.length - 1 || (statusLast && index === items.length - 2)
                  const isLatestRun = index === latestRun
                  const isReturnTarget = returnTo !== null && returnAt === index
                  return (
                    <ThreadItem
                      key={item.key}
                      item={item}
                      sessionId={sessionId}
                      projectPath={projectPath}
                      agentName={agentName}
                      spacingClass={spacingClass}
                      replyKey={replies[index] ?? null}
                      estimate={estimate}
                      gapPlaceholder={gapPlaceholder}
                      virtualizedHeight={virtualizedHeight}
                      heightMeasured={virtualizedHeight !== null && measured !== undefined}
                      isTail={isTail}
                      isLatestRun={isLatestRun}
                      isReturnTarget={isReturnTarget}
                      isFindTarget={index === findAt}
                      onLoadGap={onGapRowLoad}
                    />
                  )
                })}
              </WorkflowPlacesContext>
              <SwarmThreadApprovals sessionId={sessionId} />
              <LimitReachedNotice sessionId={sessionId} agentName={agentName} locked={locked} />
              <BotLastSyncLine sessionId={sessionId} />
              <AutoArchivedThreadBar sessionId={sessionId} />
              <ReplyMarks
                sessionId={sessionId}
                viewport={viewport}
                content={content}
                jumps={jumps}
              />
              {!inSide && <SideMarks sessionId={sessionId} />}
            </MessageScrollerContent>
          </div>
        </MessageScrollerViewport>
        <EachVisit>
          <ReplyToSelection
            key={`reply-${sessionId}`}
            sessionId={sessionId}
            agentName={agentName}
            content={content}
            viewport={viewport}
            commenting={commenting}
          />
        </EachVisit>
        <JumpToLatest sessionId={sessionId} working={working} onJump={jumpToEnd} />
        <OlderLoading sessionId={sessionId} />
        {!inSide && (
          <MessageOutline
            sessionId={sessionId}
            working={working}
            viewport={viewport}
            content={content}
            jumps={jumps}
          />
        )}
        <RevealTarget sessionId={sessionId} viewport={viewport} content={content} jumps={jumps} />
        <EachVisit>
          <FindInSession
            key={`find-${sessionId}`}
            sessionId={sessionId}
            viewport={viewport}
            content={content}
            jumps={jumps}
          />
        </EachVisit>
      </MessageScroller>
      <HoldOnScale
        holdRef={scaleHold}
        viewport={viewport}
        content={content}
        following={isFollowing}
        paused={isReturning}
      />
      {returnTo && (returnShown || returnLost) && (
        <ReturnTo
          item={returnShown ? items[returnAt]!.key : null}
          offset={returnTo.offset}
          block={returnTo.block}
          viewport={viewport}
          content={content}
          isSettling={isGapSettling}
          onPositioned={markReturnPositioned}
          onFallbackEnd={resumeFollowBottom}
          onDone={finishReturn}
        />
      )}
    </MessageScrollerProvider>
  )
})
