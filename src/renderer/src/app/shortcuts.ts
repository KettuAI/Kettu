import { useEffect } from 'react'
import { stepZoom, type ZoomStep } from '@shared/settings'
import { recordAction } from '@renderer/lib/action-log'
import { errorMessage } from '@renderer/lib/host'
import { isMac, isMod, platform } from '@renderer/lib/platform'
import { useProjectsStore } from '@renderer/stores/projects'
import { awayHosts, sidebarHosts } from '@renderer/stores/hosts'
import { useSessionsStore, visibleOrder } from '@renderer/stores/sessions'
import { toggleSideChatFocus } from '@renderer/stores/side-chat'
import { useThreadsStore } from '@renderer/stores/threads'
import { useTasksStore } from '@renderer/stores/tasks'
import { useSettingsStore } from '@renderer/stores/settings'
import { resolveSwarmCoordinatorSessionId } from '@renderer/features/swarm/swarm-model'
import {
  focusPaneAt,
  openSession,
  openSettings,
  openTask,
  panelOf,
  sessionsShown,
  shownPanel,
  taskPanel,
  toggleSearch,
  toggleShortcuts,
  toggleSidebar,
  toggleSidePane,
  toggleTerminal,
  useViewStore,
} from '@renderer/stores/view'
import { focusedPane, paneOrder } from '@renderer/features/split/layout'
import { newSession, newSessionNoProject, openProjectDialog } from './actions'
import { toggleAlwaysOnTop } from './always-on-top'
import { closeCurrent } from './close'
import { emitAppEvent } from './events'
import { back, forward, historyKey, toggleHistory } from './history'
import { usedPane } from './used-pane'

/**
 * Whether the page handles Mod+O, Mod+N, Mod+Shift+N, Mod+, and Mod+B, and the whole history's
 * key: the desktop app's menu has them on macOS, and a browser has no such menu.
 */
export function pageHandlesMenuKeys(platform: string, client: 'desktop' | 'web'): boolean {
  return client === 'web' || platform !== 'darwin'
}

/** Whether the page zooms on Mod and +, - or 0: not under macOS's menu, nor in a browser's zoom. */
export function pageHandlesZoomKeys(platform: string, client: 'desktop' | 'web'): boolean {
  return client === 'desktop' && platform !== 'darwin'
}

/** 渲染进程是否接管窗口置顶快捷键（仅 Windows/Linux 桌面端；macOS 由原生窗口菜单接管，Web 端无此能力）。 */
export function pageHandlesAlwaysOnTopKey(platform: string, client: 'desktop' | 'web'): boolean {
  return client === 'desktop' && platform !== 'darwin'
}

/** 判断按键事件是否为窗口置顶切换快捷键（需已满足 Mod 且未按 Alt）。 */
export function isAlwaysOnTopKey(event: Pick<KeyboardEvent, 'key' | 'code' | 'shiftKey'>): boolean {
  return event.shiftKey && (event.code === 'KeyP' || event.key.toLowerCase() === 'p')
}

/** Whether a key event is the new-session-without-project shortcut (Mod already checked, no Alt). */
export function isNewSessionNoProjectKey(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'shiftKey'>,
): boolean {
  return event.shiftKey && (event.code === 'KeyN' || event.key.toLowerCase() === 'n')
}

/**
 * App-wide shortcuts. On macOS, Cmd+O, Cmd+N, Cmd+Shift+N, Cmd+, Cmd+B and Cmd+Y are menu
 * accelerators that arrive as app commands, and the zoom keys are menu items, so they are not
 * handled here; a browser has no menu, so the web client handles the menu shortcuts and leaves zoom
 * to the browser. Cmd+[ and Cmd+] are menu items too, but the page takes them first, and the menu
 * gets them only when the page leaves them, as under a dialog or menu. While a terminal has focus
 * on Windows and Linux, only the terminal, zoom and Shift-qualified app shortcuts reach the app,
 * since Ctrl+B, Ctrl+H, Ctrl+L and Ctrl+N mean something to the shell.
 */
export function useKeyboardShortcuts(): void {
  useEffect(() => {
    const client = window.kettu.client
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.isComposing) {
        // The input method has had the key by now, so preventing it leaves the composition be.
        if (keepHistoryKey(event, platform)) event.preventDefault()
        return
      }
      const view = useViewStore.getState()
      const terminalHost = closestElement(document.activeElement, '[data-terminal]')
      const inTerminal = terminalHost !== null

      if (event.ctrlKey && !event.metaKey && !event.altKey && event.code === 'Backquote') {
        // A session's More menu opens its own session's terminal on this key.
        if (document.querySelector(MENU_OPENS_TERMINAL)) return
        event.preventDefault()
        // When focus is inside a side panel (including a retained split panel), toggle that
        // panel's terminal; otherwise toggle the focused split pane's own terminal.
        const sidePanelKey =
          closestElement(document.activeElement, '[data-side-panel]')?.getAttribute(
            'data-side-panel',
          ) || null
        const panel = sessionsShown(view.main)
          ? (sidePanelKey ??
            panelOf(
              focusedPane(view.layout).view,
              view.projectPath,
              useProjectsStore.getState().projects,
            ))
          : view.main.kind === 'bot'
            ? shownPanel(view)
            : null
        if (!panel || view.settings.open) return
        if (event.shiftKey) emitAppEvent({ kind: 'new-terminal', panel })
        else toggleTerminal(panel)
        return
      }

      const step = historyStep(event, platform)
      if (step) {
        if (popupOpen()) return
        return run(event, step === 'back' ? back : forward)
      }

      const inBrowser =
        closestMatch(event.target, '[data-browser-panel]') ||
        closestMatch(document.activeElement, '[data-browser-panel]')
      if (
        isDevToolsShortcut(event, platform) &&
        !inTerminal &&
        !view.settings.open &&
        !layerOpen() &&
        (inBrowser || usedPane()?.kind === 'browser')
      ) {
        return run(event, () => emitAppEvent({ kind: 'toggle-browser-devtools' }))
      }

      // Alt+S：在存在 Swarm 的会话（含其 Worker 子会话）中快速开关右侧 Swarm 面板。
      if (
        event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        event.code === 'KeyS' &&
        !inTerminal &&
        !view.settings.open &&
        !layerOpen() &&
        sessionsShown(view.main)
      ) {
        const focused = focusedPane(view.layout).view
        const currentSessionId = focused.kind === 'session' ? focused.sessionId : null
        if (currentSessionId) {
          const coordinatorId = resolveSwarmCoordinatorSessionId(
            currentSessionId,
            useSessionsStore.getState().byId,
            useThreadsStore.getState().replicas,
          )
          if (coordinatorId) {
            return run(event, () => toggleSidePane(currentSessionId, 'swarm'))
          }
        }
      }

      if (!isMod(event) || event.altKey) return
      const zoom = pageHandlesZoomKeys(platform, client) ? zoomStep(event.key) : null
      if (zoom !== null) return run(event, () => zoomBy(zoom))
      if (pageHandlesAlwaysOnTopKey(platform, client) && isAlwaysOnTopKey(event)) {
        if (event.repeat) {
          event.preventDefault()
          return
        }
        return run(event, toggleAlwaysOnTop)
      }
      if (pageHandlesMenuKeys(platform, client) && isNewSessionNoProjectKey(event)) {
        if (event.repeat) {
          event.preventDefault()
          return
        }
        return run(event, newSessionNoProject)
      }
      if (inTerminal && !isMac) {
        const lower = event.key.toLowerCase()
        const selection = window.getSelection()?.toString() ?? ''
        const allowed =
          (lower === 'l' && !event.shiftKey && Boolean(selection)) ||
          (lower === 'f' && event.shiftKey)
        if (!allowed) return
      }

      // The Files pane's editor keeps this key, which comments the selected lines there.
      if (event.key === '/' && !inCodeEditor(event.target)) {
        return run(event, () => toggleShortcuts(popupOpen()))
      }

      // Mod+1 to Mod+9 focus a pane of the split, unless Settings covers it, no pane is there, or a
      // menu is open, such as the account menu, where they pick a host.
      const digit = /^[1-9]$/.test(event.key) ? Number(event.key) - 1 : null
      if (digit !== null && !view.settings.open && !event.shiftKey) {
        if (!paneAt(digit) || layerOpen()) return
        return run(event, () => {
          focusPaneAt(digit)
          focusComposerOfPane()
        })
      }

      const key = event.key.toLowerCase()
      // A new tab in the browser the user used last; elsewhere the key is left alone.
      if (key === 't' && !event.shiftKey && usedPane()?.kind === 'browser' && !layerOpen()) {
        return run(event, () => emitAppEvent({ kind: 'new-browser-tab' }))
      }
      // Find a file in the active Files workspace, even when focus is outside the pane or on a
      // non-editable preview (empty state, rendered Markdown, images, etc.).
      if (
        key === 'p' &&
        !event.shiftKey &&
        !inTerminal &&
        !closestMatch(document.activeElement, '[data-bottom-terminal]') &&
        !closestMatch(event.target, '[data-terminal], [data-bottom-terminal]') &&
        !view.settings.open &&
        !view.searchOpen &&
        !view.shortcutsOpen &&
        !layerOpen()
      ) {
        const panel = activeFilesPanel(
          view,
          useProjectsStore.getState().projects,
          useTasksStore.getState().summaries,
        )
        if (panel) {
          return run(event, () => emitAppEvent({ kind: 'focus-files-search', panel }))
        }
      }
      // A terminal on Windows and Linux never reaches here: Ctrl+K deletes to the end of the line.
      if (key === 'k' && !event.shiftKey && !event.repeat) {
        return run(event, () => toggleSearch(layerOpen()))
      }
      if (pageHandlesMenuKeys(platform, client) && !event.shiftKey) {
        if (key === 'o') return run(event, () => void openProjectDialog())
        if (key === 'n') return run(event, newSession)
        if (key === ',') return run(event, () => openSettings())
        if (key === 'b') return run(event, toggleSidebar)
        if (key === historyKey(platform)) return run(event, () => toggleHistory(layerOpen()))
        // A tab or the session; with none to close the key is the window's, or the browser's.
        if (key === 'w') {
          if (closeCurrent()) event.preventDefault()
          return
        }
      }
      // The Files pane's editor keeps Mod+U and Mod+Shift+[ and ], as it does Mod+/ above.
      const editing = inCodeEditor(event.target)
      if (
        key === 'u' &&
        !event.shiftKey &&
        !editing &&
        sessionsShown(view.main) &&
        !view.settings.open
      ) {
        return run(event, () => emitAppEvent({ kind: 'add-attachments' }))
      }
      // Finding in the focused terminal (Cmd+F on macOS, Ctrl+Shift+F on Windows/Linux).
      if (
        key === 'f' &&
        inTerminal &&
        (isMac ? !event.shiftKey : event.shiftKey) &&
        !view.settings.open &&
        !layerOpen()
      ) {
        const terminalId = terminalHost.getAttribute('data-terminal') || undefined
        return run(event, () => emitAppEvent({ kind: 'find-in-terminal', terminalId }))
      }
      // Finding in the built-in browser when the browser panel was used last or holds focus.
      if (
        key === 'f' &&
        !event.shiftKey &&
        !editing &&
        !inTerminal &&
        !view.settings.open &&
        !layerOpen() &&
        (inBrowser || usedPane()?.kind === 'browser')
      ) {
        return run(event, () => emitAppEvent({ kind: 'find-in-browser' }))
      }
      // Finding in the session on screen; the Files pane's editor, a terminal and the browser keep
      // the key when they were used last, and Settings has its own search.
      if (
        key === 'f' &&
        !event.shiftKey &&
        !editing &&
        !inTerminal &&
        view.main.kind === 'session' &&
        !view.settings.open &&
        !usedPane() &&
        !layerOpen()
      ) {
        return run(event, () => emitAppEvent({ kind: 'find-in-session' }))
      }
      if (
        key === 'a' &&
        event.shiftKey &&
        !editing &&
        sessionsShown(view.main) &&
        !view.settings.open
      ) {
        return run(event, () => emitAppEvent({ kind: 'open-add-menu' }))
      }
      if (key === 'l' && !event.shiftKey) {
        return run(event, () =>
          emitAppEvent({ kind: inTerminal ? 'ask-selection' : 'focus-composer' }),
        )
      }
      // The side chat of the session in focus; a sub-agent's page has none.
      if (key === 'j' && !event.shiftKey && view.main.kind === 'session' && !view.settings.open) {
        const { sessionId } = view.main
        const origin = useSessionsStore.getState().byId[sessionId]?.origin
        if (origin !== undefined && origin !== 'subagent') {
          const inside = !!(document.activeElement as HTMLElement | null)?.closest('.kc-rail')
          return run(event, () => toggleSideChatFocus(sessionId, inside))
        }
      }
      // The message outline's list with its filter, for the session in focus.
      if (
        key === 'j' &&
        event.shiftKey &&
        !editing &&
        !inTerminal &&
        view.main.kind === 'session' &&
        !view.settings.open &&
        !usedPane() &&
        (!layerOpen() || shown('[data-outline-card]'))
      ) {
        return run(event, () => emitAppEvent({ kind: 'toggle-outline' }))
      }
      if (
        event.shiftKey &&
        !editing &&
        (event.code === 'BracketLeft' || event.code === 'BracketRight')
      ) {
        return run(event, () => stepSession(event.code === 'BracketLeft' ? -1 : 1))
      }
    }
    // In the bubble phase, once the Files pane's editor has used the key or left it.
    const onHistoryKey = (event: KeyboardEvent) => {
      if (keepHistoryKey(event, platform)) event.preventDefault()
    }
    // The mouse's back and forward buttons.
    const onMouseUp = (event: MouseEvent) => {
      if ((event.button !== 3 && event.button !== 4) || popupOpen()) return
      event.preventDefault()
      if (event.button === 3) back()
      else forward()
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keydown', onHistoryKey)
    window.addEventListener('mouseup', onMouseUp)
    // An artifact's page keeps the keys typed in it; main passes on the app's own shortcuts.
    const offForwarded = window.kettu.app.onShortcut((key) => {
      const event = new KeyboardEvent('keydown', { ...key, cancelable: true })
      // Mod+L in a browser page goes to that page's address, as in a browser.
      const address = key.key.toLowerCase() === 'l' && isMod(event) && !key.shiftKey
      if (key.browserSession && address && !key.altKey) {
        emitAppEvent({ kind: 'focus-browser-address', sessionId: key.browserSession })
        return
      }
      // Mod+F in a browser page opens that browser pane's in-page find bar.
      const findInBrowser =
        key.key.toLowerCase() === 'f' && isMod(event) && !key.shiftKey && !key.altKey
      if (key.browserSession && findInBrowser) {
        emitAppEvent({ kind: 'find-in-browser', sessionId: key.browserSession })
        return
      }
      onKeyDown(event)
    })
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keydown', onHistoryKey)
      window.removeEventListener('mouseup', onMouseUp)
      offForwarded()
    }
  }, [])
}

/** Whether a keyboard event is the platform's browser DevTools shortcut (Alt+Cmd+I / Ctrl+Shift+I). */
export function isDevToolsShortcut(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  platformName: string,
): boolean {
  const isKeyI = event.code === 'KeyI' || event.key.toLowerCase() === 'i'
  if (!isKeyI) return false
  if (platformName === 'darwin') {
    return event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey
  }
  return event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey
}

const BRACKETS: Record<string, 'back' | 'forward'> = {
  BracketLeft: 'back',
  BracketRight: 'forward',
}
const ARROWS: Record<string, 'back' | 'forward'> = { ArrowLeft: 'back', ArrowRight: 'forward' }

/**
 * Back or forward from a key: Cmd+[ and Cmd+] on macOS, Alt+Left and Alt+Right elsewhere. The
 * Files pane's editor keeps them, where they indent or move by syntax, and outside macOS so does
 * a terminal, where they move by a word.
 */
export function historyStep(event: HistoryKeyEvent, platform: string): 'back' | 'forward' | null {
  const step = historyKeys(event, platform)
  if (!step || inCodeEditor(event.target)) return null
  if (platform !== 'darwin' && (event.target as HTMLElement | null)?.closest('[data-terminal]')) {
    return null
  }
  return step
}

/**
 * Whether a history key the page does not step on is still prevented, since macOS's History menu
 * and a browser's Back have the same keys and take any the page leaves: one the Files pane's
 * editor did not use, as in a read-only file, or one typed while an input method composes.
 */
export function keepHistoryKey(
  event: HistoryKeyEvent & Pick<KeyboardEvent, 'isComposing' | 'defaultPrevented'>,
  platform: string,
): boolean {
  if (event.defaultPrevented || !historyKeys(event, platform)) return false
  return event.isComposing || inCodeEditor(event.target)
}

type HistoryKeyEvent = Pick<
  KeyboardEvent,
  'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'target'
>

/** Back or forward by the keys alone, wherever the focus is. */
function historyKeys(event: HistoryKeyEvent, platform: string): 'back' | 'forward' | null {
  const mac = platform === 'darwin'
  const held = mac ? event.metaKey && !event.altKey : event.altKey && !event.metaKey
  if (!held || event.ctrlKey || event.shiftKey) return null
  return (mac ? BRACKETS : ARROWS)[event.code] ?? null
}

function run(event: KeyboardEvent, action: () => void): void {
  event.preventDefault()
  event.stopPropagation()
  // Only keys held with a modifier or the history's, so never typed text.
  recordAction('shortcut', {
    key: event.key.length === 1 ? event.key.toLowerCase() : event.key,
    mod: isMod(event),
    shift: event.shiftKey,
    alt: event.altKey,
  })
  action()
}

/** Whether the split has a pane at that place; a key for one past it is left to the app. */
function paneAt(index: number): boolean {
  return !!paneOrder(useViewStore.getState().layout)[index]
}

/** Puts the keyboard focus in the focused pane's composer, or in the pane itself for a subagent. */
function focusComposerOfPane(): void {
  const { layout } = useViewStore.getState()
  requestAnimationFrame(() => {
    const pane = document.querySelector<HTMLElement>(
      `[data-split-pane="${CSS.escape(layout.focus)}"]`,
    )
    const composer = pane?.querySelector<HTMLElement>('.cm-content, [contenteditable=true]')
    ;(composer ?? pane)?.focus()
  })
}

/** = or + zooms in, - or _ out and 0 resets, with Shift or without, as in Chrome. */
function zoomStep(key: string): ZoomStep | null {
  if (key === '=' || key === '+') return 1
  if (key === '-' || key === '_') return -1
  return key === '0' ? 0 : null
}

function zoomBy(step: ZoomStep): void {
  const { settings, update } = useSettingsStore.getState()
  update({ appearance: { zoom: stepZoom(settings.appearance.zoom, step) } }).catch(
    (error: unknown) => console.warn(`Could not change the zoom: ${errorMessage(error)}`),
  )
}

function closestElement(target: EventTarget | null, selector: string): Element | null {
  const el = target as { closest?: (s: string) => Element | null } | null
  return typeof el?.closest === 'function' ? el.closest(selector) : null
}

function closestMatch(target: EventTarget | null, selector: string): boolean {
  return closestElement(target, selector) !== null
}

function inCodeEditor(target: EventTarget | null): boolean {
  return closestMatch(target, '[data-code-editor]')
}

/**
 * The panel key of the Files workspace currently shown in the active side panel, or null when
 * another page or side pane is shown.
 */
export function activeFilesPanel(
  view: Pick<
    ReturnType<typeof useViewStore.getState>,
    'main' | 'layout' | 'projectPath' | 'sidePane'
  > &
    Partial<
      Pick<
        ReturnType<typeof useViewStore.getState>,
        'terminalPlacement' | 'boardPlacement' | 'retainedSidePanel'
      >
    >,
  projects: ReturnType<typeof useProjectsStore.getState>['projects'],
  tasks: ReturnType<typeof useTasksStore.getState>['summaries'],
): string | null {
  let panel: string | null = null
  if (view.main.kind === 'task') {
    const task = tasks[view.main.taskId]
    if (task && (task.worktreePath ?? task.projectPath)) {
      panel = taskPanel(view.main.taskId)
    }
  } else if (sessionsShown(view.main)) {
    panel = shownPanel(view, projects)
  }
  if (!panel) return null
  const pane = view.sidePane[panel]
  return pane === 'files' || pane === 'file' ? panel : null
}

const MENU_OPENS_TERMINAL = '[role=menu] [data-accelerator="Ctrl+`"]:not([data-disabled])'

/**
 * Whether a dialog or menu is open, closing included: Esc is its own, and Base UI leaves the event
 * unprevented. Focus can be on the body by then, after the button it went back to was disabled.
 */
export function layerOpen(): boolean {
  return shown('[role=dialog], [role=alertdialog], [role=menu]')
}

/** A dialog other than the Settings modal, which keeps Back, Close and the shortcuts list. */
export function dialogOpen(): boolean {
  return shown('[role=dialog]:not([data-settings-dialog]), [role=alertdialog]')
}

/** A dialog or menu other than the Settings modal. */
export function popupOpen(): boolean {
  return dialogOpen() || shown('[role=menu]')
}

/**
 * Whether one of these shows over the window. The composer keeps its menus and model picker
 * mounted while closed, inert and hidden, and a permission card is a dialog of the thread's own.
 */
function shown(selector: string): boolean {
  return [...document.querySelectorAll<HTMLElement>(selector)].some(
    (el) =>
      !el.matches('.ui-prc__card') &&
      !el.closest('[inert]') &&
      el.checkVisibility({ visibilityProperty: true }),
  )
}

/**
 * Previous or next row in sidebar order, across Pinned, No project and the projects: a session, a
 * task's page or one of its steps.
 */
function stepSession(delta: -1 | 1): void {
  const view = useViewStore.getState()
  const { byId } = useSessionsStore.getState()
  const tasks = useTasksStore.getState().summaries
  const order = visibleOrder(
    { ...view, hosts: sidebarHosts(), away: awayHosts() },
    byId,
    useProjectsStore.getState().projects,
    tasks,
    useProjectsStore.getState().noProjects,
  )
  if (!order.length) return
  const currentId =
    view.main.kind === 'session'
      ? view.main.sessionId
      : view.main.kind === 'task'
        ? view.main.taskId
        : null
  const at = currentId ? order.indexOf(currentId) : -1
  const next = order[(at + delta + order.length) % order.length]!
  const summary = byId[next]
  if (summary) openSession(next, summary.projectPath)
  // A task's row, or a person's step, which has no session and opens its task.
  else openTask(tasks[next] ? next : next.slice(0, next.indexOf('/')))
}
