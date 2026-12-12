import {
  Fragment,
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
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
import { BotLastSyncLine } from '@renderer/features/bots/bot-last-sync-line'
import { GroupChatIntro } from '@renderer/features/bots/group-chat-intro'
import { findSwarmReceiptAnchor } from '@renderer/features/swarm/swarm-model'
import { SwarmReceiptCard } from '@renderer/features/swarm/swarm-receipt-card'
import { cn } from '@renderer/lib/utils'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { useFindStore } from '@renderer/stores/find'
import { REVEAL_TTL_MS, useRevealStore } from '@renderer/stores/reveal'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { loadOlder, loadThrough, useThreadsStore } from '@renderer/stores/threads'
import { useViewStore } from '@renderer/stores/view'
import { allPanes } from '@renderer/features/split/layout'
import { Entry } from './entries/entry'
import { ReplyFooter } from './entries/message-actions'
import { RunGroup } from './entries/run-group'
import { ToolGroup } from './entries/tool-group'
import { TurnStepsGroup } from './entries/turn-steps-group'
import { resetTurnStepsExpanded } from './entries/turn-steps-model'
import { FindInSession } from './find/find-in-session'
import { JumpToLatest } from './jump-to-latest'
import { LimitReachedNotice } from './limit-reached-notice'
import { MessageOutline } from './outline/message-outline'
import { RevealTarget } from './outline/reveal-target'
import { hoverReply } from './reply-hover'
import { ReplyMarks } from './reply-marks'
import { ReplyToSelection } from './reply-selection'
import { SubSessionStart } from './subagent/sub-session-start'
import {
  attachReturnAnchor,
  itemAtTop,
  leaveThread,
  nearStartAction,
  readingPosition,
  SCROLL_INTENT_KEYS,
  STICK_TO_BOTTOM_THRESHOLD,
  syncViewportScrollFollow,
  type ReadingPosition,
  type ViewportScrollFollowState,
} from './reading-position'
import { playEntrance } from './thread-entrance'
import { TurnStatus } from './turn-status'
import {
  buildItems,
  estimateOf,
  findItemForEntry,
  lastSent,
  replyKeys,
  signatureOf,
  withoutHidden,
  type Item,
  type TurnStepChild,
} from './thread-items'
import {
  advanceGapForViewport,
  computeIdleWindow,
  computeInitialShownFrom,
  expandWindowForScroll,
  findVisibleIndexRange,
  windowConfigForPanes,
} from './thread-window'

// 长会话仅按视口附近按需渲染，并在滚动停止后将远离视口的项回收为精确高度占位符。
const FIRST_ITEMS = 12
const MAX_INITIAL_ITEMS = 32
const MORE_ITEMS = 16

const isWebClient = (): boolean =>
  typeof window !== 'undefined' &&
  (window as { kettu?: { client?: string } }).kettu?.client === 'web'

const MAX_STYLE_CACHE = 4096
const estimateStyleCache = new Map<number, CSSProperties>()
const placeholderStyleCache = new Map<number, CSSProperties>()

function estimateStyleFor(height: number): CSSProperties {
  const px = Math.max(1, Math.round(height))
  let style = estimateStyleCache.get(px)
  if (!style) {
    if (estimateStyleCache.size >= MAX_STYLE_CACHE) estimateStyleCache.clear()
    style = { containIntrinsicSize: `auto ${px}px` }
    estimateStyleCache.set(px, style)
  }
  return style
}

function placeholderStyleFor(height: number): CSSProperties {
  const px = Math.max(1, Math.round(height))
  let style = placeholderStyleCache.get(px)
  if (!style) {
    if (placeholderStyleCache.size >= MAX_STYLE_CACHE) placeholderStyleCache.clear()
    style = { height: px, containIntrinsicSize: `auto ${px}px` }
    placeholderStyleCache.set(px, style)
  }
  return style
}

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
  isTail: boolean
  isLatestRun: boolean
  isReturnTarget: boolean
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
    a.isTail === b.isTail &&
    a.isLatestRun === b.isLatestRun &&
    a.isReturnTarget === b.isReturnTarget &&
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
  isTail,
  isLatestRun,
  isReturnTarget,
}: ThreadItemProps) {
  if (gapPlaceholder) {
    return (
      <MessageScrollerItem
        messageId={item.key}
        style={placeholderStyleFor(estimate)}
        className={spacingClass || undefined}
      />
    )
  }
  if (virtualizedHeight !== null) {
    return (
      <MessageScrollerItem
        messageId={item.key}
        style={placeholderStyleFor(virtualizedHeight)}
        className={spacingClass || undefined}
      />
    )
  }
  return (
    <MessageScrollerItem
      messageId={item.key}
      data-reply-key={replyKey ?? undefined}
      data-return-item={isReturnTarget ? '' : undefined}
      style={estimateStyleFor(estimate)}
      className={cn(
        // content-visibility's paint containment clips at the item's edge, but fold
        // lines and tool rows reach 6 px past the column and their focus ring 4 px more.
        '[overflow-clip-margin:10px]',
        // An open Popover or sticky expanded block marks its enclosing item so paint containment
        // lifts without per-item `:has(...)` subtree invalidation.
        'data-[popover-open]:[content-visibility:visible]',
        'data-[sticky-open]:[content-visibility:visible]',
        spacingClass,
        // A reply's action tooltips float outside its row, which paint containment
        // would clip; they show only while it is pointed at or focused.
        item.type === 'reply' &&
          'hover:[content-visibility:visible] focus-within:[content-visibility:visible]',
        // The growing tail would flip between skipped and rendered on every chunk,
        // recalculating its whole subtree each time. With the status last, the entry
        // before it grows the same way.
        isTail && '[content-visibility:visible]',
      )}
    >
      {item.type === 'status' ? (
        <TurnStatus sessionId={sessionId} afterSent={item.afterSent} />
      ) : item.type === 'reply' ? (
        <ReplyFooter
          replyKey={item.key}
          sessionId={sessionId}
          projectPath={projectPath}
          agentIds={item.agentIds}
          toolIds={item.toolIds}
          endId={item.endId}
          latest={item.latest}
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
        <Entry
          sessionId={sessionId}
          entryId={item.id}
          endId={item.endId}
          projectPath={projectPath}
          agentName={agentName}
        />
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
): { shownFrom: number; showFrom: (index: number) => void } {
  const positions = useMemo(() => new Map(order.map((id, i) => [id, i])), [order])
  const [from, setFrom] = useState(() => entryFrom(items, Math.min(first, defaultStart)))
  let shownFrom = defaultStart
  const start = from === null ? undefined : positions.get(from)
  if (start !== undefined) {
    shownFrom = items.findIndex((item) => {
      const id = firstEntryOf(item)
      return id !== null && positions.get(id)! >= start
    })
    if (shownFrom < 0) shownFrom = items.length
  }
  const showFrom = useCallback((index: number) => setFrom(entryFrom(items, index)), [items])
  return { shownFrom, showFrom }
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
  /** Resolves with the rendered top-level item key once `key` (or the run/group holding it) is rendered. */
  reveal(key: string): Promise<string | void>
  /**
   * Holds the rendering of older items and the loading of older pages while a jump's scroll
   * settles: either would prepend items and cut the scroll short.
   */
  hold(on: boolean): void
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
 * Restores a returning thread to the item it was read at synchronously before the first paint,
 * then holds that item in place against asynchronous height changes or snapshot refreshes until
 * layout quiets down or the reader takes over. Falls back to the end when the item is gone.
 */
function ReturnTo({
  item,
  offset,
  viewport,
  content,
  isSettling,
  onPositioned,
  onFallbackEnd,
  onDone,
}: {
  item: string | null
  offset: number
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

/**
 * Whether text is selected in the thread. MessageScroller follows the end again once it is near
 * it, which would move the selection away while a reply streams, so a selection holds the thread.
 */
function useSelectedText(viewport: RefObject<HTMLElement | null>): boolean {
  const [selected, setSelected] = useState(false)
  useEffect(() => {
    const changed = (): void => {
      const view = viewport.current
      const selection = document.getSelection()
      setSelected(
        !!view && !!selection && !selection.isCollapsed && view.contains(selection.anchorNode),
      )
    }
    document.addEventListener('selectionchange', changed)
    return () => document.removeEventListener('selectionchange', changed)
  }, [viewport])
  return selected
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
  const { t } = useTranslation('session')
  const autoCollapseAfterTurn = useSettingsStore(
    (s) => s.settings.thread.autoCollapseAfterTurn ?? DEFAULT_SETTINGS.thread.autoCollapseAfterTurn,
  )
  useEffect(() => {
    if (!autoCollapseAfterTurn) resetTurnStepsExpanded()
  }, [autoCollapseAfterTurn])
  const allOrder = useThreadsStore((s) => s.replicas[sessionId]?.state?.order)
  const allSignature = useThreadsStore((s) => signatureOf(s.replicas[sessionId]?.state))
  const { order, signature } = useMemo(
    () => withoutHidden(allOrder ?? [], allSignature),
    [allOrder, allSignature],
  )
  const items = useMemo(
    () => buildItems(order, signature, working, autoCollapseAfterTurn),
    [order, signature, working, autoCollapseAfterTurn],
  )
  const statusLast = useMemo(() => items.at(-1)?.type === 'status', [items])
  const replies = useMemo(() => replyKeys(items), [items])
  // Another session's footer may share a key, so a switch made from the keyboard starts clear.
  useEffect(() => () => hoverReply(null), [sessionId])
  const sent = lastSent(order, signature)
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
  const { shownFrom, showFrom } = useShownFrom(
    items,
    order,
    returnTo && returnAt >= 0 ? returnStart(items, returnTo, returnAt) : items.length,
    defaultBottomStart,
  )
  const revealing = useRef<{ key: string; resolve: (itemKey?: string) => void } | null>(null)
  const [revealTick, setRevealTick] = useState(0)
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
      showFrom(index)
    },
    [sessionId, items, shownFrom, showFrom],
  )
  const [pinnedKey, setPinnedKey] = useState<string | null>(null)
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
      revealFrom(index)
      return
    }
    revealing.current = null
    waiting.resolve(itemKey)
  }, [items, pinnedKey, shownFrom, allOrder, revealFrom, revealTick])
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
  // 不再在后台无条件连续展开整个离屏 gap：仅当用户滚动接近 gap 时按需展开，
  // 避免切回长会话或大纲跳转后在视口外一口气挂载数百条消息导致 CPU 暴涨。
  const jumps = useMemo<ThreadJumps>(
    () => ({
      reveal: (key) =>
        new Promise((resolve) => {
          detachedRef.current = true
          // A scroll the reader made before the jump must not reattach to the end where it lands.
          userScrolledRef.current = false
          followBottomRef.current = false
          returnToRef.current = null
          setFollowBottom(false)
          setReturnTo(null)
          setReturnPositioned(true)
          setPinnedKey(key)
          revealing.current = { key, resolve }
          setRevealTick((tick) => tick + 1)
        }),
      hold: setHeld,
    }),
    [],
  )
  const older = useThreadsStore((s) => s.replicas[sessionId]?.older ?? null)
  const hasOlder = older !== null
  // A replica dropped since holds only the latest page: the pages it was read in load first.
  const [pagesLoaded, setPagesLoaded] = useState(false)
  const loadTo = returnTo?.older ?? 0
  const needsPages =
    returnTo !== null && returnAt < 0 && !pagesLoaded && older !== null && older > loadTo
  useEffect(() => {
    if (!needsPages) return
    let live = true
    void loadThrough(sessionId, loadTo).then(() => {
      if (live) setPagesLoaded(true)
    })
    return () => {
      live = false
    }
  }, [needsPages, sessionId, loadTo])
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
    setReturnTo(null)
  }, [])
  const resumeFollowBottom = useCallback(() => {
    detachedRef.current = false
    userScrolledRef.current = false
    returnToRef.current = null
    followBottomRef.current = true
    setReturnTo(null)
    setReturnPositioned(true)
    setFollowBottom(true)
  }, [])
  const viewport = useRef<HTMLDivElement | null>(null)
  const content = useRef<HTMLDivElement | null>(null)
  const selected = useSelectedText(viewport)
  const findActive = useFindStore((s) => Boolean(s.shown[sessionId]))
  // 仅订阅分屏总数（标量），分屏拖拽或焦点切换不会触发重渲染；多屏时自动收紧离屏挂载阈值。
  const paneCount = useViewStore((s) => allPanes(s.layout).length)
  const windowConfig = windowConfigForPanes(paneCount, isWebClient())
  const keyToIndex = useMemo(() => {
    const map = new Map<string, number>()
    for (let i = shownFrom; i < items.length; i++) map.set(items[i]!.key, i)
    return map
  }, [items, shownFrom])
  // Measured outer height per item key, recorded right before an off-screen item is evicted so
  // placeholders preserve exact scroll height without scanning the whole column during scrolling.
  const measuredHeights = useRef(new Map<string, number>())
  const [windowState, setWindowState] = useState<{
    start: number
    end: number
    heights: ReadonlyMap<string, number>
  } | null>(null)
  const windowStateRef = useRef(windowState)
  useLayoutEffect(() => {
    windowStateRef.current = windowState
  }, [windowState])
  const windowFrame = useRef(0)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const idleHandle = useRef<number | null>(null)

  const measureBeforeEvict = useCallback(
    (
      column: HTMLElement,
      keepStart: number,
      keepEnd: number,
      previousWindow: { start: number; end: number } | null,
    ) => {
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
    [items, shownFrom, pinnedKey, windowConfig.pinTail],
  )

  const evictWindowIdle = useCallback(() => {
    idleTimer.current = null
    idleHandle.current = null
    const renderedCount = items.length - shownFrom
    if (renderedCount <= windowConfig.windowThreshold) {
      if (windowStateRef.current !== null) setWindowState(null)
      return
    }
    if (selected || returnPending || held || revealing.current !== null) return
    const view = viewport.current
    const column = content.current
    if (!view || !column || view.clientHeight <= 0) return

    const visible = findVisibleIndexRange(view, column, keyToIndex, shownFrom, items.length, {
      allowHitTest: true,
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
      if (windowStateRef.current !== null) startTransition(() => setWindowState(null))
      return
    }

    // 当 gap 仍打开且滚动已离开旧区域时，交由双向虚拟化窗口接管占位，释放离屏项。
    if (gapOpenRef.current) {
      const mountedAboveGap = Math.max(0, gapBoundsRef.current.start - shownFrom)
      if (mountedAboveGap <= windowConfig.windowThreshold) return
      measureBeforeEvict(column, next.start, next.end, windowStateRef.current)
      const heights = new Map(measuredHeights.current)
      startTransition(() => {
        setGap(null)
        setWindowState({ start: next.start, end: next.end, heights })
      })
      return
    }

    measureBeforeEvict(column, next.start, next.end, windowStateRef.current)
    const heights = new Map(measuredHeights.current)
    startTransition(() => setWindowState({ start: next.start, end: next.end, heights }))
  }, [
    items.length,
    shownFrom,
    selected,
    returnPending,
    held,
    keyToIndex,
    windowConfig,
    measureBeforeEvict,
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

  const syncWindowActive = useCallback(() => {
    windowFrame.current = 0
    const view = viewport.current
    const column = content.current
    if (!view || !column || view.clientHeight <= 0) return

    // 滚动靠近或跨入离屏占位区间（gap）时按视口按需展开，不再无条件后台全量挂载。
    if (gapOpenRef.current && returnPositioned && !held && revealing.current === null) {
      const { gap: curGap, start: gStart, end: gEnd } = gapBoundsRef.current
      if (curGap && gStart >= 0 && gStart < gEnd) {
        const visible = findVisibleIndexRange(view, column, keyToIndex, shownFrom, items.length)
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
          if (decision.kind === 'advance') {
            startTransition(() =>
              setGap({ start: items[decision.nextStart]!.key, end: curGap.end }),
            )
          } else if (decision.kind === 'clear') {
            startTransition(() => setGap(null))
          } else if (decision.kind === 'window') {
            const heights = new Map(measuredHeights.current)
            startTransition(() => {
              setGap(null)
              setWindowState({ start: decision.start, end: decision.end, heights })
            })
            scheduleIdleEvict()
            return
          }
        }
      }
    }

    const renderedCount = items.length - shownFrom
    if (renderedCount <= windowConfig.windowThreshold) {
      if (windowStateRef.current !== null) setWindowState(null)
      return
    }
    if (selected || returnPending || held || revealing.current !== null) return

    const prev = windowStateRef.current
    if (prev !== null) {
      const visible = findVisibleIndexRange(view, column, keyToIndex, shownFrom, items.length)
      if (visible) {
        const next = expandWindowForScroll(prev, visible, shownFrom, items.length, windowConfig)
        if (next) {
          // 仅当安全上限确实裁剪了远端时才测量即将离开的项。
          if (next.start > prev.start || next.end < prev.end) {
            measureBeforeEvict(column, next.start, next.end, prev)
          }
          const heights = new Map(measuredHeights.current)
          startTransition(() => setWindowState({ start: next.start, end: next.end, heights }))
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
    measureBeforeEvict,
    scheduleIdleEvict,
  ])

  const hasMoreHistory = shownFrom > 0 || hasOlder
  const canCheckNearStart = hasMoreHistory && !held && !returnPending
  const needsWindowSync =
    gapOpen || items.length - shownFrom > windowConfig.windowThreshold || windowState !== null
  const pendingCheckStart = useRef(false)

  const checkNearStart = useCallback(() => {
    const restingAtBottom =
      followBottomRef.current && !detachedRef.current && !userScrolledRef.current
    const action = nearStartAction(viewport.current, {
      held,
      returnPending,
      shownFrom,
      hasOlder,
      restingAtBottom,
    })
    if (action === 'show-more') startTransition(() => showFrom(shownFrom - MORE_ITEMS))
    else if (action === 'load-older') loadOlder(sessionId)
  }, [sessionId, held, returnPending, hasOlder, shownFrom, showFrom])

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

  const markUserScroll = useCallback(() => {
    userScrolledRef.current = true
  }, [])

  const onViewportPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button === 0 && event.target === event.currentTarget) {
      userScrolledRef.current = true
    }
  }, [])

  const onViewportKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (SCROLL_INTENT_KEYS.has(event.key)) userScrolledRef.current = true
  }, [])

  const onViewportScroll = useCallback(() => {
    const state: ViewportScrollFollowState = {
      followBottom: followBottomRef.current,
      detached: detachedRef.current,
      userScrolled: userScrolledRef.current,
      returnPending: returnToRef.current !== null,
      gapOpen: gapOpenRef.current,
    }
    const reattach = syncViewportScrollFollow(viewport.current, content.current, state)
    detachedRef.current = state.detached
    userScrolledRef.current = state.userScrolled
    if (reattach) {
      followBottomRef.current = true
      setFollowBottom(true)
    }
    // Auto-following scroll at the bottom only moves downward; skip near-start layout reads until
    // the user scrolls or detaches from the bottom.
    if (state.followBottom && !state.detached && !state.userScrolled) {
      if (needsWindowSync) scheduleScrollSync({ checkStart: false })
      return
    }
    scheduleScrollSync()
  }, [needsWindowSync, scheduleScrollSync])

  useEffect(() => {
    scheduleScrollSync()
  }, [scheduleScrollSync, items.length, shownFrom])

  useEffect(
    () => () => {
      pendingCheckStart.current = false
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
  const entrance = useRef<(() => void) | null>(null)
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
    return () => {
      if (!view || !column || !latest.current.returnPositioned) return
      const top = itemAtTop(view, column, {
        edgeThreshold: STICK_TO_BOTTOM_THRESHOLD,
        detached: detachedRef.current,
      })
      const { items, shownFrom } = latest.current
      const item = top && items.find((each) => each.key === top.item)
      const from = entryFrom(items, shownFrom)
      const older = useThreadsStore.getState().replicas[sessionId]?.older ?? null
      leaveThread(sessionId, top && { ...top, entry: firstEntryOf(item ?? undefined), from, older })
    }
  }, [sessionId])
  // Cleared too, so StrictMode's remount plays it again.
  useEffect(
    () => () => {
      entrance.current?.()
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

  // Read, not watched: an estimate matters only until its item first lays out.
  const byId = useThreadsStore.getState().replicas[sessionId]?.state?.byId
  const swarmSnapshot = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.swarm ?? null)
  const isSubagent = useSessionsStore((s) => s.byId[sessionId]?.origin === 'subagent')
  const showSwarmReceipt = !isSubagent && swarmSnapshot !== null
  const swarmReceiptItemIndex = useMemo(() => {
    if (!showSwarmReceipt || !byId) return -1
    const anchorEntryId = findSwarmReceiptAnchor(order, byId)
    if (!anchorEntryId) return -1
    return findItemForEntry(items, anchorEntryId)
  }, [showSwarmReceipt, byId, order, items])
  const swarmReceiptInline = showSwarmReceipt && swarmReceiptItemIndex >= shownFrom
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
      <ScrollOnSend sent={sent} onSend={resumeFollowBottom} />
      <MessageScroller
        data-kettu-region="thread"
        className="ks-thread min-h-0 flex-1 scroll-fade-y-overlay"
      >
        <ThemeRegionBackground region="thread" />
        <MessageScrollerViewport
          ref={viewport}
          onScroll={onViewportScroll}
          onWheel={markUserScroll}
          onTouchMove={markUserScroll}
          onPointerDown={onViewportPointerDown}
          onKeyDown={onViewportKeyDown}
          aria-label={t('thread.label')}
          className={cn(
            'outline-none [scroll-timeline:--scroll-fade-y_y]',
            !returnPositioned && 'invisible',
          )}
        >
          <div className="ks-thread__slot min-h-full w-full">
            <MessageScrollerContent
              ref={content}
              data-find-active={findActive ? '' : undefined}
              className="ks-thread__column relative mx-auto w-full gap-0 px-8 pt-8 pb-14"
              onPointerOver={onContentPointerOver}
              onPointerLeave={onContentPointerLeave}
            >
              {shownFrom === 0 && !hasOlder && <SubSessionStart sessionId={sessionId} />}
              {shownFrom === 0 && !hasOlder && <GroupChatIntro sessionId={sessionId} />}
              {shownFrom === 0 && hasOlder && <OlderFailed sessionId={sessionId} />}
              {items.slice(shownFrom).map((item, shownIndex) => {
                const index = shownFrom + shownIndex
                const estimate = estimateOf(item, byId)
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
                const isLatestRun = statusLast && index === items.length - 2
                const isReturnTarget = returnTo !== null && returnAt === index
                return (
                  <Fragment key={item.key}>
                    <ThreadItem
                      item={item}
                      sessionId={sessionId}
                      projectPath={projectPath}
                      agentName={agentName}
                      spacingClass={spacingClass}
                      replyKey={replies[index] ?? null}
                      estimate={estimate}
                      gapPlaceholder={gapPlaceholder}
                      virtualizedHeight={virtualizedHeight}
                      isTail={isTail}
                      isLatestRun={isLatestRun}
                      isReturnTarget={isReturnTarget}
                    />
                    {swarmReceiptInline && index === swarmReceiptItemIndex && swarmSnapshot && (
                      <div className="pt-3.5">
                        <SwarmReceiptCard sessionId={sessionId} snapshot={swarmSnapshot} />
                      </div>
                    )}
                  </Fragment>
                )
              })}
              {showSwarmReceipt && !swarmReceiptInline && swarmSnapshot && (
                <div className="pt-3.5">
                  <SwarmReceiptCard sessionId={sessionId} snapshot={swarmSnapshot} />
                </div>
              )}
              <LimitReachedNotice sessionId={sessionId} agentName={agentName} locked={locked} />
              <BotLastSyncLine sessionId={sessionId} />
              <ReplyMarks
                sessionId={sessionId}
                viewport={viewport}
                content={content}
                jumps={jumps}
              />
            </MessageScrollerContent>
          </div>
        </MessageScrollerViewport>
        <ReplyToSelection
          key={`reply-${sessionId}`}
          sessionId={sessionId}
          agentName={agentName}
          content={content}
          viewport={viewport}
          commenting={commenting}
        />
        <JumpToLatest sessionId={sessionId} working={working} onJump={resumeFollowBottom} />
        <OlderLoading sessionId={sessionId} />
        <MessageOutline
          sessionId={sessionId}
          working={working}
          viewport={viewport}
          content={content}
          jumps={jumps}
        />
        <RevealTarget sessionId={sessionId} viewport={viewport} content={content} jumps={jumps} />
        <FindInSession
          key={`find-${sessionId}`}
          sessionId={sessionId}
          viewport={viewport}
          content={content}
          jumps={jumps}
        />
      </MessageScroller>
      {returnTo && (returnShown || returnLost) && (
        <ReturnTo
          item={returnShown ? items[returnAt]!.key : null}
          offset={returnTo.offset}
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
