import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  BubbleChatIcon,
  ClipboardIcon,
  Copy01Icon,
  Eraser01Icon,
  ReloadIcon,
  Search01Icon,
  TextSelectionIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useSessionBotWorkReadOnly } from '@renderer/stores/bots'
import type { AgentId } from '@shared/thread'
import { onAppEvent } from '@renderer/app/events'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { useHostNoticeRoom } from '@renderer/features/shell/host-notice'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { createShellResizeDeferrer, isShellResizing } from '@renderer/features/shell/shell-resize'
import { formatShortcut, isMac } from '@renderer/lib/platform'
import { agentName } from '@renderer/stores/agents'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  replaceStale,
  restartTerminal,
  useTerminalsStore,
  type TerminalState,
} from '@renderer/stores/terminals'
import { useViewStore } from '@renderer/stores/view'
import { useTerminalReconnecting } from './reconnecting'
import { terminalCopyShortcut, terminalFindShortcut, terminalPasteShortcut } from './terminal-keys'
import { TerminalSearchBar } from './terminal-search-bar'
import {
  askAboutSelection,
  copySelection,
  fitNow,
  getInstance,
  mount,
  pasteClipboard,
  unmount,
  type Instance,
} from './xterm-registry'

/** The agent of the session on screen, for "Ask Claude Code". */
function useAsk(): { label: string; agentId: AgentId | null; hostId: string | null } {
  const { t } = useTranslation('terminal')
  const sessionId = useViewStore((s) => (s.main.kind === 'session' ? s.main.sessionId : null))
  const summary = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  if (!summary) return { label: t('view.askGeneric'), agentId: null, hostId: null }
  const hostId = hostOfSession(summary)
  return {
    label: t('view.askAgent', { agent: agentName(summary.agentId, hostId) }),
    agentId: summary.agentId,
    hostId,
  }
}

/** Whether any panel, split, or shell resize handle is actively being dragged. */
function isDraggingResizeHandle(element: Element | null): boolean {
  return (
    isShellResizing(element) ||
    document.querySelector(
      '[data-slot="resizable-handle"]:is([data-separator="active"], [data-dragging])',
    ) !== null
  )
}

/**
 * A terminal's screen. Two show at once while the panel is split; only the focused one takes the
 * keyboard, and only when the user opened, started or picked it. One for a sign-in is on its own:
 * nothing of it goes to a session, and its command is not restarted from here.
 */
export function TerminalView({
  terminal,
  focused = true,
}: {
  terminal: TerminalState
  focused?: boolean
}) {
  const signIn = terminal.signIn === true
  const { t } = useTranslation(['terminal', 'common'])
  const screenRef = useRef<HTMLDivElement>(null)
  const container = useRef<HTMLDivElement>(null)
  const [instance, setInstance] = useState<Instance | null>(null)
  const [selection, setSelection] = useState<{ x: number; y: number } | null>(null)
  const selectionRef = useRef<{ x: number; y: number } | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchInit, setSearchInit] = useState({ query: '', seq: 0 })
  const noticeRoom = useHostNoticeRoom()
  const stopped = terminal.stale
  const reconnecting =
    useTerminalReconnecting(terminal.id) && !stopped && terminal.exitCode === null
  const terminalSessionId = terminal.sessionId ?? terminal.owner?.sessionId ?? null
  const readOnly = useSessionBotWorkReadOnly(terminalSessionId)
  const ask = useAsk()
  const ctrlCopyPaste = useSettingsStore((s) => s.settings.terminal.ctrlCopyPaste)

  const openSearch = useCallback((inst: Instance | null) => {
    if (!inst) return
    const selected = inst.term.hasSelection() ? inst.term.getSelection().trim() : ''
    const singleLine =
      selected && !selected.includes('\n') && selected.length <= 120 ? selected : ''
    setSearchOpen(true)
    setSearchInit((prev) => ({ query: singleLine, seq: prev.seq + 1 }))
  }, [])

  useEffect(() => {
    const target = container.current
    let live = true
    let attached: Instance | null = null
    void getInstance(terminal.id).then((inst) => {
      if (!live || !target) return
      attached = inst
      mount(inst, target, true)
      setInstance(inst)
    })
    return () => {
      live = false
      if (attached) unmount(attached, target)
    }
  }, [terminal.id])

  const wanted = useTerminalsStore((s) => s.focusing === terminal.id)
  useEffect(() => {
    if (!instance || !focused || !wanted) return
    instance.term.focus()
    useTerminalsStore.setState({ focusing: null })
  }, [instance, focused, wanted])

  // Fit on resize; defer reflow while a panel/split handle is dragged and snap immediately on release.
  useEffect(() => {
    const el = container.current
    if (!el || !instance) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let waitingPointerUp = false

    const clearPointerWait = () => {
      if (!waitingPointerUp) return
      waitingPointerUp = false
      window.removeEventListener('pointerup', fitAfterDrag)
      window.removeEventListener('pointercancel', fitAfterDrag)
      window.removeEventListener('lostpointercapture', fitAfterDrag)
      window.removeEventListener('blur', fitAfterDrag)
    }

    const fitAfterDrag = () => {
      clearPointerWait()
      clearTimeout(timer)
      fitNow(instance)
    }

    const scheduleFallbackWhileDragging = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (isDraggingResizeHandle(el)) {
          scheduleFallbackWhileDragging()
          return
        }
        fitAfterDrag()
      }, 180)
    }

    const shellResizeDefer = createShellResizeDeferrer(el, fitAfterDrag)

    const observer = new ResizeObserver(() => {
      clearTimeout(timer)
      if (shellResizeDefer.defer()) {
        clearPointerWait()
        return
      }
      if (isDraggingResizeHandle(el)) {
        if (!waitingPointerUp) {
          waitingPointerUp = true
          window.addEventListener('pointerup', fitAfterDrag)
          window.addEventListener('pointercancel', fitAfterDrag)
          window.addEventListener('lostpointercapture', fitAfterDrag)
          window.addEventListener('blur', fitAfterDrag)
        }
        scheduleFallbackWhileDragging()
        return
      }
      timer = setTimeout(() => {
        fitNow(instance)
      }, 50)
    })
    observer.observe(el)
    // The side panel marks its glide while it opens or closes, and no fit happens until it ends.
    const inSidePanel = el.closest('[data-side-panel]') !== null
    const area = inSidePanel ? el.closest('.kettu-pane-area') : null
    const glide = new MutationObserver(() => fitNow(instance))
    if (area) glide.observe(area, { attributes: true, attributeFilter: ['data-glide'] })
    return () => {
      clearTimeout(timer)
      shellResizeDefer.dispose()
      clearPointerWait()
      observer.disconnect()
      glide.disconnect()
    }
  }, [instance])

  // Under the window's notice a side panel cuts the terminal instead of resizing it: at its foot,
  // or at its top once the line being typed on would be cut.
  useLayoutEffect(() => {
    const el = container.current
    if (!el || !instance || noticeRoom === 0 || !el.closest('[data-side-panel]')) return
    const { term } = instance
    const lift = () => {
      const line = ((term.buffer.active.cursorY + 1) * el.clientHeight) / term.rows
      const over = Math.ceil(line - (el.clientHeight - noticeRoom))
      el.style.transform = over > 0 ? `translateY(${-Math.min(over, noticeRoom)}px)` : ''
    }
    lift()
    const moved = term.onCursorMove(lift)
    return () => {
      moved.dispose()
      el.style.transform = ''
    }
  }, [instance, noticeRoom])

  // Hide the mouse pointer while typing inside the terminal and reveal it once moved.
  useEffect(() => {
    const screen = screenRef.current
    if (!screen) return
    let hidden = false
    let originX = 0
    let originY = 0
    const show = () => {
      if (!hidden) return
      hidden = false
      delete screen.dataset.typing
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement | null)?.closest('.kp-tsearch')) return
      if (
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.key === 'Shift' ||
        e.key === 'Control' ||
        e.key === 'Alt' ||
        e.key === 'Meta' ||
        e.key === 'Escape'
      ) {
        return
      }
      if (!hidden) {
        hidden = true
        screen.dataset.typing = ''
      }
    }
    const onPointerMove = (e: PointerEvent) => {
      if (!hidden) {
        originX = e.clientX
        originY = e.clientY
        return
      }
      if (Math.hypot(e.clientX - originX, e.clientY - originY) > 4) {
        originX = e.clientX
        originY = e.clientY
        show()
      }
    }
    screen.addEventListener('keydown', onKeyDown, true)
    screen.addEventListener('pointermove', onPointerMove, { passive: true })
    screen.addEventListener('pointerdown', show, { passive: true })
    screen.addEventListener('pointerleave', show, { passive: true })
    return () => {
      show()
      screen.removeEventListener('keydown', onKeyDown, true)
      screen.removeEventListener('pointermove', onPointerMove)
      screen.removeEventListener('pointerdown', show)
      screen.removeEventListener('pointerleave', show)
    }
  }, [])

  // The Ask button sits at the end of the selection; skip work during scroll when nothing is selected.
  useEffect(() => {
    if (!instance) return
    const { term } = instance
    const update = () => {
      const hasSel = term.hasSelection()
      if (!hasSel) {
        if (selectionRef.current !== null) {
          selectionRef.current = null
          setSelection(null)
        }
        return
      }
      const position = term.getSelectionPosition()
      const el = container.current
      if (!position || !el) {
        if (selectionRef.current !== null) {
          selectionRef.current = null
          setSelection(null)
        }
        return
      }
      const cellWidth = el.clientWidth / term.cols
      const cellHeight = el.clientHeight / term.rows
      const row = position.end.y - term.buffer.active.viewportY
      if (row < 0 || row >= term.rows) {
        if (selectionRef.current !== null) {
          selectionRef.current = null
          setSelection(null)
        }
        return
      }
      const next = {
        x: el.offsetLeft + Math.min(el.clientWidth - 140, position.end.x * cellWidth),
        y: el.offsetTop + (row + 1) * cellHeight,
      }
      selectionRef.current = next
      setSelection(next)
    }
    const a = term.onSelectionChange(update)
    const b = term.onScroll(() => {
      if (selectionRef.current !== null || term.hasSelection()) update()
    })
    return () => {
      a.dispose()
      b.dispose()
    }
  }, [instance])

  useEffect(
    () =>
      onAppEvent((event) => {
        if (!instance) return
        if (event.kind === 'ask-selection') {
          if (focused && !readOnly && !signIn) askAboutSelection(instance)
        } else if (event.kind === 'find-in-terminal') {
          if (event.terminalId ? event.terminalId === terminal.id : focused) {
            openSearch(instance)
          }
        }
      }),
    [instance, focused, readOnly, signIn, openSearch, terminal.id],
  )

  const exited = terminal.exitCode !== null

  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger
          render={
            <div
              ref={screenRef}
              className="kp-tscreen"
              data-terminal={terminal.id}
              data-notice={noticeRoom > 0 || undefined}
            />
          }
        >
          <div ref={container} className="kp-tscreen__xterm" />
          {/* Over the screen, so the terminal keeps its size. */}
          {reconnecting && (
            <div
              role="status"
              className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center"
            >
              <span className="flex items-center gap-1.5 rounded-2xl bg-popover px-3 py-1 text-xs text-secondary shadow-menu">
                <Spinner className="size-3" />
                {t('view.reconnecting')}
              </span>
            </div>
          )}
          {searchOpen && instance && (
            <TerminalSearchBar
              instance={instance}
              initialQuery={searchInit.query}
              openSeq={searchInit.seq}
              onClose={() => setSearchOpen(false)}
            />
          )}
          {!readOnly && !signIn && selection && instance && (
            <button
              type="button"
              className="kp-ask"
              style={{ left: Math.max(0, selection.x), top: selection.y + 6 }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => askAboutSelection(instance)}
            >
              {ask.agentId && <AgentMark agent={ask.agentId} size={13} hostId={ask.hostId} />}
              {ask.label}
              <kbd>{formatShortcut('Mod+L')}</kbd>
            </button>
          )}
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem
            disabled={!instance?.term.hasSelection()}
            onClick={() => instance && void copySelection(instance)}
          >
            <PaneIcon icon={Copy01Icon} size={16} />
            {t('common:actions.copy')}
            <ContextMenuShortcut>{terminalCopyShortcut(isMac, ctrlCopyPaste)}</ContextMenuShortcut>
          </ContextMenuItem>
          {!readOnly && (
            <ContextMenuItem onClick={() => instance && void pasteClipboard(instance)}>
              <PaneIcon icon={ClipboardIcon} size={16} />
              {t('view.paste')}
              <ContextMenuShortcut>
                {terminalPasteShortcut(isMac, ctrlCopyPaste)}
              </ContextMenuShortcut>
            </ContextMenuItem>
          )}
          <ContextMenuItem onClick={() => openSearch(instance)}>
            <PaneIcon icon={Search01Icon} size={16} />
            {t('view.find')}
            <ContextMenuShortcut>{terminalFindShortcut(isMac)}</ContextMenuShortcut>
          </ContextMenuItem>
          <ContextMenuItem onClick={() => instance?.term.selectAll()}>
            <PaneIcon icon={TextSelectionIcon} size={16} />
            {t('view.selectAll')}
          </ContextMenuItem>
          {!readOnly && (
            <>
              <ContextMenuItem onClick={() => instance?.term.clear()}>
                <PaneIcon icon={Eraser01Icon} size={16} />
                {t('view.clear')}
              </ContextMenuItem>
              {!signIn && (
                <>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    disabled={!instance?.term.hasSelection()}
                    onClick={() => instance && askAboutSelection(instance)}
                  >
                    <PaneIcon icon={BubbleChatIcon} size={16} />
                    {ask.label}
                    <ContextMenuShortcut>{formatShortcut('Mod+L')}</ContextMenuShortcut>
                  </ContextMenuItem>
                </>
              )}
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
      {(exited || stopped) && (
        <div className="kp-texit" data-failed={stopped || undefined}>
          <span className="min-w-0 flex-1 truncate">
            {stopped ? t('view.stopped') : t('view.exited', { code: terminal.exitCode })}
          </span>
          {!readOnly && !signIn && (
            <button
              type="button"
              className="kp-btn kp-btn--sm"
              onClick={() =>
                stopped ? void replaceStale(terminal.id) : void restartTerminal(terminal.id)
              }
            >
              <PaneIcon icon={ReloadIcon} size={13} />
              {t('view.restart')}
            </button>
          )}
        </div>
      )}
    </>
  )
}
