import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FocusEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowMoveUpLeftIcon,
  Download04Icon,
  MinusSignIcon,
  PencilEdit02Icon,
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
import { pressWaitingCard, firstWaiting } from '@renderer/features/session/waiting-card'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { PaneContext } from '@renderer/features/split/pane-context'
import { daysBefore, resetDay } from '@renderer/lib/format'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { sideAsked, useSideWindow, useSidesStore } from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  asksHere,
  hideSide,
  nameSide,
  newSide,
  openSide,
  pickSide,
  sideName,
  sumUpSide,
} from './side-actions'
import { SideChatContext } from './side-context'
import {
  SideBlank,
  SideCannotAsk,
  SideMark,
  SideMoreMenu,
  useSideArrival,
  useSidePaneContext,
} from './side-parts'
import { EDGES, useSideFrame } from './use-side-frame'
import { useAskedSides } from './use-sides'
import './side-window.css'

/**
 * The window of a session's side chats: it comes out of the bottom right corner over whatever is
 * there, and nothing under it moves. What it shows is a session like any other, smaller.
 */
export default function SideWindow({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation(['session', 'common'])
  const shown = useSideWindow(sessionId, (window) => window.shown)
  const openingFresh = useSideWindow(sessionId, (window) => window.openingFresh)
  const side = useSessionsStore((s) => {
    const summary = openingFresh || shown === null ? undefined : s.byId[shown]
    return summary?.side ? summary : undefined
  })
  const setup = useSideWindow(sessionId, (window) => window.setup)
  const error = useSideWindow(sessionId, (window) => window.error)
  const { frame, onMoveStart, onResizeStart, onReset } = useSideFrame()
  const focus = useSideFocus(sessionId, side?.id ?? null, frame)
  useSideArrival(side?.id ?? null)
  const here = useMemo(
    () => (side ? { sideId: side.id, mainId: sessionId, place: 'float' as const } : null),
    [side?.id, sessionId], // eslint-disable-line react-hooks/exhaustive-deps -- its id is all it takes.
  )
  const pane = useSidePaneContext(side)
  // One asked before its session went to an agent without side chats can still be read.
  const readable = side !== undefined && (asksHere(setup) || sideAsked(side) || setup === null)
  return (
    <section
      ref={frame}
      tabIndex={-1}
      aria-label={t('side.title')}
      data-side-window=""
      data-kettu-pane="side-chat"
      className="ks-side-window"
      {...focus}
      {...KEEP_DRAGS}
    >
      <div
        className="ks-side__head"
        onPointerDown={onMoveStart}
        onDoubleClick={(event) => {
          if (!(event.target as Element).closest('button, input')) onReset()
        }}
      >
        <SideHead sessionId={sessionId} side={side} />
      </div>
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
      ) : !openingFresh && setup && !asksHere(setup) ? (
        <SideCannotAsk sessionId={sessionId} />
      ) : (
        <div className="ks-side__note">
          {error ? (
            <>
              <p role="alert">{error}</p>
              <Button size="sm" variant="outline" onClick={() => openSide(sessionId)}>
                {t('common:actions.retry')}
              </Button>
            </>
          ) : (
            <Spinner className="size-4 text-muted-foreground" />
          )}
        </div>
      )}
      {EDGES.map((edge) => (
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

// Files dropped on it are for the side chat, not for the session around it.
const keep = (event: DragEvent): void => event.stopPropagation()
const KEEP_DRAGS = { onDragEnter: keep, onDragOver: keep, onDragLeave: keep, onDrop: keep }

/** Notes whether the keyboard is in the window, and has Escape close it. */
function useSideFocus(
  sessionId: string,
  sideId: string | null,
  frame: RefObject<HTMLElement | null>,
) {
  const activeKey = sideId ?? sessionId
  const leave = useCallback(() => {
    useSidesStore.setState((s) => (s.active === activeKey ? { active: null } : s))
  }, [activeKey])
  useEffect(() => leave, [leave])
  useEffect(() => {
    const el = frame.current
    if (!el) return
    // Before the composer sees it, which would take it as stopping the answer.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      if (event.target instanceof HTMLInputElement || isSessionOverlayOpen(el)) return
      event.preventDefault()
      event.stopPropagation()
      if (sideId && firstWaiting(sideId)) pressWaitingCard(sideId, 'escape', event.repeat)
      else hideSide(sessionId)
    }
    el.addEventListener('keydown', onKeyDown, true)
    return () => el.removeEventListener('keydown', onKeyDown, true)
  }, [sessionId, sideId, frame])
  return {
    onFocus: () => {
      if (useSidesStore.getState().active !== activeKey) useSidesStore.setState({ active: activeKey })
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      const next = event.relatedTarget
      // A menu of its own is outside it in the page, and hands the focus back as it closes.
      if (next instanceof Node && !event.currentTarget.contains(next)) {
        if (!(next instanceof Element && next.closest('[data-overlay-layer]'))) leave()
      }
    },
  }
}

function Tool({
  icon,
  label,
  shortcut,
  disabled,
  onClick,
}: {
  icon: IconSvgElement
  label: string
  shortcut?: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="kp-tool"
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
          />
        }
      >
        <PaneIcon icon={icon} size={15} />
      </TooltipTrigger>
      <TooltipContent>
        {label}
        {shortcut && <span className="ml-1.5 opacity-60">{shortcut}</span>}
      </TooltipContent>
    </Tooltip>
  )
}

/** The title bar: which side chat it is and the others, and what can be done with it. */
function SideHead({ sessionId, side }: { sessionId: string; side: SessionSummary | undefined }) {
  const { t } = useTranslation(['session', 'common', 'sidebar'])
  const shortcut = useFormattedShortcut('sideChat')
  const sides = useAskedSides(sessionId)
  const digesting = useSideWindow(sessionId, (window) => window.digesting)
  const canAsk = useSideWindow(sessionId, (window) => asksHere(window.setup))
  // Side questions asked before there were side chats, which only the export still reads.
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
      ) : asked || sides.length > 0 || old ? (
        <SideList sessionId={sessionId} side={side} sides={sides} old={old} />
      ) : (
        <span className="ks-side__name">{t('side.title')}</span>
      )}
      <span className="flex-1" />
      {asked && (
        <>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="ks-side__sum"
                  disabled={!answered || digesting !== null}
                  onClick={() => void sumUpSide(sessionId, side.id)}
                />
              }
            >
              {digesting === side.id ? (
                <Spinner className="size-3.5" />
              ) : (
                <Glyph icon={ArrowMoveUpLeftIcon} size={14} />
              )}
              <span>{digesting === side.id ? t('side.summingUp') : t('side.sumUp')}</span>
            </TooltipTrigger>
            <TooltipContent>{t('side.sumUpNote')}</TooltipContent>
          </Tooltip>
          {canAsk && (
            <Tool
              icon={PencilEdit02Icon}
              label={t('side.new')}
              onClick={() => newSide(sessionId)}
            />
          )}
          <SideMoreMenu
            sessionId={sessionId}
            side={side}
            onRename={() => requestAnimationFrame(() => setRenaming(true))}
          />
        </>
      )}
      <Tool
        icon={MinusSignIcon}
        label={t('side.hide')}
        shortcut={shortcut}
        onClick={() => hideSide(sessionId)}
      />
    </>
  )
}

/** The name of the side chat shown, which opens the list of the session's side chats. */
function SideList({
  sessionId,
  side,
  sides,
  old,
}: {
  sessionId: string
  side: SessionSummary | undefined
  sides: readonly SessionSummary[]
  old: boolean
}) {
  const { t } = useTranslation(['session', 'common'])
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const waiting = sides.some((one) => one.id !== side?.id && one.status === 'awaiting_permission')
  return (
    // A press on the name may be the start of a drag, so the menu opens with the click after it.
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
        {sides.map((one) => (
          <DropdownMenuItem key={one.id} onClick={() => pickSide(sessionId, one.id)}>
            <SideMark side={one} />
            <span className="min-w-0 flex-1 truncate">{sideName(one)}</span>
            <span className="shrink-0 text-hint text-tertiary">
              {one.status === 'awaiting_permission'
                ? t('side.waiting')
                : one.status === 'running'
                  ? t('side.replying')
                  : daysBefore(one.updatedAt) === 1
                    ? t('common:time.yesterdayTitle')
                    : resetDay(one.updatedAt)}
            </span>
            <span className="flex w-3.5 shrink-0 justify-center">
              {one.id === side?.id && <Glyph icon={Tick02Icon} size={13} />}
            </span>
          </DropdownMenuItem>
        ))}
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
