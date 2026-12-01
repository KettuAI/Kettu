import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import { Attachment01Icon, Cancel01Icon, Search01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { onAppEvent } from '@renderer/app/events'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { usePaneFocused } from '@renderer/features/split/pane-context'
import { clockTime } from '@renderer/lib/format'
import { formatShortcut } from '@renderer/lib/platform'
import { useThreadsStore } from '@renderer/stores/threads'
import { ReadingTracker } from './outline/rail'
import { useJumpToMessage } from './outline/use-jump'
import {
  buildRailTicks,
  extractPromptTurns,
  filterPromptTurns,
  hasRightRailRoom,
  HIGHLIGHT_PULSE_MS,
  maxRailTicks,
  nextHighlightIndex,
  PROMPT_JUMP_SHORTCUT,
  promptTurnsSignature,
  shouldShowPromptJumpRail,
  type PromptTurn,
} from './prompt-jump-model'
import type { ThreadJumps } from './thread'
import { TurnDots } from './turn-dots'
import './prompt-jump.css'

const HOVER_OPEN_MS = 140
const HOVER_CLOSE_MS = 220
const EMPTY_TURNS: PromptTurn[] = []

type OpenMode = 'closed' | 'hover' | 'pinned'

interface RightRailBox {
  height: number
  room: boolean
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value)
  return value.replace(/["\\]/g, '\\$&')
}

/**
 * Measures the viewport height and whether the thread column leaves enough room on the right
 * for the tick rail without crowding the text column or right width grip.
 */
function useRightRailBox(
  viewport: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
): RightRailBox {
  const [box, setBox] = useState<RightRailBox>({ height: 0, room: true })

  useEffect(() => {
    const view = viewport.current
    const column = content.current
    if (!view || !column) return

    const measure = (): void => {
      const viewRect = view.getBoundingClientRect()
      const columnRect = column.getBoundingClientRect()
      const height = view.clientHeight
      let room = true
      if (viewRect.width > 0 && columnRect.width > 0 && view.clientWidth > 0) {
        const slot = column.parentElement
        const slotPaddingRight =
          slot && typeof getComputedStyle === 'function'
            ? Number.parseFloat(getComputedStyle(slot).paddingRight) || 0
            : 0
        const columnPaddingRight =
          typeof getComputedStyle === 'function'
            ? Number.parseFloat(getComputedStyle(column).paddingRight) || 0
            : 0
        const usableRight = viewRect.left + view.clientWidth - slotPaddingRight
        const rightGap = Math.max(0, usableRight - columnRect.right)
        room = hasRightRailRoom(rightGap, columnPaddingRight)
      }
      setBox((current) =>
        current.height === height && current.room === room ? current : { height, room },
      )
    }

    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(view)
    observer.observe(column)
    if (column.parentElement) observer.observe(column.parentElement)
    return () => observer.disconnect()
  }, [viewport, content])

  return box
}

/**
 * Subtle right-edge turn tick rail and interactive floating prompt jump directory.
 * Automatically hides the rail on short sessions (< 3 user turns) and compact viewports,
 * supports hover/click/Mod+Shift+J access, inline prompt filtering, keyboard navigation,
 * virtualized thread jumping, a brief post-jump highlight pulse, and native TurnDots.
 */
export const PromptJumpNavigator = memo(function PromptJumpNavigator({
  sessionId,
  working,
  viewport,
  content,
  jumps,
  onSelectTurn,
}: {
  sessionId: string
  working: boolean
  viewport: RefObject<HTMLDivElement | null>
  content: RefObject<HTMLDivElement | null>
  jumps: ThreadJumps
  /** Optional callback notified whenever the user picks a turn to jump to. */
  onSelectTurn?: (turn: PromptTurn) => void
}) {
  const { t } = useTranslation('session')
  const focused = usePaneFocused()
  const phone = usePhoneWindow()
  const { jumpTo } = useJumpToMessage(sessionId, viewport, content, jumps)
  const { height, room } = useRightRailBox(viewport, content)
  const listId = useId()

  // Narrow selector over user turns so streaming chunks into agent entries never re-render this UI.
  const turnsSig = useThreadsStore((s) => promptTurnsSignature(s.replicas[sessionId]?.state))
  const turns = useMemo(() => {
    if (!turnsSig) return EMPTY_TURNS
    return extractPromptTurns(useThreadsStore.getState().replicas[sessionId]?.state, { working })
  }, [sessionId, turnsSig, working])

  // Track which user turn is currently visible in the viewport via IntersectionObserver.
  const [tracker] = useState(() => new ReadingTracker())
  useEffect(() => {
    const view = viewport.current
    const column = content.current
    if (
      !view ||
      !column ||
      typeof IntersectionObserver === 'undefined' ||
      typeof MutationObserver === 'undefined'
    ) {
      return
    }
    tracker.attach(view, column)
    return () => tracker.detach()
  }, [tracker, viewport, content])
  useEffect(() => {
    tracker.setMessages(turns.map((turn) => turn.entryId))
  }, [tracker, turns])
  const trackedEntryId = useSyncExternalStore(tracker.subscribe, tracker.get)
  const activeEntryId = trackedEntryId ?? turns.at(-1)?.entryId ?? null

  const [mode, setMode] = useState<OpenMode>('closed')
  const [query, setQuery] = useState('')
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const [focusTick, setFocusTick] = useState(0)

  const railRef = useRef<HTMLDivElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pulsedElRef = useRef<HTMLElement | null>(null)
  const pointerOnRailRef = useRef(false)
  const pointerOnPopoverRef = useRef(false)
  const modeRef = useRef<OpenMode>(mode)
  useEffect(() => {
    modeRef.current = mode
  }, [mode])

  const open = mode !== 'closed'
  const showRail = shouldShowPromptJumpRail(turns.length) && !phone && room
  const filteredTurns = useMemo(() => filterPromptTurns(turns, query), [turns, query])
  const ticks = useMemo(
    () => buildRailTicks(turns, activeEntryId, maxRailTicks(height)),
    [turns, activeEntryId, height],
  )

  const highlightedIndex = useMemo(() => {
    if (filteredTurns.length === 0) return -1
    if (highlightedId !== null) {
      const idx = filteredTurns.findIndex((turn) => turn.entryId === highlightedId)
      if (idx >= 0) return idx
    }
    const activeIdx = filteredTurns.findIndex((turn) => turn.entryId === activeEntryId)
    return activeIdx >= 0 ? activeIdx : 0
  }, [filteredTurns, highlightedId, activeEntryId])

  const clearTimers = useCallback(() => {
    clearTimeout(openTimerRef.current)
    clearTimeout(closeTimerRef.current)
  }, [])

  const clearPulse = useCallback(() => {
    clearTimeout(pulseTimerRef.current)
    if (pulsedElRef.current) {
      pulsedElRef.current.removeAttribute('data-prompt-jump-pulse')
      pulsedElRef.current = null
    }
  }, [])

  useEffect(
    () => () => {
      clearTimers()
      clearPulse()
    },
    [clearTimers, clearPulse],
  )

  const triggerHighlightPulse = (entryId: string): void => {
    clearPulse()
    const column = content.current
    if (!column) return
    const target = column.querySelector<HTMLElement>(
      `[data-message-id="${escapeAttrValue(entryId)}"]`,
    )
    if (!target) return
    const hasBubble = Boolean(target.querySelector('.ks-user__bubble'))
    target.setAttribute('data-prompt-jump-pulse', hasBubble ? 'bubble' : 'row')
    pulsedElRef.current = target
    pulseTimerRef.current = setTimeout(() => {
      if (pulsedElRef.current === target) {
        target.removeAttribute('data-prompt-jump-pulse')
        pulsedElRef.current = null
      }
    }, HIGHLIGHT_PULSE_MS)
  }

  const closePopover = useCallback(
    (restoreFocus: boolean) => {
      clearTimers()
      pointerOnPopoverRef.current = false
      setMode('closed')
      setQuery('')
      setHighlightedId(null)
      if (restoreFocus) {
        const prev = previousFocusRef.current
        previousFocusRef.current = null
        if (prev && prev.isConnected) prev.focus()
      } else {
        previousFocusRef.current = null
      }
    },
    [clearTimers],
  )

  const openPopover = useCallback(
    (nextMode: Exclude<OpenMode, 'closed'>, focusEntryId?: string | null) => {
      clearTimers()
      if (modeRef.current === 'closed' && nextMode === 'pinned') {
        const active = document.activeElement
        previousFocusRef.current = active instanceof HTMLElement ? active : null
      }
      setMode(nextMode)
      if (focusEntryId !== undefined) setHighlightedId(focusEntryId)
      if (nextMode === 'pinned') setFocusTick((tick) => tick + 1)
    },
    [clearTimers],
  )

  const scheduleHoverClose = useCallback(() => {
    clearTimeout(closeTimerRef.current)
    closeTimerRef.current = setTimeout(() => {
      if (
        modeRef.current === 'hover' &&
        !pointerOnRailRef.current &&
        !pointerOnPopoverRef.current
      ) {
        closePopover(false)
      }
    }, HOVER_CLOSE_MS)
  }, [closePopover])

  // Mod+Shift+J toggles the prompt jump directory for the focused session pane.
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'toggle-prompt-jump' || !focused) return
        if (turns.length === 0) return
        if (modeRef.current !== 'closed') {
          closePopover(true)
          return
        }
        openPopover('pinned', activeEntryId)
      }),
    [focused, turns.length, activeEntryId, closePopover, openPopover],
  )

  // Focus the filter input whenever the popover opens in pinned (click or shortcut) mode.
  useEffect(() => {
    if (mode !== 'pinned') return
    inputRef.current?.focus()
  }, [mode, focusTick])

  // Close when clicking outside both the rail and the popover.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: Event): void => {
      const target = event.target as Node | null
      if (!target) return
      if (railRef.current?.contains(target) || popoverRef.current?.contains(target)) return
      closePopover(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, closePopover])

  // Keep the highlighted option scrolled into view during keyboard navigation.
  useEffect(() => {
    if (!open || highlightedIndex < 0) return
    const listEl = listRef.current
    const option = listEl?.querySelector<HTMLElement>('[data-highlighted="true"]')
    option?.scrollIntoView?.({ block: 'nearest' })
  }, [open, highlightedIndex])

  const selectTurn = (turn: PromptTurn): void => {
    closePopover(false)
    onSelectTurn?.(turn)
    void jumpTo({ entryId: turn.entryId, pos: null }).then((arrived) => {
      if (arrived) triggerHighlightPulse(turn.entryId)
    })
  }

  const formatPreview = useCallback(
    (turn: PromptTurn): string => {
      if (turn.excerpt) return turn.excerpt
      if (turn.attachmentCount > 0) {
        return t('thread.promptJump.attachmentOnly', { count: turn.attachmentCount })
      }
      return t('thread.promptJump.noText')
    },
    [t],
  )

  const onPopoverKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return

    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closePopover(true)
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      const next = nextHighlightIndex(highlightedIndex, filteredTurns.length, 1)
      if (next >= 0) setHighlightedId(filteredTurns[next]!.entryId)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      const next = nextHighlightIndex(highlightedIndex, filteredTurns.length, -1)
      if (next >= 0) setHighlightedId(filteredTurns[next]!.entryId)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const target = filteredTurns[highlightedIndex]
      if (target) selectTurn(target)
    }
  }

  const onRailPointerEnter = (): void => {
    pointerOnRailRef.current = true
    clearTimeout(closeTimerRef.current)
    if (modeRef.current === 'closed') {
      clearTimeout(openTimerRef.current)
      openTimerRef.current = setTimeout(() => {
        if (pointerOnRailRef.current && modeRef.current === 'closed') {
          openPopover('hover', activeEntryId)
        }
      }, HOVER_OPEN_MS)
    }
  }

  const onRailPointerLeave = (): void => {
    pointerOnRailRef.current = false
    clearTimeout(openTimerRef.current)
    if (modeRef.current === 'hover') scheduleHoverClose()
  }

  const onPopoverPointerEnter = (): void => {
    pointerOnPopoverRef.current = true
    clearTimeout(closeTimerRef.current)
  }

  const onPopoverPointerLeave = (): void => {
    pointerOnPopoverRef.current = false
    if (modeRef.current === 'hover') scheduleHoverClose()
  }

  if (!showRail && !open) return null

  const hasFilter = query.trim().length > 0
  const countBadge = hasFilter
    ? t('thread.promptJump.filteredCount', {
        matched: filteredTurns.length,
        total: turns.length,
      })
    : t('thread.promptJump.turnCount', { count: turns.length })
  const shortcutHint = formatShortcut(PROMPT_JUMP_SHORTCUT)
  const activeOptionId =
    highlightedIndex >= 0 ? `${listId}-opt-${filteredTurns[highlightedIndex]!.entryId}` : undefined

  return (
    <>
      {showRail && (
        <div
          ref={railRef}
          role="navigation"
          aria-label={t('thread.promptJump.railLabel', { count: turns.length })}
          data-open={open ? '' : undefined}
          className="ks-prompt-jump-rail"
          onPointerEnter={onRailPointerEnter}
          onPointerLeave={onRailPointerLeave}
        >
          {ticks.map((tick) => {
            const turn = turns[tick.turnIndex]!
            const preview = formatPreview(turn)
            return (
              <button
                key={tick.entryId}
                type="button"
                aria-label={t('thread.promptJump.tickLabel', {
                  index: tick.index,
                  preview,
                })}
                title={`#${tick.index} ${preview}`}
                data-active={tick.active ? '' : undefined}
                data-running={tick.running ? '' : undefined}
                className="ks-prompt-jump-rail__tick"
                onClick={() => openPopover('pinned', tick.entryId)}
              >
                <span aria-hidden className="ks-prompt-jump-rail__bar" />
              </button>
            )
          })}
        </div>
      )}

      {open && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label={t('thread.promptJump.title')}
          data-prompt-jump-popover=""
          data-anchored={showRail ? 'rail' : 'edge'}
          className="ks-prompt-jump-popover"
          onKeyDown={onPopoverKeyDown}
          onPointerEnter={onPopoverPointerEnter}
          onPointerLeave={onPopoverPointerLeave}
        >
          <div className="ks-prompt-jump-popover__head">
            <div className="ks-prompt-jump-popover__title-group">
              <span className="ks-prompt-jump-popover__title">{t('thread.promptJump.title')}</span>
              <span className="ks-prompt-jump-popover__badge" data-turn-count-badge="">
                {countBadge}
              </span>
            </div>
            <div className="ks-prompt-jump-popover__controls">
              <kbd className="ks-prompt-jump-popover__kbd">{shortcutHint}</kbd>
              <button
                type="button"
                aria-label={t('thread.promptJump.close')}
                className="ks-prompt-jump-popover__close"
                onClick={() => closePopover(true)}
              >
                <HugeiconsIcon
                  icon={Cancel01Icon}
                  strokeWidth={1.9}
                  className="size-3.5"
                  aria-hidden
                />
              </button>
            </div>
          </div>

          <div className="ks-prompt-jump-popover__search">
            <HugeiconsIcon
              icon={Search01Icon}
              strokeWidth={1.9}
              className="ks-prompt-jump-popover__search-icon size-3.5"
              aria-hidden
            />
            <input
              ref={inputRef}
              type="text"
              value={query}
              placeholder={t('thread.promptJump.filterPlaceholder')}
              aria-label={t('thread.promptJump.filterLabel')}
              aria-controls={listId}
              aria-activedescendant={activeOptionId}
              className="ks-prompt-jump-popover__input"
              onFocus={() => {
                if (modeRef.current === 'hover') setMode('pinned')
              }}
              onChange={(event) => {
                if (modeRef.current === 'hover') setMode('pinned')
                setQuery(event.target.value)
              }}
            />
            {query.length > 0 && (
              <button
                type="button"
                aria-label={t('thread.promptJump.clearFilter')}
                className="ks-prompt-jump-popover__clear"
                onClick={() => {
                  setQuery('')
                  inputRef.current?.focus()
                }}
              >
                <HugeiconsIcon
                  icon={Cancel01Icon}
                  strokeWidth={1.9}
                  className="size-3"
                  aria-hidden
                />
              </button>
            )}
          </div>

          <div
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label={t('thread.promptJump.title')}
            className="ks-prompt-jump-popover__list"
          >
            {filteredTurns.length === 0 ? (
              <div className="ks-prompt-jump-popover__empty">{t('thread.promptJump.empty')}</div>
            ) : (
              filteredTurns.map((turn, i) => {
                const isActive = turn.entryId === activeEntryId
                const isHighlighted = i === highlightedIndex
                const preview = formatPreview(turn)
                const showAttachmentBadge = turn.attachmentCount > 0 && turn.excerpt.length > 0
                return (
                  <button
                    key={turn.entryId}
                    id={`${listId}-opt-${turn.entryId}`}
                    type="button"
                    role="option"
                    aria-selected={isHighlighted}
                    data-active={isActive ? 'true' : undefined}
                    data-highlighted={isHighlighted ? 'true' : undefined}
                    data-running={turn.running ? 'true' : undefined}
                    className="ks-prompt-jump-item"
                    onPointerEnter={() => setHighlightedId(turn.entryId)}
                    onClick={() => selectTurn(turn)}
                  >
                    <span className="ks-prompt-jump-item__index">#{turn.index}</span>
                    <span className="ks-prompt-jump-item__excerpt">{preview}</span>
                    {showAttachmentBadge && (
                      <span className="ks-prompt-jump-item__attachments" aria-hidden>
                        <HugeiconsIcon
                          icon={Attachment01Icon}
                          strokeWidth={1.9}
                          className="size-3"
                        />
                        {turn.attachmentCount}
                      </span>
                    )}
                    <span className="ks-prompt-jump-item__meta">
                      {turn.running ? (
                        <span
                          className="ks-prompt-jump-item__running"
                          title={t('thread.promptJump.running')}
                        >
                          <TurnDots phase="working" className="size-2.5" />
                          <span>{t('thread.promptJump.running')}</span>
                        </span>
                      ) : turn.at !== null ? (
                        <span>{clockTime(turn.at)}</span>
                      ) : null}
                    </span>
                  </button>
                )
              })
            )}
          </div>
        </div>
      )}
    </>
  )
})
