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
  return { closed, view, overlay: null }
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
