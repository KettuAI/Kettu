import { botChats } from '@shared/bots'
import { create } from 'zustand'
import { readJson, writeJson } from '@renderer/lib/storage'
import { useBotsStore } from './bots'
import { botPanel, closeBotManage, openSingleTab, useViewStore } from './view'

// 管理 Bot 原生侧栏的任务聚焦、工作记录全量台账与 720px 宽屏文档化记忆编辑状态。

export type BotPanelView = 'tasks' | 'memory' | 'space'

/** 宽屏文档化记忆编辑器的打开目标：新建或编辑某条 Bot 记忆，并记住返回来源。 */
export type BotMemoryDocTarget =
  | { botId: string; mode: 'create'; from: 'chat' | 'settings' }
  | { botId: string; mode: 'edit'; entryId: string; from: 'chat' | 'settings' }

const VIEWS: readonly BotPanelView[] = ['tasks', 'memory', 'space']

/** Default Bot panel width in px when no custom width is stored. */
export const DEFAULT_BOT_PANEL_WIDTH = 352

/** 视口同时容纳聊天区与右侧栏时，Bot 面板的最小宽度（px）。 */
export const MIN_BOT_PANEL_WIDTH = 320

/** Minimum width in px reserved for the Bot chat sheet beside the panel. */
export const MIN_BOT_CHAT_WIDTH = 360

/** Upper sanity cap for a persisted width value in px. */
const MAX_STORED_BOT_PANEL_WIDTH = 2400

/** Single keyboard Arrow step in px; Shift moves four times as far. */
export const BOT_PANEL_WIDTH_KEY_STEP = 32

interface BotPanelState {
  /** Bots whose panel the user closed; open is the default. */
  closed: Record<string, true>
  view: Record<string, BotPanelView>
  /** Preferred Bot panel width in px, shared across Bots and kept on this device. */
  width: number
  /** The Bot whose panel lies over its chat in a narrow window, until closed; not kept. */
  overlay: string | null
  /** A task the panel opens once it draws, a work request or a Workflow task; not kept. */
  focus: BotTaskFocus | null
  /** The Bot whose work record shows in place of its chat; not kept. */
  record: string | null
  /** 当前在主区 720px 宽屏文档编辑器中打开的 Bot 记忆（新建或编辑）；不持久化。 */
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
  return Math.min(MAX_STORED_BOT_PANEL_WIDTH, Math.max(MIN_BOT_PANEL_WIDTH, Math.round(value)))
}

/** Computes safe [min, max] pixel bounds for the Bot panel within `available` px. */
export function botPanelWidthBounds(available: number): { min: number; max: number } {
  if (!Number.isFinite(available) || available <= 0) return { min: 0, max: 0 }
  const floor = Math.min(MIN_BOT_PANEL_WIDTH, Math.floor(available * 0.5))
  const max = Math.max(floor, Math.floor(available - MIN_BOT_CHAT_WIDTH))
  const min = Math.min(MIN_BOT_PANEL_WIDTH, max)
  return { min, max }
}

/** Clamps a desired Bot panel width to safe bounds so the chat pane stays usable. */
export function clampBotPanelWidth(wanted: number, available: number): number {
  const { min, max } = botPanelWidthBounds(available)
  if (max <= 0) return 0
  const target = Number.isFinite(wanted) ? wanted : DEFAULT_BOT_PANEL_WIDTH
  return Math.round(Math.min(max, Math.max(min, target)))
}

/** Resolves a horizontal drag delta (negative moves left, widening the right-side panel). */
export function dragBotPanelWidth(startWidth: number, available: number, deltaX: number): number {
  return clampBotPanelWidth(startWidth - deltaX, available)
}

/**
 * Resolves a separator key press: ArrowLeft widens the right panel, ArrowRight narrows it,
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

function read(): BotPanelState {
  const saved = readJson<Partial<BotPanelState> | null>(KEY, null)
  const closed: Record<string, true> = {}
  const view: Record<string, BotPanelView> = {}
  let width = DEFAULT_BOT_PANEL_WIDTH
  if (saved && typeof saved === 'object') {
    for (const [botId, value] of Object.entries(saved.closed ?? {})) {
      if (value === true) closed[botId] = true
    }
    for (const [botId, value] of Object.entries(saved.view ?? {})) {
      if (VIEWS.includes(value)) view[botId] = value
    }
    width = sanitizeWidth(saved.width)
  }
  return { closed, view, width, overlay: null, focus: null, record: null, memoryDoc: null }
}

export const useBotPanelStore = create<BotPanelState>(() => read())

function save(): void {
  const { closed, view, width } = useBotPanelStore.getState()
  writeJson(KEY, width === DEFAULT_BOT_PANEL_WIDTH ? { closed, view } : { closed, view, width })
}

/** Sets the preferred Bot panel width in px and persists it on this device. */
export function setBotPanelWidth(width: number): void {
  const next = sanitizeWidth(width)
  if (useBotPanelStore.getState().width === next) return
  useBotPanelStore.setState({ width: next })
  save()
}

/** Resets the Bot panel width to its default. */
export function resetBotPanelWidth(): void {
  setBotPanelWidth(DEFAULT_BOT_PANEL_WIDTH)
}

export function setBotPanelOpen(botId: string, open: boolean): void {
  useBotPanelStore.setState((s) => {
    const closed = { ...s.closed }
    if (open) delete closed[botId]
    else closed[botId] = true
    return { closed }
  })
  save()
}

/** Opens or closes a Bot's panel over its chat, where the window has no room beside it. */
export function setBotPanelOverlay(botId: string, open: boolean): void {
  useBotPanelStore.setState((s) =>
    open ? { overlay: botId } : s.overlay === botId ? { overlay: null } : s,
  )
}

export function setBotPanelView(botId: string, view: BotPanelView): void {
  useBotPanelStore.setState((s) => ({ view: { ...s.view, [botId]: view } }))
  save()
}

/** 解析指定 Bot 当前展示话题绑定的原生侧栏 panel key（兼容非主话题与空白首话态）。 */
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

/** 打开指定 Bot 的某个任务详情：同步在原生融合侧栏中拉起「任务」标签并关闭遮挡主区的子视图。 */
export function openBotTask(botId: string, kind: BotTaskFocus['kind'], id: string): void {
  const panel = activeBotPanel(botId)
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
  openSingleTab(panel, 'botTasks')
  save()
}

/** The panel took the task it was asked to show. */
export function takeBotTaskFocus(): void {
  useBotPanelStore.setState({ focus: null })
}

/** 在主区打开或关闭 Bot 的工作记录全量台账。 */
export function setBotRecord(botId: string, open: boolean): void {
  useBotPanelStore.setState((s) =>
    open
      ? { record: botId, memoryDoc: s.memoryDoc?.botId === botId ? null : s.memoryDoc }
      : s.record === botId
        ? { record: null }
        : s,
  )
}

/** 打开 720px 宽屏文档化记忆编辑器（新建或编辑单条 Bot 记忆）。 */
export function openBotMemoryDoc(target: BotMemoryDocTarget): void {
  useBotPanelStore.setState({ memoryDoc: target })
}

/** 关闭宽屏文档化记忆编辑器，回到其打开前的页面（对话或配置中心）。 */
export function closeBotMemoryDoc(): void {
  useBotPanelStore.setState({ memoryDoc: null })
}
