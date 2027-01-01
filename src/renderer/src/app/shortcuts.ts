import { useEffect } from 'react'
import { canTriggerMarkdownPreviewFind } from '@shared/markdown-find'
import { canTriggerPromptStashShortcut, isPromptStashShortcutEvent } from '@shared/prompt-stash'
import { stepZoom, type ZoomStep } from '@shared/settings'
import {
  CUSTOMIZABLE_SHORTCUT_IDS,
  canTriggerFindInSession,
  isCustomizedShortcut,
  isTerminalControlKey,
  matchesShortcutEvent,
  pageHandlesCustomizableShortcut,
  parseShortcut,
  resolveShortcut,
  shouldAllowShortcutInFocus,
  type CustomizableShortcutId,
  type CustomShortcutOverrides,
  type ParsedShortcut,
  type ShortcutFocusContext,
  type ShortcutKeyEventLike,
} from '@shared/shortcuts'
import { recordAction } from '@renderer/lib/action-log'
import { deepActiveElement, eventOriginTarget } from '@renderer/lib/affect-popover'
import { isOutOfReach, queryShown } from '@renderer/lib/covered'
import { errorMessage } from '@renderer/lib/host'
import { isMac, isMod, platform } from '@renderer/lib/platform'
import { dialogOpen, hasVisibleOverlay, layerOpen, popupOpen } from '@renderer/lib/overlay-layers'
import { isShortcutRecordingActive } from '@renderer/lib/shortcuts'
import { ownTab } from '@renderer/lib/window-role'
import { closeBotSwarm, openBotSwarm, useBotPanelStore } from '@renderer/stores/bot-panel'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  parseShownProjectBotIds,
  resolveShownBotChatSession,
  shownProjectBotIdsKey,
  useBotsStore,
} from '@renderer/stores/bots'
import { awayHosts, sidebarHosts } from '@renderer/stores/hosts'
import { useSessionsStore, visibleOrder } from '@renderer/stores/sessions'
import { openNewSide, toggleAllFloats } from '@renderer/features/side-window/side-actions'
import { hasSideChats, useSidesStore } from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'
import { useTasksStore } from '@renderer/stores/tasks'
import { useSettingsStore } from '@renderer/stores/settings'
import { triggerWebLock, useWebLockStore } from '@renderer/stores/web-lock'
import { resolveSwarmCoordinatorSessionId } from '@renderer/features/swarm/swarm-model'
import { markSwarmAutoOpenDismissed } from '@renderer/features/swarm/swarm-store'
import { toggleActiveSidePanel } from '@renderer/features/shell/open-surfaces'
import {
  focusPaneAt,
  openSession,
  openSettings,
  openTask,
  hasPanelProject,
  panelOf,
  panelSession,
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
import { showZoomHint } from '@renderer/stores/zoom-hint'
import { focusedPane, paneOrder } from '@renderer/features/split/layout'
import { newSession, newSessionNoProject, openProjectDialog } from './actions'
import { toggleAlwaysOnTop } from './always-on-top'
import { closeCurrent } from './close'
import { emitAppEvent } from './events'
import { back, forward, historyKey, navigateHistory, toggleHistory } from './history'
import { sidePanelUsed, usedPane } from './used-pane'
import { attachWheelZoom } from './wheel-zoom'
import { isStatusGrouping } from '@renderer/features/sidebar/status/status-prefs'
import { statusVisibleOrder } from '@renderer/features/sidebar/status/use-status-model'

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

/** 渲染进程是否接管退出快捷键（仅 Windows/Linux 桌面端按 Ctrl+Q；macOS 由原生菜单 Cmd+Q 接管，Web 端无退出能力）。 */
export function pageHandlesQuitKey(platform: string, client: 'desktop' | 'web'): boolean {
  return client === 'desktop' && platform !== 'darwin'
}

/** 判断键盘事件是否为当前平台的退出快捷键（macOS 为 Cmd+Q，Windows/Linux 为 Ctrl+Q）。 */
export function isQuitKey(event: ShortcutKeyEventLike, platformName: string): boolean {
  return matchesShortcutEvent(event, 'Mod+Q', platformName)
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

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'file',
  'image',
  'range',
  'color',
  'hidden',
])

/** 判断节点是否属于表单文本输入控件（input/textarea/select/contenteditable）。 */
function isTextFormControl(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as Partial<HTMLElement>
  const tag = el.tagName?.toUpperCase()
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (tag === 'INPUT') {
    const input = target as HTMLInputElement
    if (input.disabled || input.readOnly) return false
    return !NON_TEXT_INPUT_TYPES.has((input.type || 'text').toLowerCase())
  }
  return Boolean(el.isContentEditable)
}

/** 采集当前按键发生时的焦点区域上下文，供共享焦点隔离策略判定。 */
function collectFocusContext(
  target: EventTarget | null,
  activeElement: Element | null,
): { focus: ShortcutFocusContext; terminalHost: Element | null } {
  const terminalHost =
    closestElement(activeElement, '[data-terminal]') ?? closestElement(target, '[data-terminal]')
  const inTerminal =
    terminalHost !== null ||
    closestMatch(activeElement, '[data-bottom-terminal]') ||
    closestMatch(target, '[data-bottom-terminal]')
  const inCodeEditor =
    closestMatch(target, '[data-code-editor]') || closestMatch(activeElement, '[data-code-editor]')
  const inComposer =
    !inCodeEditor &&
    (closestMatch(target, '.cm-content, .cm-editor') ||
      closestMatch(activeElement, '.cm-content, .cm-editor'))
  const inTextInput =
    !inCodeEditor && !inComposer && (isTextFormControl(target) || isTextFormControl(activeElement))

  return {
    terminalHost,
    focus: {
      recording: isShortcutRecordingActive(),
      inTerminal,
      inCodeEditor,
      inTextInput,
      inComposer,
    },
  }
}

/** 判断按键事件是否为提示词暂存快捷键（Alt+Shift+S），避开 Swarm 的 Alt+S 与保存键 Mod+S。 */
export function isPromptStashKey(
  event: Pick<
    KeyboardEvent,
    'key' | 'code' | 'altKey' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'isComposing' | 'repeat'
  > & { keyCode?: number },
): boolean {
  return isPromptStashShortcutEvent(event, platform)
}

export { canTriggerPromptStashShortcut }

interface CompiledShortcut {
  binding: string
  parsed: ParsedShortcut
  wantMeta: boolean
  wantCtrl: boolean
  pageHandles: boolean
  customized: boolean
}

type CompiledShortcutTable = Record<CustomizableShortcutId, CompiledShortcut | null>

const compiledByClient = new Map<
  string,
  {
    defaults: CompiledShortcutTable | null
    overrides: WeakMap<CustomShortcutOverrides, CompiledShortcutTable>
  }
>()

function buildCompiledShortcuts(
  overrides: CustomShortcutOverrides | null | undefined,
  client: 'desktop' | 'web',
): CompiledShortcutTable {
  const mac = platform === 'darwin'
  const table = {} as CompiledShortcutTable
  for (const id of CUSTOMIZABLE_SHORTCUT_IDS) {
    const binding = resolveShortcut(id, overrides)
    const parsed = parseShortcut(binding)
    table[id] = parsed
      ? {
          binding,
          parsed,
          wantMeta: mac ? parsed.mod : false,
          wantCtrl: mac ? parsed.ctrl : parsed.mod || parsed.ctrl,
          pageHandles: pageHandlesCustomizableShortcut(id, overrides, platform, client),
          customized: isCustomizedShortcut(id, overrides, platform),
        }
      : null
  }
  return table
}

function compiledShortcutsFor(
  overrides: CustomShortcutOverrides | null | undefined,
  client: 'desktop' | 'web',
): CompiledShortcutTable {
  let bucket = compiledByClient.get(client)
  if (!bucket) {
    bucket = { defaults: null, overrides: new WeakMap() }
    compiledByClient.set(client, bucket)
  }
  if (!overrides) {
    if (!bucket.defaults) bucket.defaults = buildCompiledShortcuts(undefined, client)
    return bucket.defaults
  }
  let cached = bucket.overrides.get(overrides)
  if (!cached) {
    cached = buildCompiledShortcuts(overrides, client)
    bucket.overrides.set(overrides, cached)
  }
  return cached
}

/**
 * 全局应用快捷键分发器：
 * - 核心 16 项操作基于 `@shared/shortcuts` 可覆写注册表动态解析并执行严格焦点隔离；
 * - 录制态、IME 输入法组合态、内置终端、代码编辑器及表单输入框按焦点上下文隔离，避免劫持输入或终端控制键；
 * - 未自定义的 macOS 原生菜单快捷键保持由系统菜单处理，自定义或非 Mod 键由页面统一接管。
 */
export function useKeyboardShortcuts(): void {
  useEffect(() => {
    const client = window.kettu.client
    const onKeyDown = (event: KeyboardEvent, fromBrowserPage = false) => {
      if (event.defaultPrevented) return
      // Another computer's screen takes every key while it captures them, the app's shortcuts too.
      if (closestMatch(event.target, '[data-captures-keys]')) return
      if (event.isComposing || event.keyCode === 229) {
        // The input method has had the key by now, so preventing it leaves the composition be.
        if (keepHistoryKey(event, platform)) event.preventDefault()
        return
      }
      const { focus, terminalHost } = collectFocusContext(
        eventOriginTarget(event),
        // While a browser page has the keyboard, the window's active element is only where the
        // focus was before, such as a terminal. macOS lets the menu's keys through a terminal.
        fromBrowserPage && !isMac ? null : deepActiveElement(),
      )
      // 快捷键录制态期间绝不触发任何应用快捷键。
      if (focus.recording) return

      // Emergency safe-mode theme shortcut: Mod+Alt+Shift+T switches to the built-in theme.
      if (
        !event.repeat &&
        isMod(event) &&
        event.altKey &&
        event.shiftKey &&
        (event.code === 'KeyT' || event.key.toLowerCase() === 't')
      ) {
        event.preventDefault()
        void window.kettu?.themes?.enterSafeMode?.()
        return
      }

      // Quick browser lock shortcut on web client: Mod+Shift+L locks immediately when enabled.
      if (
        client === 'web' &&
        !event.repeat &&
        useWebLockStore.getState().enabled &&
        matchesShortcutEvent(event, 'Mod+Shift+L', platform)
      ) {
        event.preventDefault()
        triggerWebLock()
        return
      }

      // The folder dialog is over everything else Mod+L goes to, and has a path to type into.
      if (isFolderPathKey(event)) {
        return run(event, () => emitAppEvent({ kind: 'edit-folder-path' }))
      }

      const view = useViewStore.getState()
      const overrides = useSettingsStore.getState().settings.shortcuts?.overrides
      const compiled = compiledShortcutsFor(overrides, client)
      const inTerminal = focus.inTerminal

      const matchCustom = (id: CustomizableShortcutId): boolean => {
        const entry = compiled[id]
        if (!entry || !entry.pageHandles) return false
        if (
          event.metaKey !== entry.wantMeta ||
          event.ctrlKey !== entry.wantCtrl ||
          event.altKey !== entry.parsed.alt ||
          event.shiftKey !== entry.parsed.shift
        ) {
          return false
        }
        if (!matchesShortcutEvent(event, entry.binding, platform)) return false
        return shouldAllowShortcutInFocus(id, entry.binding, focus, platform, entry.customized)
      }

      const resolveTerminalPanel = (): string | null => {
        // When focus is inside a side panel (including a retained split panel), toggle that
        // panel's terminal; otherwise toggle the focused split pane's own terminal.
        const sidePanelKey =
          closestElement(document.activeElement, '[data-side-panel]')?.getAttribute(
            'data-side-panel',
          ) || null
        if (sessionsShown(view.main)) {
          const panel =
            sidePanelKey ??
            panelOf(
              focusedPane(view.layout).view,
              view.projectPath,
              useProjectsStore.getState().projects,
            )
          return hasPanelProject(panel) ? panel : null
        }
        return view.main.kind === 'bot' ? shownPanel(view) : null
      }

      // The user chose this key for the desktop as a whole, so it works in any field; only a
      // terminal keeps its control keys. With the background switch on, the system takes it first.
      const captureArea = useSettingsStore.getState().settings.shortcuts?.captureArea
      if (
        client === 'desktop' &&
        isMac &&
        captureArea &&
        matchesShortcutEvent(event, captureArea, platform) &&
        !(inTerminal && isTerminalControlKey(captureArea, platform))
      ) {
        return run(event, () => {
          if (!event.repeat) void window.kettu.areaCapture.start()
        })
      }

      // 1. 切换终端（可自定义，默认 Ctrl+`）。
      if (matchCustom('toggleTerminal')) {
        // A session's More menu opens its own session's terminal on Ctrl+`.
        if (
          event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          !event.shiftKey &&
          event.code === 'Backquote' &&
          document.querySelector(MENU_OPENS_TERMINAL)
        ) {
          return
        }
        event.preventDefault()
        const panel = resolveTerminalPanel()
        if (!panel || view.settings.open) return
        toggleTerminal(panel)
        return
      }

      // 固定内置：新建终端（Ctrl+Shift+`）。
      if (
        event.ctrlKey &&
        event.shiftKey &&
        !event.metaKey &&
        !event.altKey &&
        event.code === 'Backquote'
      ) {
        event.preventDefault()
        const panel = resolveTerminalPanel()
        if (!panel || view.settings.open) return
        emitAppEvent({ kind: 'new-terminal', panel })
        return
      }

      // 2. 固定内置：历史后退 / 前进。
      const step = historyStep(event, platform)
      if (step) {
        if (popupOpen()) return
        return run(event, step === 'back' ? back : forward)
      }

      // 3. Built-in browser DevTools and new browser tab (scoped to the active browser pane so Mod+T stays free for main-session shortcuts).
      const inBrowser =
        closestMatch(event.target, '[data-browser-panel]') ||
        closestMatch(document.activeElement, '[data-browser-panel]')
      const browserPaneActive = inBrowser || usedPane(fromBrowserPage)?.kind === 'browser'
      if (
        isDevToolsShortcut(event, platform) &&
        !inTerminal &&
        !view.settings.open &&
        !layerOpen() &&
        browserPaneActive
      ) {
        return run(event, () => emitAppEvent({ kind: 'toggle-browser-devtools' }))
      }
      if (
        matchesShortcutEvent(event, 'Mod+T', platform) &&
        !inTerminal &&
        !view.settings.open &&
        !layerOpen() &&
        browserPaneActive
      ) {
        return run(event, () => emitAppEvent({ kind: 'new-browser-tab' }))
      }

      // 4. Customizable: toggle Swarm panel (default Alt+S).
      if (
        matchCustom('toggleSwarm') &&
        !view.settings.open &&
        !layerOpen() &&
        (sessionsShown(view.main) || view.main.kind === 'bot')
      ) {
        let currentSessionId: string | null = null
        let activeBotId: string | null = null
        if (sessionsShown(view.main)) {
          const focused = focusedPane(view.layout).view
          currentSessionId = focused.kind === 'session' ? focused.sessionId : null
        } else if (view.main.kind === 'bot') {
          const botId = view.main.botId
          const botPanelState = useBotPanelStore.getState()
          const inBotChat =
            view.botManage?.botId !== botId &&
            botPanelState.memoryDoc?.botId !== botId &&
            botPanelState.record !== botId
          if (inBotChat) {
            const panel = shownPanel(view)
            currentSessionId = panel ? panelSession(panel) : null
            activeBotId = botId
          }
        }
        if (currentSessionId) {
          const coordinatorId = resolveSwarmCoordinatorSessionId(
            currentSessionId,
            useSessionsStore.getState().byId,
            useThreadsStore.getState().replicas,
          )
          if (coordinatorId) {
            const targetSessionId = currentSessionId
            const targetBotId = activeBotId
            return run(event, () => {
              if (targetBotId !== null) {
                if (view.sidePane[targetSessionId] === 'swarm') {
                  closeBotSwarm(targetSessionId, { markDismissed: true })
                } else {
                  openBotSwarm(targetSessionId, targetBotId)
                }
                return
              }
              if (view.sidePane[targetSessionId] === 'swarm') {
                markSwarmAutoOpenDismissed(targetSessionId)
              }
              toggleSidePane(targetSessionId, 'swarm')
            })
          }
        }
      }

      // 5. 可自定义：窗口置顶（仅桌面端）。
      if (client === 'desktop' && matchCustom('toggleAlwaysOnTop')) {
        if (event.repeat) {
          event.preventDefault()
          return
        }
        return run(event, toggleAlwaysOnTop)
      }

      // 6. 可自定义：新建无项目会话。
      if (matchCustom('newSessionNoProject')) {
        if (event.repeat) {
          event.preventDefault()
          return
        }
        return run(event, newSessionNoProject)
      }

      // 7. 可自定义：快捷键一览弹窗。
      if (matchCustom('showShortcuts')) {
        return run(event, () => toggleShortcuts(popupOpen()))
      }

      // 8. 可自定义：全局搜索 / 命令面板。
      if (matchCustom('searchSessions')) {
        if (event.repeat) {
          event.preventDefault()
          return
        }
        return run(event, () => toggleSearch(layerOpen()))
      }

      // 9. 可自定义：打开项目 / 新建会话 / 设置 / 侧边栏。
      if (client === 'desktop' && matchCustom('openProject')) {
        return run(event, () => void openProjectDialog())
      }
      if (matchCustom('newSession')) {
        return run(event, newSession)
      }
      if (matchCustom('settings')) {
        return run(event, () => openSettings())
      }
      if (matchCustom('toggleSidebar')) {
        return run(event, toggleSidebar)
      }
      if (matchCustom('toggleSidePanel')) {
        if (event.repeat) {
          event.preventDefault()
          return
        }
        return run(event, toggleActiveSidePanel)
      }

      // 10. 可自定义：上一会话 / 下一会话。
      if (matchCustom('previousSession')) {
        return run(event, () => stepSession(-1))
      }
      if (matchCustom('nextSession')) {
        return run(event, () => stepSession(1))
      }

      // 11. 可自定义：聚焦输入框（终端内保持由下方固定 Mod+L 处理选中询问）。
      if (!inTerminal && matchCustom('focusComposer')) {
        return run(event, () => emitAppEvent({ kind: 'focus-composer' }))
      }

      // 12. 可自定义：侧聊浮窗开关（Mod+J）与新开侧聊（Alt+J）。
      if (!view.settings.open && (matchCustom('sideChat') || matchCustom('newSideChat'))) {
        const focused = focusedPane(view.layout).view
        const sessionId =
          sessionsShown(view.main) && focused.kind === 'session'
            ? focused.sessionId
            : view.main.kind === 'session'
              ? view.main.sessionId
              : null
        if (sessionId && hasSideChats(useSessionsStore.getState().byId[sessionId])) {
          if (event.repeat) {
            event.preventDefault()
            return
          }
          const isNew = matchCustom('newSideChat')
          return run(event, () => (isNew ? openNewSide(sessionId) : toggleAllFloats(sessionId)))
        }
      }

      // 13. 可自定义：消息大纲 / 跳转消息。
      if (
        matchCustom('jumpToMessage') &&
        view.main.kind === 'session' &&
        !view.settings.open &&
        !usedPane() &&
        (!layerOpen() || shown('[data-outline-card]'))
      ) {
        return run(event, () => emitAppEvent({ kind: 'toggle-outline' }))
      }

      // 13.5 固定内置：暂存草稿 / 展开收起当前输入框暂存托盘（Alt+Shift+S）。
      if (
        isPromptStashKey(event) &&
        canTriggerPromptStashShortcut({
          inTerminal: focus.inTerminal,
          inCodeEditor: focus.inCodeEditor,
          // It would put away the session's draft, not the question being typed.
          inTextInput: focus.inTextInput || useSidesStore.getState().active !== null,
          settingsOpen: view.settings.open,
          layerOpen: layerOpen(),
          composerVisible: sessionsShown(view.main) || view.main.kind === 'bot',
        })
      ) {
        return run(event, () => emitAppEvent({ kind: 'stash-prompt' }))
      }

      // 14. 以下为固定内置的 Mod 组合快捷键（缩放、分屏 1-9、查找、关闭、历史、附件等）。
      if (!isMod(event) || event.altKey) return
      const inSheetZoom =
        closestMatch(event.target, '[data-sheet-zoom]') ||
        closestMatch(document.activeElement, '[data-sheet-zoom]')
      const zoom =
        pageHandlesZoomKeys(platform, client) && !inSheetZoom ? zoomStep(event.key) : null
      if (zoom !== null) return run(event, () => zoomBy(zoom))

      if (inTerminal && !isMac) {
        const lower = event.key.toLowerCase()
        const selection = window.getSelection()?.toString() ?? ''
        const allowed =
          (lower === 'l' && !event.shiftKey && Boolean(selection)) ||
          (lower === 'f' && event.shiftKey)
        if (!allowed) return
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
      // Find a file in the active Files workspace, even when focus is outside the pane or on a
      // non-editable preview (empty state, rendered Markdown, images, etc.).
      if (
        key === 'p' &&
        !event.shiftKey &&
        !inTerminal &&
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
      if (pageHandlesMenuKeys(platform, client) && !event.shiftKey) {
        if (key === historyKey(platform)) return run(event, () => toggleHistory(layerOpen()))
        // A tab or the session; with none to close the key is the window's, or the browser's.
        if (key === 'w') {
          if (closeCurrent()) event.preventDefault()
          return
        }
      }
      // Windows/Linux 桌面端按 Ctrl+Q 触发与 macOS Cmd+Q 一致的二次按键退出提示；终端聚焦已在上方放行。
      if (pageHandlesQuitKey(platform, client) && isQuitKey(event, platform)) {
        if (event.repeat) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
        return run(event, () => window.kettu.app.quitByShortcut())
      }
      // The Files pane's editor keeps Mod+U.
      const editing = focus.inCodeEditor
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
        terminalHost &&
        (isMac ? !event.shiftKey : event.shiftKey) &&
        !view.settings.open &&
        !layerOpen()
      ) {
        const terminalId = terminalHost.getAttribute('data-terminal') || undefined
        return run(event, () => emitAppEvent({ kind: 'find-in-terminal', terminalId }))
      }
      // Finding in a long text of a code block, by the focus in the block, or in the side panel.
      if (key === 'f' && !event.shiftKey && !editing && !inTerminal && !view.settings.open) {
        const target = longCodeInUse(event.target)
        if (target) return run(event, () => emitAppEvent({ kind: 'find-in-code', target }))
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
      // Finding in an active Git diff tab (in the side panel, maximized, or Bot diff dialog).
      if (
        key === 'f' &&
        !event.shiftKey &&
        !editing &&
        !inTerminal &&
        !inBrowser &&
        !view.settings.open
      ) {
        const focusedDiff =
          closestElement(event.target, '[data-diff-tab]') ??
          closestElement(document.activeElement, '[data-diff-tab]')
        const diffTab =
          focusedDiff instanceof HTMLElement &&
          !isOutOfReach(focusedDiff) &&
          focusedDiff.checkVisibility({ visibilityProperty: true })
            ? focusedDiff
            : !layerOpen() && sidePanelUsed()
              ? visibleDiffTab()
              : null
        const target = diffTab?.dataset.diffFindTarget ?? ''
        if (target !== '') {
          return run(event, () => emitAppEvent({ kind: 'find-in-diff', target }))
        }
      }
      // Finding in the Files pane's Markdown preview when Files holds focus or was used last.
      // Edit mode (`editing`) stays untouched so CodeMirror handles its own search panel.
      if (key === 'f') {
        const lastPane = usedPane()
        const focusedFilesPanel =
          closestElement(event.target, '[data-files-panel]') ??
          closestElement(document.activeElement, '[data-files-panel]')
        const filesPanel =
          focusedFilesPanel ??
          (lastPane?.kind === 'files' ? visibleFilesPanel(lastPane.projectPath) : null)
        const markdownReader = filesPanel ? visibleMarkdownReader(filesPanel) : null
        const target = markdownReader?.dataset.markdownReader ?? ''
        if (
          target !== '' &&
          canTriggerMarkdownPreviewFind({
            shiftKey: event.shiftKey,
            inCodeEditor: editing,
            inTerminal,
            inBrowser,
            settingsOpen: view.settings.open,
            layerOpen: layerOpen(),
            inFilesPanel: focusedFilesPanel !== null,
            usedFilesPane: lastPane?.kind === 'files',
            hasVisibleMarkdownReader: markdownReader !== null,
          })
        ) {
          return run(event, () => emitAppEvent({ kind: 'find-in-file', target }))
        }
      }
      // Finding in the session or active Bot chat on screen; the Files pane's editor, a terminal,
      // the browser, Bot sub-views, and Settings keep the key when active.
      if (key === 'f') {
        const bot =
          view.main.kind === 'bot'
            ? (() => {
                const { botId } = view.main
                const botPanelState = useBotPanelStore.getState()
                const botsState = useBotsStore.getState()
                const chatSessionId = resolveShownBotChatSession(
                  botsState.byId[botId],
                  botsState.chatShown,
                )
                return {
                  manageBotId: view.botManage?.botId ?? null,
                  memoryDocBotId: botPanelState.memoryDoc?.botId ?? null,
                  recordBotId: botPanelState.record,
                  diffPreviewBotId: botPanelState.diffPreview?.botId ?? null,
                  chatSessionId,
                  hasChatSummary:
                    chatSessionId !== null &&
                    Boolean(useSessionsStore.getState().byId[chatSessionId]),
                }
              })()
            : undefined
        if (
          canTriggerFindInSession({
            shiftKey: event.shiftKey,
            inCodeEditor: editing,
            inTerminal,
            inBrowser,
            settingsOpen: view.settings.open,
            hasUsedPane: usedPane() !== null,
            layerOpen: layerOpen(),
            main: view.main,
            bot,
          })
        ) {
          return run(event, () => emitAppEvent({ kind: 'find-in-session' }))
        }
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
      // 终端内 Mod+L 询问选中内容（与可自定义的 focusComposer 解耦）。
      if (key === 'l' && !event.shiftKey && inTerminal) {
        return run(event, () => emitAppEvent({ kind: 'ask-selection' }))
      }
    }
    // In the bubble phase, once the Files pane's editor has used the key or left it.
    const onHistoryKey = (event: KeyboardEvent) => {
      if (isShortcutRecordingActive()) return
      if (keepHistoryKey(event, platform)) event.preventDefault()
    }
    // The mouse's back and forward buttons.
    const onMouseUp = (event: MouseEvent) => {
      if ((event.button !== 3 && event.button !== 4) || popupOpen()) return
      event.preventDefault()
      navigateHistory(event.button === 3 ? 'back' : 'forward', 'mouse')
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keydown', onHistoryKey)
    window.addEventListener('mouseup', onMouseUp)
    // A browser zooms its own page with the wheel.
    const zoomNow = () => useSettingsStore.getState().settings.appearance.zoom
    const offWheelZoom = client === 'desktop' ? attachWheelZoom(isMac, zoomNow, zoomBy) : undefined
    // An artifact's page keeps the keys typed in it; main passes on the app's own shortcuts.
    const offForwarded = window.kettu.app.onShortcut((key) => {
      const event = new KeyboardEvent('keydown', { ...key, cancelable: true })
      // Mod+L in a browser page goes to that page's address, as in a browser.
      const address = key.key.toLowerCase() === 'l' && isMod(event) && !key.shiftKey
      if (key.browserSession && address && !key.altKey && !isFolderPathKey(event)) {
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
      onKeyDown(event, key.browserSession !== undefined)
    })
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keydown', onHistoryKey)
      window.removeEventListener('mouseup', onMouseUp)
      offWheelZoom?.()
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

/** Whether the key is Mod+L with the folder dialog open, which edits the path it shows. */
function isFolderPathKey(event: KeyboardEvent): boolean {
  return (
    matchesShortcutEvent(event, 'Mod+L', platform) && hasVisibleOverlay('[data-folder-path-bar]')
  )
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
    const composer = pane && queryShown('.cm-content, [contenteditable=true]', pane)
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
  const zoom = stepZoom(settings.appearance.zoom, step)
  update({ appearance: { zoom } }).then(
    () => showZoomHint(zoom),
    (error: unknown) => console.warn(`Could not change the zoom: ${errorMessage(error)}`),
  )
}

/** The long text Mod+F finds in: the focused block's, else the whole request the side panel shows. */
function longCodeInUse(target: EventTarget | null): string | null {
  const block =
    closestElement(target, '[data-block-frame]') ??
    closestElement(document.activeElement, '[data-block-frame]')
  const code =
    block?.querySelector<HTMLElement>('[data-long-code]') ??
    (sidePanelUsed() && !layerOpen()
      ? document.querySelector<HTMLElement>('[data-side-panel] .kr-raw [data-long-code]')
      : null)
  return code?.dataset.longCode ?? null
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

function visibleFilesPanel(projectPath: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>('[data-files-panel]')) {
    if (el.dataset.filesPanel !== projectPath) continue
    if (!isOutOfReach(el) && el.checkVisibility({ visibilityProperty: true })) return el
  }
  return null
}

function visibleMarkdownReader(filesPanel: Element): HTMLElement | null {
  for (const el of filesPanel.querySelectorAll<HTMLElement>('[data-markdown-reader]')) {
    if (!isOutOfReach(el) && el.checkVisibility({ visibilityProperty: true })) return el
  }
  return null
}

function visibleDiffTab(): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(
    '[data-side-panel] [data-diff-tab][data-diff-find-target]',
  )) {
    if (!isOutOfReach(el) && el.checkVisibility({ visibilityProperty: true })) return el
  }
  return null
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
  const own = ownTab()
  if (own) return own.kind === 'files' ? own.sessionId : null
  let panel: string | null = null
  if (view.main.kind === 'task') {
    const task = tasks[view.main.taskId]
    if (task && (task.worktreePath ?? task.projectPath)) {
      panel = taskPanel(view.main.taskId)
    }
  } else if (sessionsShown(view.main)) {
    panel = shownPanel(view, projects)
  }
  if (!panel || !hasPanelProject(panel)) return null
  const pane = view.sidePane[panel]
  return pane === 'files' || pane === 'file' ? panel : null
}

const MENU_OPENS_TERMINAL = '[role=menu] [data-accelerator="Ctrl+`"]:not([data-disabled])'

export { dialogOpen, layerOpen, popupOpen }

function shown(selector: string): boolean {
  return hasVisibleOverlay(selector)
}

/**
 * Previous or next row in sidebar order, across Pinned, No project and the projects: a session, a
 * task's page or one of its steps.
 */
function stepSession(delta: -1 | 1): void {
  const view = useViewStore.getState()
  const { byId } = useSessionsStore.getState()
  const tasks = useTasksStore.getState().summaries
  const projectsState = useProjectsStore.getState()
  const currentId =
    view.main.kind === 'session'
      ? view.main.sessionId
      : view.main.kind === 'task'
        ? view.main.taskId
        : null
  const order =
    isStatusGrouping() && view.sidebarView !== 'activity'
      ? statusVisibleOrder(currentId)
      : visibleOrder(
          {
            ...view,
            hosts: sidebarHosts(),
            away: awayHosts(),
            flat: useSettingsStore.getState().settings.appearance.sidebarArrangement === 'flat',
            shownBotIds: parseShownProjectBotIds(
              shownProjectBotIdsKey(useBotsStore.getState().byId),
            ),
          },
          byId,
          projectsState.projects,
          tasks,
          projectsState.noProjects,
          projectsState.projectGroups,
        )
  if (!order.length) return
  const at = currentId ? order.indexOf(currentId) : -1
  const next = order[(at + delta + order.length) % order.length]!
  const summary = byId[next]
  if (summary) openSession(next, summary.projectPath)
  // A task's row, or a person's step, which has no session and opens its task.
  else openTask(tasks[next] ? next : next.slice(0, next.indexOf('/')))
}
