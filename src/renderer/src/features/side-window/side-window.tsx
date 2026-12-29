import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FocusEvent,
  type RefObject,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowMoveUpLeftIcon,
  Download04Icon,
  MinusSignIcon,
  PlusSignIcon,
  SidebarRightIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@renderer/components/ui/dropdown-menu'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { exportSideChat } from '@renderer/features/session/export-conversation'
import { isSessionOverlayOpen } from '@renderer/features/session/session-overlay'
import { SessionView } from '@renderer/features/session/session-view'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { firstWaiting, pressWaitingCard } from '@renderer/features/session/waiting-card'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { PaneContext } from '@renderer/features/split/pane-context'
import { daysBefore, resetDay } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  sideAsked,
  useSidesStore,
  useSideWindow,
  type PendingFloat,
  type SidePlace,
} from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'
import { useViewStore } from '@renderer/stores/view'
import { asksHere, closeCannotAsk, nameSide, openNewSide, sideName } from './side-actions'
import {
  bringFloatToFront,
  dismissPendingFloat,
  dockSideToPanel,
  focusFloat,
  hideFloat,
  resetFloatFree,
  retryPendingFloat,
  setFloatFree,
  sumUpSide,
  switchFloatSide,
} from './side-window-actions'
import { SideChatContext } from './side-context'
import type { FloatPlacement } from './side-layout'
import { SideBlank, SideCannotAsk, SideMark, SideMoreMenu } from './side-parts'
import { useSideArrival, useSidePaneContext } from './use-side-pane'
import { EDGES, useSideFrame } from './use-side-frame'
import { useAskedSides } from './use-sides'
import './side-window.css'

// Files dropped on a floating side chat belong to it, not to the session underneath.
const keep = (event: DragEvent): void => event.stopPropagation()
const KEEP_DRAGS = { onDragEnter: keep, onDragOver: keep, onDragLeave: keep, onDrop: keep }

/** One floating side chat window (either a real side chat or a pending opening slot). */
export function SideFloatWindow({
  sessionId,
  itemKey,
  pending,
  placement,
  freePlace,
  isNarrow,
  atMaxFloats,
  onHeightChange,
  onEdgeDragChange,
  onEdgeDrop,
}: {
  sessionId: string
  /** Real side chat id, or `pending.token` while waiting on `sessions.sideOpen`. */
  itemKey: string
  pending?: PendingFloat
  placement: FloatPlacement | null
  freePlace: SidePlace | null
  isNarrow: boolean
  atMaxFloats: boolean
  onHeightChange: (key: string, height: number) => void
  onEdgeDragChange?: (overEdge: boolean) => void
  onEdgeDrop?: (sideId: string) => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const side = useSessionsStore((s) => {
    if (pending) return undefined
    const summary = s.byId[itemKey]
    return summary?.side ? summary : undefined
  })
  const setup = useSideWindow(sessionId, (window) => window.setup)
  const isActive = useSidesStore((s) => s.active === itemKey)
  const isBack = Boolean(!isNarrow && placement?.back)

  const handleHeight = useCallback(
    (height: number) => onHeightChange(itemKey, height),
    [itemKey, onHeightChange],
  )
  const handleCommitFree = useCallback(
    (place: SidePlace) => setFloatFree(sessionId, itemKey, place),
    [sessionId, itemKey],
  )
  const handleResetFree = useCallback(
    () => resetFloatFree(sessionId, itemKey),
    [sessionId, itemKey],
  )
  const handleEdgeDrop = useCallback(() => {
    if (side && onEdgeDrop) onEdgeDrop(side.id)
  }, [side, onEdgeDrop])

  const { frame, onMoveStart, onResizeStart, onReset } = useSideFrame({
    placement,
    freePlace,
    isNarrow,
    onHeightChange: handleHeight,
    onCommitFree: handleCommitFree,
    onResetFree: handleResetFree,
    onEdgeDragChange: side ? onEdgeDragChange : undefined,
    onEdgeDrop: side && onEdgeDrop ? handleEdgeDrop : undefined,
  })

  const closeSelf = useCallback(() => {
    if (pending) dismissPendingFloat(sessionId, pending.token)
    else hideFloat(sessionId, itemKey)
  }, [pending, sessionId, itemKey])

  const focus = useSideFocus(sessionId, itemKey, side?.id ?? null, frame, closeSelf)
  useSideArrival(side?.id ?? null, { place: 'float', blocked: isBack })

  const here = useMemo(
    () => (side ? { sideId: side.id, mainId: sessionId, place: 'float' as const } : null),
    [side?.id, sessionId], // eslint-disable-line react-hooks/exhaustive-deps -- id and mainId identify it.
  )
  const pane = useSidePaneContext(side, 'side-float')
  const readable = side !== undefined && (asksHere(setup) || sideAsked(side) || setup === null)
  const column = placement?.column ?? null

  return (
    <section
      ref={frame}
      tabIndex={-1}
      aria-label={side ? sideName(side) : t('side.title')}
      data-side-window=""
      data-side-id={itemKey}
      data-kettu-pane="side-chat"
      data-active={isActive && !isBack ? '' : undefined}
      data-back={isBack ? '' : undefined}
      className="ks-side-window"
      onPointerDown={() => {
        if (!isBack) focusFloat(sessionId, itemKey)
      }}
      {...focus}
      {...KEEP_DRAGS}
    >
      {isBack ? (
        <BackHead
          sessionId={sessionId}
          itemKey={itemKey}
          side={side}
          column={column}
          onHide={closeSelf}
        />
      ) : (
        <div
          className="ks-side__head"
          onPointerDown={onMoveStart}
          onDoubleClick={(event) => {
            if (!(event.target as Element).closest('button, input')) onReset()
          }}
        >
          <SideHead
            sessionId={sessionId}
            itemKey={itemKey}
            side={side}
            isNarrow={isNarrow}
            atMaxFloats={atMaxFloats}
            onHide={closeSelf}
          />
        </div>
      )}
      <div className="ks-side__body" inert={isBack || undefined} aria-hidden={isBack || undefined}>
        {readable ? (
          <PaneContext value={pane}>
            <SideChatContext value={here}>
              <SessionView
                key={side.id}
                sessionId={side.id}
                embedded
                blank={<SideBlank sessionId={sessionId} side={side} />}
              />
            </SideChatContext>
          </PaneContext>
        ) : !pending && setup && !asksHere(setup) ? (
          <SideCannotAsk sessionId={sessionId} />
        ) : (
          <div className="ks-side__note">
            {pending?.error ? (
              <>
                <p role="alert">{pending.error}</p>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => retryPendingFloat(sessionId, pending.token)}
                >
                  {t('common:actions.retry')}
                </Button>
              </>
            ) : (
              <Spinner className="size-4 text-muted-foreground" />
            )}
          </div>
        )}
      </div>
      {!isNarrow &&
        !isBack &&
        EDGES.map((edge) => (
          <span
            key={edge}
            aria-hidden
            className="ks-side__edge"
            data-edge={edge}
            onPointerDown={(event) => onResizeStart(event, edge)}
          />
        ))}
    </section>
  )
}

/** Floating notice shown when an agent cannot answer in a side chat. */
export function CannotAskFloat({
  sessionId,
  placement,
  isNarrow,
}: {
  sessionId: string
  placement: FloatPlacement | null
  isNarrow: boolean
}) {
  const { t } = useTranslation('session')
  const frame = useRef<HTMLElement>(null)
  const closeSelf = useCallback(() => closeCannotAsk(sessionId), [sessionId])
  const focus = useSideFocus(sessionId, sessionId, null, frame, closeSelf)
  const style =
    !isNarrow && placement
      ? {
          width: `${placement.width}px`,
          maxHeight: placement.maxHeight ? `${placement.maxHeight}px` : undefined,
          right: `${placement.right}px`,
          bottom: `${placement.bottom}px`,
          zIndex: placement.zIndex,
        }
      : undefined
  return (
    <section
      ref={frame}
      tabIndex={-1}
      aria-label={t('side.title')}
      data-side-window=""
      data-kettu-pane="side-chat"
      className="ks-side-window"
      style={style}
      {...focus}
      {...KEEP_DRAGS}
    >
      <div className="ks-side__head">
        <span className="ks-side__name">{t('side.title')}</span>
        <span className="flex-1" />
        <Tool icon={MinusSignIcon} label={t('side.hide')} onClick={closeSelf} />
      </div>
      <SideCannotAsk sessionId={sessionId} />
    </section>
  )
}

/** Notes whether the keyboard is in this floating window, and has Escape hide only this float. */
function useSideFocus(
  sessionId: string,
  activeKey: string,
  sideId: string | null,
  frame: RefObject<HTMLElement | null>,
  onHide: () => void,
) {
  const leave = useCallback(() => {
    useSidesStore.setState((s) => (s.active === activeKey ? { active: null } : s))
  }, [activeKey])
  useEffect(() => leave, [leave])
  useEffect(() => {
    const el = frame.current
    if (!el) return
    // Intercept before the composer, which would treat Escape as stopping the reply.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      if (event.target instanceof HTMLInputElement || isSessionOverlayOpen(el)) return
      event.preventDefault()
      event.stopPropagation()
      if (sideId && firstWaiting(sideId)) pressWaitingCard(sideId, 'escape', event.repeat)
      else onHide()
    }
    el.addEventListener('keydown', onKeyDown, true)
    return () => el.removeEventListener('keydown', onKeyDown, true)
  }, [sessionId, sideId, frame, onHide])
  return {
    onFocus: () => {
      if (useSidesStore.getState().active !== activeKey) {
        useSidesStore.setState({ active: activeKey })
      }
      focusFloat(sessionId, activeKey)
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      const next = event.relatedTarget
      if (next instanceof Node && !event.currentTarget.contains(next)) {
        if (!(next instanceof Element && next.closest('[data-overlay-layer]'))) leave()
      }
    },
  }
}

function Tool({
  icon,
  label,
  disabled,
  unavailable,
  className,
  onClick,
}: {
  icon: IconSvgElement
  label: string
  disabled?: boolean
  unavailable?: boolean
  className?: string
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className={cn('kp-tool', unavailable && 'ks-side__tool-off', className)}
            aria-label={label}
            aria-disabled={unavailable || undefined}
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation()
              if (!unavailable) onClick()
            }}
          />
        }
      >
        <PaneIcon icon={icon} size={15} />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/** Peeking title bar of a stacked back float: click swaps to front, right tools hide or dock. */
function BackHead({
  sessionId,
  itemKey,
  side,
  column,
  onHide,
}: {
  sessionId: string
  itemKey: string
  side: SessionSummary | undefined
  column: 0 | 1 | null
  onHide: () => void
}) {
  const { t } = useTranslation('session')
  const running = side?.status === 'running' || side?.status === 'starting'
  const waiting = side?.status === 'awaiting_permission'
  const label = side && sideAsked(side) ? sideName(side) : t('side.new')
  return (
    <div
      className="ks-side__head ks-side__head--back"
      role="button"
      tabIndex={0}
      aria-label={label}
      onClick={() => bringFloatToFront(sessionId, itemKey, column ?? undefined)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          bringFloatToFront(sessionId, itemKey, column ?? undefined)
        }
      }}
    >
      <span className="ks-side__back-title">
        {running && <TurnDots phase="working" className="size-3.5 shrink-0 text-(--control-on)" />}
        <span className="truncate">{label}</span>
        {waiting && <span className="ks-side__dot" />}
      </span>
      <span className="flex-1" />
      {waiting ? (
        <span className="ks-side__status ks-side__status--wait">{t('side.waiting')}</span>
      ) : running ? (
        <span className="ks-side__status">{t('side.replying')}</span>
      ) : null}
      <Tool icon={MinusSignIcon} label={t('side.hide')} onClick={onHide} />
      {side && (
        <Tool
          icon={SidebarRightIcon}
          label={t('side.dockToPanel')}
          onClick={() => dockSideToPanel(sessionId, side.id)}
        />
      )}
    </div>
  )
}

/** Front float title bar: name (+ dropdown) & `+` on the left; summarize, more, hide & dock on the right. */
function SideHead({
  sessionId,
  itemKey,
  side,
  isNarrow,
  atMaxFloats,
  onHide,
}: {
  sessionId: string
  itemKey: string
  side: SessionSummary | undefined
  isNarrow: boolean
  atMaxFloats: boolean
  onHide: () => void
}) {
  const { t } = useTranslation(['session', 'common', 'sidebar'])
  const sides = useAskedSides(sessionId)
  const digesting = useSideWindow(sessionId, (window) => window.digesting)
  const isDigesting = side !== undefined && digesting.includes(side.id)
  const canAsk = useSideWindow(sessionId, (window) => asksHere(window.setup))
  const old = useThreadsStore(
    (s) => (s.replicas[sessionId]?.state?.session.sideChat?.entries.length ?? 0) > 0,
  )
  const [renaming, setRenaming] = useState(false)
  const asked = side !== undefined && sideAsked(side)
  const answered = asked && (side.lastTurn != null || side.status === 'ready')
  return (
    <>
      {renaming && side ? (
        <input
          autoFocus
          className="ks-side__rename"
          defaultValue={sideName(side)}
          aria-label={t('side.name')}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter') event.currentTarget.blur()
            else if (event.key === 'Escape') {
              event.stopPropagation()
              event.currentTarget.value = ''
              event.currentTarget.blur()
            }
          }}
          onBlur={(event) => {
            nameSide(side.id, event.currentTarget.value)
            setRenaming(false)
          }}
        />
      ) : (
        <>
          {asked || sides.length > 0 || old ? (
            <SideList sessionId={sessionId} itemKey={itemKey} side={side} sides={sides} old={old} />
          ) : (
            <span className="ks-side__name">{t('side.new')}</span>
          )}
          {canAsk && !isNarrow && (
            <Tool
              icon={PlusSignIcon}
              label={atMaxFloats ? t('side.maxFloats') : t('side.addFloat')}
              unavailable={atMaxFloats}
              onClick={() => openNewSide(sessionId, { home: 'float' })}
            />
          )}
        </>
      )}
      <span className="flex-1" />
      {asked && side && (
        <>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="ks-side__sum"
                  disabled={!answered || isDigesting}
                  onClick={() => void sumUpSide(sessionId, side.id, 'float')}
                />
              }
            >
              {isDigesting ? (
                <Spinner className="size-3.5" />
              ) : (
                <Glyph icon={ArrowMoveUpLeftIcon} size={14} />
              )}
              <span>{isDigesting ? t('side.summingUp') : t('side.sumUp')}</span>
            </TooltipTrigger>
            <TooltipContent>{t('side.sumUpNote')}</TooltipContent>
          </Tooltip>
          <SideMoreMenu
            sessionId={sessionId}
            side={side}
            onRename={() => requestAnimationFrame(() => setRenaming(true))}
          />
        </>
      )}
      <Tool icon={MinusSignIcon} label={t('side.hide')} onClick={onHide} />
      {side && !isNarrow && (
        <Tool
          icon={SidebarRightIcon}
          label={t('side.dockToPanel')}
          onClick={() => dockSideToPanel(sessionId, side.id)}
        />
      )}
    </>
  )
}

/** The name button of a float, listing the session's side chats with where each lives. */
function SideList({
  sessionId,
  itemKey,
  side,
  sides,
  old,
}: {
  sessionId: string
  itemKey: string
  side: SessionSummary | undefined
  sides: readonly SessionSummary[]
  old: boolean
}) {
  const { t } = useTranslation(['session', 'common'])
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const floats = useSideWindow(sessionId, (window) => window.floats)
  const sideDocs = useViewStore((s) => s.sideDocs[sessionId])
  const panelSideIds = useMemo(
    () => (sideDocs ?? []).filter((tab) => tab.kind === 'side').map((tab) => tab.id),
    [sideDocs],
  )
  const waiting = sides.some((one) => one.id !== side?.id && one.status === 'awaiting_permission')
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <button
        ref={anchor}
        type="button"
        className="ks-side__name"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <span className="truncate">{side && sideAsked(side) ? sideName(side) : t('side.new')}</span>
        <Glyph icon={ArrowDown01Icon} size={13} />
        {waiting && <span className="ks-side__dot" />}
      </button>
      <DropdownMenuContent anchor={anchor} align="start" className="w-75">
        {sides.map((one) => {
          const inFloat = floats.includes(one.id)
          const inPanel = panelSideIds.includes(one.id)
          const isWaiting = one.status === 'awaiting_permission'
          const isRunning = one.status === 'running' || one.status === 'starting'
          const meta = isWaiting
            ? t('side.waiting')
            : isRunning
              ? t('side.replying')
              : inFloat
                ? t('side.homeFloat')
                : inPanel
                  ? t('side.homePanel')
                  : daysBefore(one.updatedAt) === 1
                    ? t('common:time.yesterdayTitle')
                    : resetDay(one.updatedAt)
          return (
            <DropdownMenuItem
              key={one.id}
              onClick={() => switchFloatSide(sessionId, itemKey, one.id)}
            >
              <SideMark side={one} />
              <span className="min-w-0 flex-1 truncate">{sideName(one)}</span>
              <span
                className={cn(
                  'shrink-0 text-hint',
                  isWaiting ? 'text-(--attention)' : 'text-tertiary',
                )}
              >
                {meta}
              </span>
              <span className="flex w-3.5 shrink-0 justify-center">
                {one.id === side?.id && <Glyph icon={Tick02Icon} size={13} />}
              </span>
            </DropdownMenuItem>
          )
        })}
        {old && (
          <>
            {sides.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem
              onClick={() => {
                const main = useSessionsStore.getState().byId[sessionId]
                if (main) exportSideChat(main)
              }}
            >
              <MenuGlyph icon={Download04Icon} />
              {t('side.exportOld')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
