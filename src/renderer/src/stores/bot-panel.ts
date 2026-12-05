import { create } from 'zustand'
import { readJson, writeJson } from '@renderer/lib/storage'

// Whether each Bot's panel is open and which of its views it shows, kept on this device.

export type BotPanelView = 'tasks' | 'memory' | 'space'

const VIEWS: readonly BotPanelView[] = ['tasks', 'memory', 'space']

interface BotPanelState {
  /** Bots whose panel the user closed; open is the default. */
  closed: Record<string, true>
  view: Record<string, BotPanelView>
  /** The Bot whose panel lies over its chat in a narrow window, until closed; not kept. */
  overlay: string | null
  /** A task the panel opens once it draws, a work request or a Workflow task; not kept. */
  focus: BotTaskFocus | null
  /** The Bot whose work record shows in place of its chat; not kept. */
  record: string | null
}

export interface BotTaskFocus {
  botId: string
  kind: 'request' | 'workflow'
  id: string
}

const KEY = 'bot-panel'

function read(): BotPanelState {
  const saved = readJson<Partial<BotPanelState> | null>(KEY, null)
  const closed: Record<string, true> = {}
  const view: Record<string, BotPanelView> = {}
  if (saved && typeof saved === 'object') {
    for (const [botId, value] of Object.entries(saved.closed ?? {})) {
      if (value === true) closed[botId] = true
    }
    for (const [botId, value] of Object.entries(saved.view ?? {})) {
      if (VIEWS.includes(value)) view[botId] = value
    }
  }
  return { closed, view, overlay: null, focus: null, record: null }
}

export const useBotPanelStore = create<BotPanelState>(() => read())

function save(): void {
  const { closed, view } = useBotPanelStore.getState()
  writeJson(KEY, { closed, view })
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

/** Opens a Bot's panel on one of its tasks, such as a row of a receipt in its chat. */
export function openBotTask(botId: string, kind: BotTaskFocus['kind'], id: string): void {
  useBotPanelStore.setState((s) => {
    const closed = { ...s.closed }
    delete closed[botId]
    return {
      closed,
      view: { ...s.view, [botId]: 'tasks' },
      overlay: botId,
      focus: { botId, kind, id },
      record: s.record === botId ? null : s.record,
    }
  })
  save()
}

/** The panel took the task it was asked to show. */
export function takeBotTaskFocus(): void {
  useBotPanelStore.setState({ focus: null })
}

/** Shows a Bot's work record in place of its chat, or the chat again. */
export function setBotRecord(botId: string, open: boolean): void {
  useBotPanelStore.setState((s) =>
    open ? { record: botId } : s.record === botId ? { record: null } : s,
  )
}
