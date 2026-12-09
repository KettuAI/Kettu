import { botChats } from '@shared/bots'
import { create } from 'zustand'
import { readJson, writeJson } from '@renderer/lib/storage'
import { useBotsStore } from './bots'
import { botPanel, closeBotManage, useViewStore } from './view'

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

/** Maximum Bot column width in px. */
export const MAX_BOT_PANEL_WIDTH = 560

/** Minimum chat width in px before the Bot column switches to floating over the chat. */
export const MIN_BOT_CHAT_WIDTH = 560

/** Width threshold in px below which the column switcher shows icons and counts only. */
export const ICONS_ONLY_BOT_PANEL_WIDTH = 360

/** Single keyboard Arrow step in px; Shift moves four times as far. */
export const BOT_PANEL_WIDTH_KEY_STEP = 32

/** Bot 工作台单卡片容器的派生布局状态（仅在真正跨阈值或宽度被夹紧变化时才需要重渲）。 */
export interface BotSheetLayout {
  floating: boolean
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
      dockedWidth: preferredWidth,
      floatWidth: preferredWidth,
    }
  }
  return {
    floating: sheetWidth - preferredWidth < MIN_BOT_CHAT_WIDTH,
    dockedWidth: clampBotPanelWidth(preferredWidth, sheetWidth),
    floatWidth: Math.min(preferredWidth, Math.max(MIN_BOT_PANEL_WIDTH, sheetWidth - 12)),
  }
}

/** 判断两次 Bot 单卡片派生布局是否视觉等价。 */
export function sameBotSheetLayout(a: BotSheetLayout, b: BotSheetLayout): boolean {
  return (
    a.floating === b.floating && a.dockedWidth === b.dockedWidth && a.floatWidth === b.floatWidth
  )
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
  /** The Bot whose column currently floats over its chat in a narrow window; not kept. */
  overlay: string | null
  /** A task the column opens once it renders (work request or workflow); not kept. */
  focus: BotTaskFocus | null
  /** The Bot whose work record shows in place of its chat; not kept. */
  record: string | null
  /** The Bot memory currently open in the full-sheet document editor; not kept. */
  memoryDoc: BotMemoryDocTarget | null
}

export interface BotTaskFocus {
  botId: string
  kind: 'request' | 'workflow'
  id: string
}

const KEY = 'bot-panel'

function sanitizeWidth(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_BOT_PANEL_WIDTH
  }
  return Math.min(MAX_BOT_PANEL_WIDTH, Math.max(MIN_BOT_PANEL_WIDTH, Math.round(value)))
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
  const max = Math.min(MAX_BOT_PANEL_WIDTH, Math.max(MIN_BOT_PANEL_WIDTH, room))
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
}

function read(): BotPanelState {
  const saved = readJson<PersistedBotPanel | null>(KEY, null)
  const closed: Record<string, true> = {}
  const view: Record<string, BotPanelView> = {}
  const widths: Record<string, number> = {}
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
  }
  return { closed, view, widths, width, overlay: null, focus: null, record: null, memoryDoc: null }
}

export const useBotPanelStore = create<BotPanelState>(() => read())

function save(): void {
  const { closed, view, widths, width } = useBotPanelStore.getState()
  const payload: PersistedBotPanel = { closed, view }
  if (Object.keys(widths).length > 0) payload.widths = widths
  if (width !== DEFAULT_BOT_PANEL_WIDTH) payload.width = width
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

/** Opens `botId`'s column (docked or floating) and optionally selects a section. */
export function openBotColumn(botId: string, view?: BotPanelView): void {
  closeBotManage()
  useBotPanelStore.setState((s) => {
    const closed = { ...s.closed }
    delete closed[botId]
    return {
      closed,
      ...(view ? { view: { ...s.view, [botId]: view } } : {}),
      overlay: botId,
      record: s.record === botId ? null : s.record,
      memoryDoc: s.memoryDoc?.botId === botId ? null : s.memoryDoc,
    }
  })
  save()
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

/** Opens a task detail in `botId`'s own column and closes any full-sheet overlay. */
export function openBotTask(botId: string, kind: BotTaskFocus['kind'], id: string): void {
  closeBotManage()
  useBotPanelStore.setState((s) => {
    const closed = { ...s.closed }
    delete closed[botId]
    return {
      closed,
      view: { ...s.view, [botId]: 'tasks' },
      overlay: botId,
      focus: { botId, kind, id },
      record: s.record === botId ? null : s.record,
      memoryDoc: s.memoryDoc?.botId === botId ? null : s.memoryDoc,
    }
  })
  save()
}

/** Clears the pending task focus once the column consumes it. */
export function takeBotTaskFocus(): void {
  useBotPanelStore.setState({ focus: null })
}

/** Opens or closes the Bot's full-sheet work record. */
export function setBotRecord(botId: string, open: boolean): void {
  useBotPanelStore.setState((s) =>
    open
      ? { record: botId, memoryDoc: s.memoryDoc?.botId === botId ? null : s.memoryDoc }
      : s.record === botId
        ? { record: null }
        : s,
  )
}

/** Opens the 720px memory document editor for creating or editing a Bot memory. */
export function openBotMemoryDoc(target: BotMemoryDocTarget): void {
  useBotPanelStore.setState({ memoryDoc: target })
}

/** Closes the memory document editor and returns to its previous view. */
export function closeBotMemoryDoc(): void {
  useBotPanelStore.setState({ memoryDoc: null })
}
