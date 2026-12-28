import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog'
import { DragDropProvider, type DragEndEvent } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  ComputerTerminal01Icon,
  Layout2ColumnIcon,
  LayoutRightIcon,
  MessageAdd01Icon,
  PencilEdit02Icon,
  PlusSignIcon,
  Tick02Icon,
  UnavailableIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { useShallow } from 'zustand/react/shallow'
import { useSessionBotWorkReadOnly } from '@renderer/stores/bots'
import type { SurfaceControl } from '@shared/control'
import { terminalTabTooltip } from '@shared/terminal-tab-tooltip'
import type { AgentId } from '@shared/thread'
import { emitAppEvent, onAppEvent } from '@renderer/app/events'
import { tabSensors } from '@renderer/components/tab-sensors'
import { beginShellResize, createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { AlertDialog } from '@renderer/components/ui/alert-dialog'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { newSessionDraftId } from '@renderer/features/session/composer/drafts'
import { surfaceMention } from '@renderer/features/session/composer/chips'
import { moveTerminalPlacement } from '@renderer/features/shell/open-surfaces'
import { hostNoticeRoom } from '@renderer/features/shell/host-notice'
import { PaneIcon, PaneSpinner, PanelButton } from '@renderer/features/shell/panel-button'
import { SHEET, SHEET_BELOW } from '@renderer/features/shell/sheet'
import { host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { formatShortcut } from '@renderer/lib/platform'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { resolveInlineRenameValue } from '@shared/inline-rename'
import { pressPoint, useRenameCaret, type CaretPoint } from '@renderer/lib/rename-caret'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { ThemedControl } from '@renderer/features/theme-components/themed-control'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  bottomHeightBounds,
  clampBottomTerminalHeight,
  dragBottomTerminalHeight,
  resetBottomTerminalHeight,
  setBottomTerminalHeight,
  stepBottomTerminalHeight,
  useBottomTerminalHeight,
} from '@renderer/stores/terminal-dock'
import {
  createTerminal,
  forgetTerminal,
  isRunningTerminal,
  killTerminal,
  moveTerminal,
  renameTerminal,
  showTerminal,
  terminalsOf,
  toggleSplit,
  useTerminalsStore,
  type TerminalState,
} from '@renderer/stores/terminals'
import {
  closeBottomTerminal,
  newSessionPanelPath,
  panelBrowserSession,
  panelSession,
} from '@renderer/stores/view'
import { TabMark } from '@renderer/features/shell/tab-mark'
import { useTabRowFit } from '@renderer/features/shell/tab-row-fit'
import { requestCloseAllTerminals } from './close-all-terminals-model'
import { TerminalFolderPicker } from './terminal-folder-menu'
import { openTerminalForFolder, type TerminalFolderOption } from './terminal-folders'
import { TerminalPanel } from './terminal-panel'

const SLOW_START_MS = 400

type Tone = 'fox' | 'live'

interface TerminalTabItem {
  id: string
  name: string
  title: string
  selected: boolean
  control: Exclude<SurfaceControl['kind'], 'idle'> | null
  dot: { tone: Tone; label: string } | null
  code: number | null
  terminal: TerminalState
  agent: string
  shared: boolean
}

const CONTROL_NOTE = {
  agent: 'tabs.agentUsing',
  you: 'tabs.agentWaiting',
  asks: 'tabs.agentAsks',
} as const

function controlOf(control: SurfaceControl | undefined): TerminalTabItem['control'] {
  return control && control.kind !== 'idle' ? control.kind : null
}

/**
 * The bottom-docked terminal below the session main area: a vertical resize handle, a compact tab
 * bar with Move to side and Hide controls, and the live `TerminalPanel`.
 */
export function TerminalBottomDock({
  panel,
  projectPath,
  containerRef,
  allowMoveToSide = true,
}: {
  panel: string
  projectPath: string
  containerRef: RefObject<HTMLDivElement | null>
  allowMoveToSide?: boolean
}) {
  const { t } = useTranslation('terminal')
  const preferredHeight = useBottomTerminalHeight((s) => s.height)
  const [availableHeight, setAvailableHeight] = useState(0)
  const [dragging, setDragging] = useState(false)
  const dockRef = useRef<HTMLDivElement>(null)
  const resizerRef = useRef<HTMLDivElement>(null)
  const liveHeightRef = useRef<number | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => () => dragCleanupRef.current?.(), [])

  useLayoutEffect(() => {
    const live = liveHeightRef.current
    if (live === null || !dockRef.current) return
    dockRef.current.style.height = `${live}px`
  })

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    const measure = () => {
      const gap = resizerRef.current?.offsetHeight ?? 0
      setAvailableHeight(Math.max(0, container.clientHeight + hostNoticeRoom() - gap))
    }
    measure()
    const resizeDefer = createShellResizeDeferrer(container, measure)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      measure()
    })
    observer.observe(container)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [containerRef])

  const bounds = bottomHeightBounds(availableHeight)
  const height =
    availableHeight > 0
      ? clampBottomTerminalHeight(preferredHeight, availableHeight)
      : preferredHeight

  const onResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || availableHeight <= 0) return
    const ownDock = dockRef.current
    if (!ownDock) return
    dragCleanupRef.current?.()
    event.preventDefault()
    const handle = event.currentTarget
    const pointerId = event.pointerId
    handle.setPointerCapture(pointerId)
    const startY = event.clientY
    const startHeight = height
    const room = availableHeight
    const measureOtherDockRoom = (element: HTMLElement): number => {
      const parent = element.parentElement
      const prev = element.previousElementSibling
      const gap = prev instanceof HTMLElement ? prev.offsetHeight : 0
      return parent ? Math.max(0, parent.clientHeight - gap) : 0
    }
    const dockRooms = new Map<HTMLElement, number>()
    for (const element of document.querySelectorAll<HTMLElement>(
      '[data-kettu-region="bottom-dock"]',
    )) {
      dockRooms.set(element, element === ownDock ? room : measureOtherDockRoom(element))
    }
    const releaseShellResize = beginShellResize(containerRef.current ?? ownDock)
    handle.setAttribute('data-separator', 'active')
    let latest = startHeight
    let moved = false
    let finished = false
    setDragging(true)

    const applyLiveHeight = (targetHeight: number) => {
      const elements = Array.from(
        document.querySelectorAll<HTMLElement>('[data-kettu-region="bottom-dock"]'),
      )
      for (const element of elements) {
        if (!dockRooms.has(element)) {
          dockRooms.set(element, element === ownDock ? room : measureOtherDockRoom(element))
        }
      }
      for (const element of elements) {
        const dockRoom = dockRooms.get(element) ?? 0
        const applied =
          element === ownDock || dockRoom <= 0
            ? targetHeight
            : clampBottomTerminalHeight(targetHeight, dockRoom)
        element.style.height = `${applied}px`
      }
    }

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      if (moveEvent.isTrusted && moveEvent.buttons === 0) {
        finish(true)
        return
      }
      const next = dragBottomTerminalHeight(startHeight, room, moveEvent.clientY - startY)
      if (next === latest) return
      moved = true
      latest = next
      liveHeightRef.current = next
      applyLiveHeight(next)
      handle.setAttribute('aria-valuenow', String(next))
    }

    const finish = (commit: boolean) => {
      if (finished) return
      finished = true
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onCancel)
      handle.removeEventListener('lostpointercapture', onUp)
      window.removeEventListener('blur', onUp)
      dragCleanupRef.current = null
      if (handle.hasPointerCapture(pointerId)) {
        handle.releasePointerCapture(pointerId)
      }
      liveHeightRef.current = null
      if (commit && moved) {
        setBottomTerminalHeight(latest)
      } else if (!commit && moved) {
        const stored = useBottomTerminalHeight.getState().height
        for (const [element, dockRoom] of dockRooms) {
          const restored = dockRoom > 0 ? clampBottomTerminalHeight(stored, dockRoom) : stored
          element.style.height = `${restored}px`
        }
        const restoredOwn = room > 0 ? clampBottomTerminalHeight(stored, room) : stored
        handle.setAttribute('aria-valuenow', String(restoredOwn))
      }
      handle.removeAttribute('data-separator')
      setDragging(false)
      releaseShellResize()
    }

    const onUp = () => finish(true)
    const onCancel = () => finish(false)

    dragCleanupRef.current = () => finish(true)
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onCancel)
    handle.addEventListener('lostpointercapture', onUp)
    window.addEventListener('blur', onUp)
  }

  const onResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (availableHeight <= 0) return
    const next = stepBottomTerminalHeight(height, availableHeight, event.key, event.shiftKey)
    if (next === undefined) return
    event.preventDefault()
    if (next === null) resetBottomTerminalHeight()
    else setBottomTerminalHeight(next)
  }

  return (
    <>
      <div
        ref={resizerRef}
        role="separator"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label={t('panel.resize')}
        aria-valuemin={bounds.min}
        aria-valuemax={bounds.max}
        aria-valuenow={height}
        title={t('panel.resizeHint')}
        data-slot="resizable-handle"
        data-separator={dragging ? 'active' : undefined}
        className="kp-dock-resizer app-region-no-drag"
        onMouseDown={(event) => {
          if (event.button === 0) event.preventDefault()
        }}
        onPointerDown={onResizePointerDown}
        onDoubleClick={resetBottomTerminalHeight}
        onKeyDown={onResizeKeyDown}
      >
        <div className="kp-dock-resizer__grip" />
      </div>
      <div
        ref={dockRef}
        data-kettu-region="bottom-dock"
        data-kettu-pane="terminal"
        data-bottom-terminal={panel}
        className={cn('kp-pane kp-bottom-dock', SHEET, SHEET_BELOW)}
        style={{ height }}
      >
        <LinkSessionContext value={panelBrowserSession(panel)}>
          <TerminalBottomHeader
            panel={panel}
            projectPath={projectPath}
            dockRef={dockRef}
            allowMoveToSide={allowMoveToSide}
          />
          <TerminalPanel projectPath={projectPath} panel={panel} />
        </LinkSessionContext>
      </div>
    </>
  )
}

function useTerminalTabItems(panel: string, projectPath: string): TerminalTabItem[] {
  const { t } = useTranslation(['terminal', 'browser', 'shell'])
  const { t: tb } = useTranslation('browser')
  const sessionId = panelSession(panel)
  const hostId = hostOfPath(projectPath)
  const terminals = useTerminalsStore(useShallow((s) => terminalsOf(s.byId, panel, s.order[panel])))
  const activeId = useTerminalsStore((s) => s.active[panel])
  const rightId = useTerminalsStore((s) => s.split[panel] ?? null)
  const controls = useTerminalsStore((s) => s.controls)
  const sessionAgent = useSessionsStore((s) => (sessionId ? s.byId[sessionId]?.agentId : null))

  return useMemo(() => {
    const agent = (id: AgentId | null | undefined) => (id ? agentName(id, hostId) : '')
    const note = (control: NonNullable<TerminalTabItem['control']>, name: string) =>
      tb(CONTROL_NOTE[control], { agent: name })
    const right = terminals.find((terminal) => terminal.id === rightId) ?? null
    const active =
      terminals.find((terminal) => terminal.id === activeId) ??
      terminals.filter((terminal) => terminal.id !== right?.id).at(-1)
    return terminals.map((terminal): TerminalTabItem => {
      const selected = terminal.id === active?.id || (!!right && terminal.id === right.id)
      const exited = terminal.exitCode !== null
      const dot: TerminalTabItem['dot'] =
        terminal.waiting === 'password' && !terminal.stale
          ? { tone: 'fox', label: t('terminal:tab.password') }
          : terminal.activity && !selected
            ? { tone: 'fox', label: t('terminal:tab.newOutput') }
            : terminal.busy && !exited
              ? { tone: 'live', label: t('terminal:tab.running') }
              : null
      const control = controlOf(controls[terminal.id]) ?? (terminal.agentAsks ? 'asks' : null)
      const automatic = terminal.title || terminal.shell
      const name = terminal.name ?? automatic
      const owner = terminal.owner ? agent(terminal.owner.agentId) : null
      const shared =
        !terminal.owner && terminal.agentAllowed
          ? t('shell:surfaces.shared', { agent: agent(sessionAgent) })
          : null
      return {
        id: terminal.id,
        name,
        title: terminalTabTooltip({
          name: terminal.name,
          automatic,
          controlNote: control ? note(control, owner ?? agent(sessionAgent)) : null,
          owner,
          shared,
          dotLabel: dot?.label,
        }),
        selected,
        control,
        dot,
        code: exited ? terminal.exitCode : null,
        terminal,
        agent: agent(sessionAgent),
        shared: !terminal.owner && terminal.agentAllowed,
      }
    })
  }, [t, tb, hostId, sessionAgent, terminals, activeId, rightId, controls])
}

function TerminalBottomHeader({
  panel,
  projectPath,
  dockRef,
  allowMoveToSide,
}: {
  panel: string
  projectPath: string
  dockRef: RefObject<HTMLDivElement | null>
  allowMoveToSide: boolean
}) {
  const { t } = useTranslation(['terminal', 'shell', 'browser', 'common'])
  const toggleTerminalShortcut = useFormattedShortcut('toggleTerminal')
  const sessionId = panelSession(panel)
  const readOnly = useSessionBotWorkReadOnly(sessionId)
  const items = useTerminalTabItems(panel, projectPath)
  const split = useTerminalsStore((s) => !!s.split[panel])
  const [closing, setClosing] = useState<TerminalTabItem[]>([])
  const [starting, setStarting] = useState(false)
  const signature = items
    .map(
      (item) =>
        `${item.id}|${item.name}|${item.selected}|${item.control}|${item.dot?.tone}|${item.code}`,
    )
    .join('\n')
  const { stripRef, tight } = useTabRowFit(`${signature}|${starting}`)

  const drop = useCallback((item: TerminalTabItem) => {
    if (item.terminal.stale) forgetTerminal(item.id)
    else void killTerminal(item.id)
  }, [])

  const close = useCallback(
    (item: TerminalTabItem) => {
      if (items.length <= 1) closeBottomTerminal(panel)
      drop(item)
    },
    [items.length, panel, drop],
  )

  const requestClose = useCallback(
    (item: TerminalTabItem) => {
      if (readOnly) return
      if (isRunningTerminal(item.terminal)) setClosing((waiting) => [...waiting, item])
      else close(item)
    },
    [close, readOnly],
  )

  const closeMany = useCallback(
    (targets: TerminalTabItem[], keep: TerminalTabItem) => {
      if (readOnly) return
      if (targets.some((item) => item.selected)) showTerminal(panel, keep.id)
      for (const item of targets.filter((other) => !isRunningTerminal(other.terminal))) {
        drop(item)
      }
      setClosing((waiting) => [
        ...waiting,
        ...targets.filter((other) => isRunningTerminal(other.terminal)),
      ])
    },
    [panel, drop, readOnly],
  )

  // Mod+W while the bottom terminal dock was used last closes the focused terminal tab.
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'close-bottom-terminal-tab') return
        if (readOnly) {
          closeBottomTerminal(panel)
          return
        }
        const terminals = useTerminalsStore.getState()
        const right = terminals.split[panel] ?? null
        const focused = terminals.focusedSide[panel] === 'right' && right ? right : null
        const target = items.find(
          (item) => item.selected && (focused ? item.id === focused : item.id !== right),
        )
        if (target) requestClose(target)
        else closeBottomTerminal(panel)
      }),
    [items, readOnly, requestClose, panel],
  )

  const newTerminal = () => {
    if (readOnly) return
    const slow = window.setTimeout(() => setStarting(true), SLOW_START_MS)
    void createTerminal(projectPath, panel).finally(() => {
      window.clearTimeout(slow)
      setStarting(false)
    })
  }

  const newTerminalInFolder = (option: TerminalFolderOption) => {
    if (readOnly) return
    const slow = window.setTimeout(() => setStarting(true), SLOW_START_MS)
    void openTerminalForFolder(option, projectPath, panel).finally(() => {
      window.clearTimeout(slow)
      setStarting(false)
    })
  }

  const dragEnded = (event: DragEndEvent) => {
    if (event.canceled) return
    const source = event.operation.source ?? null
    if (!isSortable(source)) return
    const id = String(source.id)
    if (source.index !== source.initialIndex) {
      moveTerminal(panel, id, source.index)
      return
    }
    if (event.nativeEvent?.type.startsWith('pointer')) showTerminal(panel, id)
  }

  const asked = closing[0] ?? null

  return (
    <div className="kp-head kp-head--tabs kp-head--dock">
      <div className="kp-head__main">
        <DragDropProvider sensors={tabSensors} onDragEnd={dragEnded}>
          <div
            ref={stripRef}
            role="tablist"
            data-kettu-slot="tabs"
            aria-label={t('terminal:panel.tabs')}
            className="kp-stabs"
            data-tight={tight || undefined}
          >
            {items.map((item, index) => (
              <BottomTerminalTab
                key={item.id}
                panel={panel}
                projectPath={projectPath}
                item={item}
                index={index}
                split={split}
                readOnly={readOnly}
                allowMoveToSide={allowMoveToSide}
                onSelect={() => showTerminal(panel, item.id)}
                onClose={() => requestClose(item)}
                onCloseOthers={
                  items.length > 1
                    ? () =>
                        closeMany(
                          items.filter((other) => other.id !== item.id),
                          item,
                        )
                    : null
                }
                onCloseRight={
                  index < items.length - 1 ? () => closeMany(items.slice(index + 1), item) : null
                }
                onCloseAll={() => void requestCloseAllTerminals(panel)}
              />
            ))}
            {starting && (
              <span className="kp-stab">
                <span className="kp-stab__btn">
                  <span className="kp-stab__icon">
                    <PaneSpinner />
                  </span>
                  <span className="kp-stab__name">{t('terminal:panel.starting')}</span>
                </span>
              </span>
            )}
          </div>
        </DragDropProvider>
        {!readOnly && (
          <>
            <PanelButton
              label={t('terminal:panel.newTerminal')}
              shortcut={formatShortcut('Ctrl+Shift+`')}
              size="icon-xs"
              onClick={newTerminal}
            >
              <PaneIcon icon={PlusSignIcon} size={14} />
            </PanelButton>
            <TerminalFolderPicker
              projectPath={projectPath}
              panel={panel}
              onPick={newTerminalInFolder}
            />
          </>
        )}
      </div>
      <div className="kp-head__tools app-region-no-drag">
        {tight && <DockCountMenu items={items} onSelect={(item) => showTerminal(panel, item.id)} />}
        {!readOnly && items.length > 0 && (
          <PanelButton
            label={split ? t('terminal:panel.unsplit') : t('terminal:panel.split')}
            pressed={split}
            size="icon-xs"
            onClick={() => void toggleSplit(projectPath, panel)}
          >
            <PaneIcon icon={Layout2ColumnIcon} size={15} />
          </PanelButton>
        )}
        {allowMoveToSide && (
          <PanelButton
            label={t('terminal:panel.moveToSide')}
            size="icon-xs"
            onClick={() => moveTerminalPlacement('side', panel)}
          >
            <PaneIcon icon={LayoutRightIcon} size={15} />
          </PanelButton>
        )}
        <PanelButton
          label={t('terminal:panel.hide')}
          shortcut={toggleTerminalShortcut}
          size="icon-xs"
          onClick={() => closeBottomTerminal(panel)}
        >
          <PaneIcon icon={Cancel01Icon} size={15} />
        </PanelButton>
      </div>
      <EndBottomTerminal
        container={dockRef}
        closing={asked}
        onCancel={() => setClosing((waiting) => waiting.slice(1))}
        onConfirm={() => {
          const item = asked && items.find((other) => other.id === asked.id)
          if (item) close(item)
          setClosing((waiting) => waiting.slice(1))
        }}
      />
    </div>
  )
}

function BottomTerminalTab({
  panel,
  projectPath,
  item,
  index,
  split,
  readOnly,
  allowMoveToSide,
  onSelect,
  onClose,
  onCloseOthers,
  onCloseRight,
  onCloseAll,
}: {
  panel: string
  projectPath: string
  item: TerminalTabItem
  index: number
  split: boolean
  readOnly: boolean
  allowMoveToSide: boolean
  onSelect: () => void
  onClose: () => void
  onCloseOthers: (() => void) | null
  onCloseRight: (() => void) | null
  onCloseAll: () => void
}) {
  const { t } = useTranslation(['terminal', 'shell', 'browser', 'common'])
  const [editing, setEditing] = useState(false)
  const [caretAt, setCaretAt] = useState<CaretPoint | null>(null)
  const button = useRef<HTMLButtonElement | null>(null)
  const refocus = useRef(false)
  const renameAfterMenu = useRef(false)
  const themed = useThemeComponent('panel.tab')
  const { ref, handleRef, isDragging } = useSortable({ id: item.id, index, disabled: editing })
  const setButton = useCallback(
    (element: HTMLButtonElement | null) => {
      button.current = element
      handleRef(element)
    },
    [handleRef],
  )

  useEffect(() => {
    if (item.selected) button.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [item.selected])

  useEffect(() => {
    if (editing || !refocus.current) return
    refocus.current = false
    button.current?.focus()
  }, [editing])

  const startRename = (at: CaretPoint | null) => {
    setCaretAt(at)
    setEditing(true)
  }
  const finishRename = (value: string | null, restoreFocus: boolean) => {
    if (value !== null) void renameTerminal(item.id, value)
    refocus.current = restoreFocus
    setEditing(false)
  }

  const closeLabel = t('terminal:tab.close', { name: item.name })

  const mark = (
    <TabMark icon={<PaneIcon icon={ComputerTerminal01Icon} size={14} />} control={item.control} />
  )
  const tab = (
    <button
      ref={setButton}
      type="button"
      role="tab"
      aria-selected={item.selected}
      title={item.title}
      onClick={onSelect}
      onDoubleClick={(event) => !readOnly && startRename(pressPoint(event))}
      onAuxClick={(event) => event.button === 1 && onClose()}
      className="kp-stab__btn"
      style={editing ? { visibility: 'hidden' } : undefined}
    >
      <span className="kp-stab__icon">
        {mark}
        {item.dot && <span aria-hidden className="kp-stab__badge" data-tone={item.dot.tone} />}
      </span>
      <span className="kp-stab__name">{item.name}</span>
      {item.code !== null && (
        <span className="kp-stab__code" data-failed={item.code !== 0 || undefined}>
          {item.code}
        </span>
      )}
      {item.dot && (
        <span
          role="img"
          aria-label={item.dot.label}
          data-kettu-slot="status-dot"
          data-status={item.dot.tone === 'live' ? 'live' : 'active'}
          className="kp-stab__dot"
          data-tone={item.dot.tone}
        />
      )}
    </button>
  )

  return (
    <ContextMenu
      disabled={editing}
      onOpenChangeComplete={(open) => {
        if (open || !renameAfterMenu.current) return
        renameAfterMenu.current = false
        startRename(null)
      }}
    >
      <ContextMenuTrigger
        ref={ref}
        data-kettu-slot="tab"
        className={themed ? 'kp-stab-place' : 'kp-stab'}
        data-kind="terminal"
        data-selected={item.selected || undefined}
        data-control={item.control ?? undefined}
        data-dragging={isDragging || undefined}
        data-editing={editing || undefined}
        data-closable={!editing && !readOnly && !themed ? '' : undefined}
        data-has-dot={item.dot ? '' : undefined}
      >
        {themed ? (
          <ThemedControl
            of={themed}
            control={tab}
            holds
            roving
            data={{
              kind: 'terminal',
              name: item.name,
              selected: item.selected,
              preview: false,
              dim: false,
              dragging: isDragging,
              control: item.control ?? undefined,
              code: item.code === null ? undefined : String(item.code),
              failed: item.code !== null && item.code !== 0,
              tone: item.dot?.tone,
              mark: item.dot?.label,
              canClose: !readOnly && !editing,
              closeLabel,
            }}
            actions={{ close: readOnly ? null : onClose }}
            parts={{ icon: mark }}
          />
        ) : (
          tab
        )}
        {editing ? (
          <DockTabNameInput
            caretAt={caretAt}
            initial={item.name}
            label={t('terminal:tab.nameLabel')}
            onFinish={finishRename}
          />
        ) : !readOnly && !themed ? (
          <button
            type="button"
            aria-label={closeLabel}
            title={closeLabel}
            onClick={(event) => {
              event.stopPropagation()
              onClose()
            }}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.stopPropagation()
                onClose()
              }
            }}
            className="kp-stab__x"
          >
            <PaneIcon icon={Cancel01Icon} size={11} />
          </button>
        ) : null}
      </ContextMenuTrigger>
      <ContextMenuContent>
        {!readOnly && (
          <>
            <ContextMenuItem
              onClick={() => {
                renameAfterMenu.current = true
              }}
            >
              <PaneIcon icon={PencilEdit02Icon} size={16} />
              {t('terminal:tab.rename')}
            </ContextMenuItem>
            <ContextMenuItem
              onClick={() => {
                if (!split) onSelect()
                void toggleSplit(projectPath, panel)
              }}
            >
              <PaneIcon icon={Layout2ColumnIcon} size={16} />
              {split ? t('terminal:panel.unsplit') : t('terminal:panel.split')}
            </ContextMenuItem>
          </>
        )}
        {allowMoveToSide && (
          <ContextMenuItem onClick={() => moveTerminalPlacement('side', panel)}>
            <PaneIcon icon={LayoutRightIcon} size={16} />
            {t('terminal:panel.moveToSide')}
          </ContextMenuItem>
        )}
        {!readOnly && (
          <>
            <ContextMenuItem
              onClick={() =>
                emitAppEvent({
                  kind: 'mention-into-composer',
                  draft:
                    panelSession(panel) ??
                    newSessionDraftId({ projectPath: newSessionPanelPath(panel) }),
                  mention: surfaceMention('terminal', item.id),
                })
              }
            >
              <PaneIcon icon={MessageAdd01Icon} size={16} />
              {t('shell:surfaces.reference')}
            </ContextMenuItem>
            {item.shared && (
              <ContextMenuItem
                onClick={() => {
                  const sessionId = item.terminal.sessionId ?? panelSession(panel)
                  if (!sessionId) return
                  void host('terminals.revokeAccess', { sessionId, terminalId: item.id })
                }}
              >
                <PaneIcon icon={UnavailableIcon} size={16} />
                {t('shell:surfaces.stopSharing', { agent: item.agent })}
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
            <ContextMenuItem onClick={onClose}>
              <PaneIcon icon={Cancel01Icon} size={16} />
              {t('common:actions.close')}
            </ContextMenuItem>
            <ContextMenuItem disabled={!onCloseOthers} onClick={() => onCloseOthers?.()}>
              <PaneIcon icon={CancelCircleIcon} size={16} />
              {t('shell:surfaces.closeOthers')}
            </ContextMenuItem>
            <ContextMenuItem disabled={!onCloseRight} onClick={() => onCloseRight?.()}>
              <PaneIcon icon={ArrowRight01Icon} size={16} />
              {t('shell:surfaces.closeRight')}
            </ContextMenuItem>
            <ContextMenuItem onClick={onCloseAll}>
              <PaneIcon icon={CancelCircleIcon} size={16} />
              {t('terminal:tab.closeAll')}
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

function DockTabNameInput({
  caretAt,
  initial,
  label,
  onFinish,
}: {
  caretAt: CaretPoint | null
  initial: string
  label: string
  onFinish: (value: string | null, restoreFocus: boolean) => void
}) {
  const [openedWith] = useState(initial)
  const finished = useRef(false)
  const field = useRef<HTMLInputElement>(null)
  useRenameCaret(field, caretAt)
  const finish = (value: string | null, restoreFocus: boolean) => {
    if (finished.current) return
    finished.current = true
    const resolved = resolveInlineRenameValue({
      value,
      openedWith,
      current: initial,
      allowEmpty: true,
    })
    onFinish(resolved.commit ? resolved.value : null, restoreFocus)
  }
  return (
    <div className="kp-stab__rename">
      <input
        ref={field}
        autoFocus
        aria-label={label}
        defaultValue={openedWith}
        autoComplete="off"
        spellCheck={false}
        onBlur={(e) => finish(e.currentTarget.value, false)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter') {
            e.preventDefault()
            finish(e.currentTarget.value, true)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            finish(null, true)
          }
        }}
      />
    </div>
  )
}

function DockCountMenu({
  items,
  onSelect,
}: {
  items: TerminalTabItem[]
  onSelect: (item: TerminalTabItem) => void
}) {
  const { t } = useTranslation(['terminal', 'browser'])
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  aria-label={t('browser:tabs.all')}
                  className="kp-tool kp-tool--sm kp-tabcount app-region-no-drag"
                />
              }
            />
          }
        >
          <span>{items.length}</span>
          <PaneIcon icon={ArrowDown01Icon} size={12} />
        </TooltipTrigger>
        <TooltipContent>{t('browser:tabs.all')}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="kp-tablist">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('terminal:panel.tabs')}</DropdownMenuLabel>
          {items.map((item) => (
            <DropdownMenuItem key={item.id} onClick={() => onSelect(item)}>
              <span className="kp-tablist__mark">
                <PaneIcon icon={ComputerTerminal01Icon} size={14} />
              </span>
              <span className="kp-tablist__text">
                <span className="kp-tablist__name">{item.name}</span>
              </span>
              {item.selected && (
                <PaneIcon icon={Tick02Icon} size={14} className="kp-tablist__check" />
              )}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function EndBottomTerminal({
  container,
  closing,
  onCancel,
  onConfirm,
}: {
  container: RefObject<HTMLElement | null>
  closing: TerminalTabItem | null
  onCancel: () => void
  onConfirm: () => void
}) {
  const { t } = useTranslation(['terminal', 'common'])
  return (
    <AlertDialog open={!!closing} onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogPrimitive.Portal container={container}>
        <AlertDialogPrimitive.Backdrop className="kp-confirm app-region-no-drag" />
        <AlertDialogPrimitive.Popup className="kp-confirm__card" data-overlay-layer="">
          <AlertDialogPrimitive.Title>{t('closeDialog.title')}</AlertDialogPrimitive.Title>
          <AlertDialogPrimitive.Description>
            <Trans
              t={t}
              i18nKey="closeDialog.body"
              components={{
                title: <span className="kp-mono text-primary">{closing?.terminal.title}</span>,
              }}
            />
          </AlertDialogPrimitive.Description>
          <span className="kp-confirm__acts">
            <AlertDialogPrimitive.Close className="kp-btn">
              {t('common:actions.cancel')}
            </AlertDialogPrimitive.Close>
            <button type="button" className="kp-btn kp-btn--danger" onClick={onConfirm}>
              {t('closeDialog.confirm')}
            </button>
          </span>
        </AlertDialogPrimitive.Popup>
      </AlertDialogPrimitive.Portal>
    </AlertDialog>
  )
}
