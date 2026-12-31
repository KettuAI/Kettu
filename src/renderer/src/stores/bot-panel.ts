import {
  DEFAULT_BOT_BROWSER_WIDTH,
  MAX_BOT_BROWSER_WIDTH,
  MIN_BOT_BROWSER_CHAT_WIDTH,
  MIN_BOT_BROWSER_WIDTH,
  resolveBotBrowserButtonState,
  resolveBotBrowserLayout,
  type BotBrowserButtonState,
  type BotBrowserLayout,
} from '@shared/bot-open-targets'
import { botChats } from '@shared/bots'
import { create } from 'zustand'
import { markSwarmAutoOpenDismissed } from '@renderer/features/swarm/swarm-store'
import { readJson, writeJson } from '@renderer/lib/storage'
import { useBotsStore } from './bots'
import { sameBotMemoryTarget } from '@shared/bot-memory-draft'
import { guardMainNavigation } from '@renderer/stores/unsaved-guard'
import {
  botPanel,
  closeBotManage,
  closeSidePanel,
  toggleSidePane,
  useViewStore,
  type DocTab,
} from './view'

// Per-Bot right column state (open/closed, section, width), plus transient task focus, work record,
// and the 720px memory document editor.

export type BotPanelView = 'tasks' | 'memory' | 'space'

/** Target for the full-sheet memory document editor (create or edit a Bot memory). */
export type BotMemoryDocTarget =
  | { botId: string; mode: 'create'; from: 'chat' | 'settings' }
  | { botId: string; mode: 'edit'; entryId: string; from: 'chat' | 'settings' }

const VIEWS: readonly BotPanelView[] = ['tasks', 'memory', 'space']

/** Default Bot column width in px when no per-Bot width is stored. */
export const DEFAULT_BOT_PANEL_WIDTH = 400

/** Minimum Bot column width in px. */
export const MIN_BOT_PANEL_WIDTH = 320

/** Minimum chat width in px before the Bot column switches to floating over the chat. */
export const MIN_BOT_CHAT_WIDTH = 560

/** Width threshold in px below which the column switcher shows icons and counts only. */
export const ICONS_ONLY_BOT_PANEL_WIDTH = 360

/** Single keyboard Arrow step in px; Shift moves four times as far. */
export const BOT_PANEL_WIDTH_KEY_STEP = 32

export {
  MAX_BOT_BROWSER_WIDTH,
  MIN_BOT_BROWSER_CHAT_WIDTH,
  MIN_BOT_BROWSER_WIDTH,
  resolveBotBrowserButtonState,
  resolveBotBrowserLayout,
  type BotBrowserButtonState,
  type BotBrowserLayout,
}

/** Bot 工作台单卡片容器的派生布局状态（仅在真正跨阈值或宽度被夹紧变化时才需要重渲）。 */
export interface BotSheetLayout {
  floating: boolean
  /** Whether the browser and Swarm drawers float over the chat too, by their own threshold. */
  drawerFloating: boolean
  dockedWidth: number
  floatWidth: number
}

/** 最近一次观测到的 Bot 单卡片宽度与对应窗口宽度，用于切页回挂时免回流预估首帧宽度。 */
export interface BotSheetMeasurement {
  sheetWidth: number
  windowWidth: number
}

/** 依据历史实测与当前窗口宽度估算 Bot 单卡片首帧宽度，避免挂载期同步读取 clientWidth 触发强制回流。 */
export function estimateBotSheetWidth(
  last: BotSheetMeasurement | null,
  windowWidth: number,
  preferredWidth: number,
): number {
  const validWindow = Number.isFinite(windowWidth) && windowWidth > 0 ? Math.round(windowWidth) : 0
  if (last && Number.isFinite(last.sheetWidth) && last.sheetWidth > 0) {
    if (validWindow > 0 && Number.isFinite(last.windowWidth) && last.windowWidth > 0) {
      const estimated = Math.round(last.sheetWidth + (validWindow - last.windowWidth))
      return Math.min(validWindow, Math.max(0, estimated))
    }
    return Math.round(last.sheetWidth)
  }
  if (validWindow > 0 && validWindow - preferredWidth < MIN_BOT_CHAT_WIDTH) {
    return validWindow
  }
  return 0
}

/** 将容器宽度与偏好列宽映射为浮层/停靠判定与最终列宽；未测量（0）与常规宽窗产出完全一致，可免去首帧双渲染。 */
export function resolveBotSheetLayout(sheetWidth: number, preferredWidth: number): BotSheetLayout {
  if (!Number.isFinite(sheetWidth) || sheetWidth <= 0) {
    return {
      floating: false,
      drawerFloating: false,
      dockedWidth: preferredWidth,
      floatWidth: preferredWidth,
    }
  }
  return {
    floating: sheetWidth - preferredWidth < MIN_BOT_CHAT_WIDTH,
    drawerFloating: resolveBotBrowserLayout(sheetWidth).overlay,
    dockedWidth: clampBotPanelWidth(preferredWidth, sheetWidth),
    floatWidth: Math.min(preferredWidth, Math.max(MIN_BOT_PANEL_WIDTH, sheetWidth - 12)),
  }
}

/** 判断两次 Bot 单卡片派生布局是否视觉等价。 */
export function sameBotSheetLayout(a: BotSheetLayout, b: BotSheetLayout): boolean {
  return (
    a.floating === b.floating &&
    a.drawerFloating === b.drawerFloating &&
    a.dockedWidth === b.dockedWidth &&
    a.floatWidth === b.floatWidth
  )
}

/** The drawers that open over a Bot's column. */
export type BotDrawer = 'browser' | 'swarm'

type BotDrawerWidths = Partial<Record<BotDrawer, number>>

/** The width in px each drawer opens at until the user drags it. */
const DEFAULT_BOT_DRAWER_WIDTH: Record<BotDrawer, number> = {
  browser: DEFAULT_BOT_BROWSER_WIDTH,
  swarm: 640,
}

interface BotPanelState {
  /** Bots whose column the user closed on this device; open is the default. */
  closed: Record<string, true>
  /** Active section per Bot on this device; 'tasks' is the default. */
  view: Record<string, BotPanelView>
  /** Preferred column width in px per Bot on this device. */
  widths: Record<string, number>
  /** Fallback width migrated from older single-width saves. */
  width: number
  /** Width in px the user dragged each right-side drawer to, for every Bot on this device. */
  drawerWidths: BotDrawerWidths
  /** The Bot whose column currently floats over its chat in a narrow window; not kept. */
  overlay: string | null
  /** A task the column opens once it renders (work request or workflow); not kept. */
  focus: BotTaskFocus | null
  /** A workspace file the Files column opens in its inline preview; not kept. */
  fileFocus: BotSpaceFileFocus | null
  /** A workspace folder the Files column navigates into; not kept. */
  folderFocus: BotSpaceFolderFocus | null
  /** A read-only diff opened in a lightweight sheet from a Bot chat; not kept. */
  diffPreview: BotDiffPreviewTarget | null
  /** The Bot whose work record shows in place of its chat; not kept. */
  record: string | null
  /** The Bot memory currently open in the full-sheet document editor; not kept. */
  memoryDoc: BotMemoryDocTarget | null
}

export interface BotTaskFocus {
  botId: string
  kind: 'request' | 'workflow'
  id: string
  /** Set when the task's title flashes as it opens; new each time, so it flashes again. */
  highlight?: number
}

export interface BotSpaceFileFocus {
  botId: string
  /** Workspace-relative or root-relative POSIX file path (e.g. `notes/review.md`). */
  path: string
  line: number | null
  seq: number
  /** Authorized external root (e.g. Bot-granted project or folder) when outside the Bot workspace. */
  root?: string
  /** Optional Bot session ID authorizing reads from `root`. */
  sessionId?: string
}

export interface BotSpaceFolderFocus {
  botId: string
  /** Workspace-relative POSIX folder path (e.g. `notes/sub`). */
  path: string
  seq: number
}

export interface BotDiffPreviewTarget {
  botId: string
  projectPath: string
  tab: Extract<DocTab, { kind: 'diff' }>
}

const KEY = 'bot-panel'

function sanitizeWidth(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_BOT_PANEL_WIDTH
  }
  return Math.max(MIN_BOT_PANEL_WIDTH, Math.round(value))
}

/** Returns the preferred width in px for `botId`. */
export function botPanelWidth(
  state: Pick<BotPanelState, 'widths' | 'width'>,
  botId: string,
): number {
  return state.widths[botId] ?? state.width ?? DEFAULT_BOT_PANEL_WIDTH
}

/** Computes safe [min, max] pixel bounds for the Bot column within `available` px. */
export function botPanelWidthBounds(available: number): { min: number; max: number } {
  if (!Number.isFinite(available) || available <= 0) return { min: 0, max: 0 }
  const room = Math.floor(available - MIN_BOT_CHAT_WIDTH)
  const max = Math.max(MIN_BOT_PANEL_WIDTH, room)
  const min = Math.min(MIN_BOT_PANEL_WIDTH, max)
  return { min, max }
}

/** Clamps a desired Bot column width to [min, max] so the chat keeps at least 560 px. */
export function clampBotPanelWidth(wanted: number, available: number): number {
  const { min, max } = botPanelWidthBounds(available)
  if (max <= 0) return 0
  const target = Number.isFinite(wanted) ? wanted : DEFAULT_BOT_PANEL_WIDTH
  return Math.round(Math.min(max, Math.max(min, target)))
}

/** Resolves a horizontal drag delta (negative moves left, widening the right-side column). */
export function dragBotPanelWidth(startWidth: number, available: number, deltaX: number): number {
  return clampBotPanelWidth(startWidth - deltaX, available)
}

/**
 * Resolves a separator key press: ArrowLeft widens the right column, ArrowRight narrows it,
 * Home sets the minimum width, End sets the maximum width, and other keys are ignored.
 */
export function stepBotPanelWidth(
  currentWidth: number,
  available: number,
  key: string,
  shiftKey = false,
): number | undefined {
  const { min, max } = botPanelWidthBounds(available)
  if (max <= 0) return undefined
  if (key === 'Home') return min
  if (key === 'End') return max
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return undefined
  const step = (shiftKey ? 4 : 1) * BOT_PANEL_WIDTH_KEY_STEP
  const delta = key === 'ArrowLeft' ? step : -step
  return clampBotPanelWidth(currentWidth + delta, available)
}

interface PersistedBotPanel {
  closed?: Record<string, true>
  view?: Record<string, BotPanelView>
  widths?: Record<string, number>
  width?: number
  drawerWidths?: BotDrawerWidths
}

function read(): BotPanelState {
  const saved = readJson<PersistedBotPanel | null>(KEY, null)
  const closed: Record<string, true> = {}
  const view: Record<string, BotPanelView> = {}
  const widths: Record<string, number> = {}
  const drawerWidths: BotDrawerWidths = {}
  let width = DEFAULT_BOT_PANEL_WIDTH
  if (saved && typeof saved === 'object') {
    for (const [botId, value] of Object.entries(saved.closed ?? {})) {
      if (value === true) closed[botId] = true
    }
    for (const [botId, value] of Object.entries(saved.view ?? {})) {
      if (VIEWS.includes(value)) view[botId] = value
    }
    for (const [botId, value] of Object.entries(saved.widths ?? {})) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        widths[botId] = sanitizeWidth(value)
      }
    }
    if (typeof saved.width === 'number') width = sanitizeWidth(saved.width)
    for (const drawer of ['browser', 'swarm'] as const) {
      const value = saved.drawerWidths?.[drawer]
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        drawerWidths[drawer] = Math.round(value)
      }
    }
  }
  return {
    closed,
    view,
    widths,
    width,
    drawerWidths,
    overlay: null,
    focus: null,
    fileFocus: null,
    folderFocus: null,
    diffPreview: null,
    record: null,
    memoryDoc: null,
  }
}

export const useBotPanelStore = create<BotPanelState>(() => read())

function save(): void {
  const { closed, view, widths, width, drawerWidths } = useBotPanelStore.getState()
  const payload: PersistedBotPanel = { closed, view }
  if (Object.keys(widths).length > 0) payload.widths = widths
  if (width !== DEFAULT_BOT_PANEL_WIDTH) payload.width = width
  if (Object.keys(drawerWidths).length > 0) payload.drawerWidths = drawerWidths
  writeJson(KEY, payload)
}

/** Sets the preferred column width in px for `botId` and persists it on this device. */
export function setBotPanelWidth(botId: string, width: number): void {
  const next = sanitizeWidth(width)
  const current = botPanelWidth(useBotPanelStore.getState(), botId)
  if (current === next && useBotPanelStore.getState().widths[botId] === next) return
  useBotPanelStore.setState((s) => ({ widths: { ...s.widths, [botId]: next } }))
  save()
}

/** Resets `botId`'s column width back to the default (400 px). */
export function resetBotPanelWidth(botId: string): void {
  setBotPanelWidth(botId, DEFAULT_BOT_PANEL_WIDTH)
}

/** The width in px the user prefers for `drawer`, which the room beside the chat may still cut. */
export function botDrawerWidth(
  state: Pick<BotPanelState, 'drawerWidths'>,
  drawer: BotDrawer,
): number {
  return state.drawerWidths[drawer] ?? DEFAULT_BOT_DRAWER_WIDTH[drawer]
}

/** Keeps the width in px the user dragged `drawer` to on this device; null is the default again. */
export function setBotDrawerWidth(drawer: BotDrawer, width: number | null): void {
  useBotPanelStore.setState((s) => {
    const drawerWidths = { ...s.drawerWidths }
    if (width === null) delete drawerWidths[drawer]
    else drawerWidths[drawer] = Math.round(width)
    return { drawerWidths }
  })
  save()
}

/** Opens or closes `botId`'s docked right column and persists the choice on this device. */
export function setBotPanelOpen(botId: string, open: boolean): void {
  useBotPanelStore.setState((s) => {
    const closed = { ...s.closed }
    if (open) delete closed[botId]
    else closed[botId] = true
    return { closed }
  })
  save()
}

/** Opens or closes `botId`'s column floating over its chat in a narrow window. */
export function setBotPanelOverlay(botId: string, open: boolean): void {
  useBotPanelStore.setState((s) =>
    open ? { overlay: botId } : s.overlay === botId ? { overlay: null } : s,
  )
}

/** Switches `botId`'s active section and persists it on this device. */
export function setBotPanelView(botId: string, view: BotPanelView): void {
  useBotPanelStore.setState((s) => ({ view: { ...s.view, [botId]: view } }))
  save()
}

// The memory document covers the Bot's settings, so it closes when Back, Forward or a link shows them.
useViewStore.subscribe((state, previous) => {
  const { botManage } = state
  if (!botManage || botManage === previous.botManage) return
  useBotPanelStore.setState((s) =>
    s.memoryDoc?.botId === botManage.botId ? { memoryDoc: null } : s,
  )
})

function guardDismissingMemoryDoc(botId: string | null | undefined, proceed: () => void): void {
  const current = useBotPanelStore.getState().memoryDoc
  const dismisses = current !== null && (!botId || current.botId === botId)
  if (dismisses) guardMainNavigation(proceed)
  else proceed()
}

/** Opens `botId`'s column (docked or floating) and optionally selects a section. */
export function openBotColumn(botId: string, view?: BotPanelView): void {
  guardDismissingMemoryDoc(botId, () => {
    closeBotManage()
    closeBotRightDrawer(activeBotPanel(botId), { markDismissed: true })
    useBotPanelStore.setState((s) => {
      const closed = { ...s.closed }
      delete closed[botId]
      return {
        closed,
        ...(view ? { view: { ...s.view, [botId]: view } } : {}),
        overlay: botId,
        diffPreview: s.diffPreview?.botId === botId ? null : s.diffPreview,
        record: s.record === botId ? null : s.record,
        memoryDoc: s.memoryDoc?.botId === botId ? null : s.memoryDoc,
      }
    })
    save()
  })
}

let fileFocusSeq = 0

/** Opens `botId`'s Files column and previews the file at `path` (in Bot workspace or a granted root). */
export function openBotSpaceFile(
  botId: string,
  path: string,
  line: number | null = null,
  options?: { root?: string; sessionId?: string },
): void {
  const normalized = path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized) return
  guardDismissingMemoryDoc(botId, () => {
    closeBotManage()
    closeBotRightDrawer(activeBotPanel(botId), { markDismissed: true })
    const seq = ++fileFocusSeq
    useBotPanelStore.setState((s) => {
      const closed = { ...s.closed }
      delete closed[botId]
      return {
        closed,
        view: { ...s.view, [botId]: 'space' },
        overlay: botId,
        fileFocus: {
          botId,
          path: normalized,
          line,
          seq,
          ...(options?.root && { root: options.root }),
          ...(options?.sessionId && { sessionId: options.sessionId }),
        },
        diffPreview: s.diffPreview?.botId === botId ? null : s.diffPreview,
        record: s.record === botId ? null : s.record,
        memoryDoc: s.memoryDoc?.botId === botId ? null : s.memoryDoc,
      }
    })
    save()
  })
}

/** Clears the pending workspace file focus once the Bot column consumes it. */
export function takeBotFileFocus(): void {
  useBotPanelStore.setState({ fileFocus: null })
}

let folderFocusSeq = 0

/** Opens `botId`'s Files column and navigates into the workspace-relative folder at `path`. */
export function openBotSpaceFolder(botId: string, path: string): void {
  const normalized = path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized) {
    openBotColumn(botId, 'space')
    return
  }
  guardDismissingMemoryDoc(botId, () => {
    closeBotManage()
    closeBotRightDrawer(activeBotPanel(botId), { markDismissed: true })
    const seq = ++folderFocusSeq
    useBotPanelStore.setState((s) => {
      const closed = { ...s.closed }
      delete closed[botId]
      return {
        closed,
        view: { ...s.view, [botId]: 'space' },
        overlay: botId,
        fileFocus: null,
        folderFocus: { botId, path: normalized, seq },
        diffPreview: s.diffPreview?.botId === botId ? null : s.diffPreview,
        record: s.record === botId ? null : s.record,
        memoryDoc: s.memoryDoc?.botId === botId ? null : s.memoryDoc,
      }
    })
    save()
  })
}

/** Clears the pending workspace folder focus once the Bot column consumes it. */
export function takeBotFolderFocus(): void {
  useBotPanelStore.setState({ folderFocus: null })
}

/** Opens the Bot built-in browser drawer for `sessionId` and dismisses competing sheet views. */
export function openBotBrowser(sessionId: string, botId?: string | null): void {
  guardDismissingMemoryDoc(botId, () => {
    closeBotManage()
    useBotPanelStore.setState((s) => ({
      overlay: botId ? (s.overlay === botId ? null : s.overlay) : null,
      record: botId ? (s.record === botId ? null : s.record) : null,
      memoryDoc: botId ? (s.memoryDoc?.botId === botId ? null : s.memoryDoc) : null,
      diffPreview: botId ? (s.diffPreview?.botId === botId ? null : s.diffPreview) : null,
    }))
    toggleSidePane(sessionId, 'browser', true)
  })
}

/** Hides the Bot built-in browser drawer while keeping its tabs alive in the background. */
export function closeBotBrowser(sessionId: string | null | undefined): void {
  if (!sessionId) return
  if (useViewStore.getState().sidePane[sessionId] === 'browser') {
    closeSidePanel(sessionId)
  }
}

/** Opens the Bot Swarm drawer for `sessionId` and dismisses competing sheet views. */
export function openBotSwarm(sessionId: string, botId?: string | null): void {
  guardDismissingMemoryDoc(botId, () => {
    closeBotManage()
    useBotPanelStore.setState((s) => ({
      overlay: botId ? (s.overlay === botId ? null : s.overlay) : null,
      record: botId ? (s.record === botId ? null : s.record) : null,
      memoryDoc: botId ? (s.memoryDoc?.botId === botId ? null : s.memoryDoc) : null,
      diffPreview: botId ? (s.diffPreview?.botId === botId ? null : s.diffPreview) : null,
    }))
    toggleSidePane(sessionId, 'swarm', true)
  })
}

/** Hides the Bot Swarm drawer and optionally records that the user dismissed auto-open. */
export function closeBotSwarm(
  sessionId: string | null | undefined,
  options?: { markDismissed?: boolean },
): void {
  if (!sessionId) return
  if (useViewStore.getState().sidePane[sessionId] === 'swarm') {
    if (options?.markDismissed) markSwarmAutoOpenDismissed(sessionId)
    closeSidePanel(sessionId)
  }
}

/** Closes whichever Bot right-side drawer (browser or Swarm) is currently open on `sessionId`. */
export function closeBotRightDrawer(
  sessionId: string | null | undefined,
  options?: { markDismissed?: boolean },
): void {
  closeBotBrowser(sessionId)
  closeBotSwarm(sessionId, options)
}

/** Opens a read-only diff sheet in the Bot workbench for a direct workspace/repo change. */
export function openBotDiffPreview(
  botId: string,
  projectPath: string,
  tab: Extract<DocTab, { kind: 'diff' }>,
): void {
  useBotPanelStore.setState({ diffPreview: { botId, projectPath, tab } })
}

/** Closes the Bot read-only diff sheet. */
export function closeBotDiffPreview(botId?: string): void {
  useBotPanelStore.setState((s) => {
    if (!s.diffPreview) return s
    if (botId !== undefined && s.diffPreview.botId !== botId) return s
    return { diffPreview: null }
  })
}

/** Resolves the active chat panel key for `botId` (for bottom terminal dock and file ops). */
export function activeBotPanel(botId: string): string {
  const pagePanel = useViewStore.getState().botPagePanel
  if (pagePanel?.botId === botId) return pagePanel.panel
  const botsState = useBotsStore.getState()
  const bot = botsState.byId[botId]
  if (!bot) return botPanel(botId)
  const openChats = botChats(bot).filter((chat) => !chat.archived)
  const shownChatId = botsState.chatShown?.[botId] ?? null
  const activeChat = openChats.find((item) => item.id === shownChatId) ?? openChats[0] ?? null
  return activeChat?.sessionId ?? bot.mainSessionId ?? botPanel(botId)
}

let highlightSeq = 0

/** Opens a task detail in `botId`'s own column and closes any full-sheet overlay. */
export function openBotTask(
  botId: string,
  kind: BotTaskFocus['kind'],
  id: string,
  options?: { highlight?: boolean },
): void {
  guardDismissingMemoryDoc(botId, () => {
    closeBotManage()
    closeBotRightDrawer(activeBotPanel(botId), { markDismissed: true })
    useBotPanelStore.setState((s) => {
      const closed = { ...s.closed }
      delete closed[botId]
      return {
        closed,
        view: { ...s.view, [botId]: 'tasks' },
        overlay: botId,
        focus: { botId, kind, id, ...(options?.highlight && { highlight: ++highlightSeq }) },
        diffPreview: s.diffPreview?.botId === botId ? null : s.diffPreview,
        record: s.record === botId ? null : s.record,
        memoryDoc: s.memoryDoc?.botId === botId ? null : s.memoryDoc,
      }
    })
    save()
  })
}

/** Clears the pending task focus once the column consumes it. */
export function takeBotTaskFocus(): void {
  useBotPanelStore.setState({ focus: null })
}

/** Opens or closes the Bot's full-sheet work record. */
export function setBotRecord(botId: string, open: boolean): void {
  const apply = (): void => {
    useBotPanelStore.setState((s) =>
      open
        ? {
            record: botId,
            diffPreview: s.diffPreview?.botId === botId ? null : s.diffPreview,
            memoryDoc: s.memoryDoc?.botId === botId ? null : s.memoryDoc,
          }
        : s.record === botId
          ? { record: null }
          : s,
    )
  }
  if (open) guardDismissingMemoryDoc(botId, apply)
  else apply()
}

/** Opens the 720px memory document editor for creating or editing a Bot memory. */
export function openBotMemoryDoc(target: BotMemoryDocTarget): void {
  const current = useBotPanelStore.getState().memoryDoc
  if (sameBotMemoryTarget(current, target)) return
  const apply = (): void => {
    useBotPanelStore.setState((s) => ({
      memoryDoc: target,
      diffPreview: s.diffPreview?.botId === target.botId ? null : s.diffPreview,
    }))
  }
  if (current !== null) guardMainNavigation(apply)
  else apply()
}

/** Closes the memory document editor and returns to its previous view. */
export function closeBotMemoryDoc(): void {
  if (useBotPanelStore.getState().memoryDoc === null) return
  guardMainNavigation(() => {
    useBotPanelStore.setState({ memoryDoc: null })
  })
}
