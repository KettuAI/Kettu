export interface PortFocusDeps {
  portDevice?(portId: string): unknown
  hasLocalPort?(): boolean
  showingPorts?(sessionId: string): readonly string[]
}

interface PortState {
  off?: boolean
  modern?: boolean
  bot?: boolean
  woke?: boolean
  on: Set<string>
}

export interface PortFocus {
  isFocused(portId: string): boolean
  delete(portId: string): void
  clearBot(portId: string): void
  activateSession(portId: string | null | undefined, sessionId: string): void
  syncSessions(
    portId: string,
    next: ReadonlySet<string>,
    focused?: boolean,
    opened?: readonly string[],
  ): boolean
  canReadSession(
    portId: string,
    sessionId: string,
    options?: { direct?: boolean; entering?: boolean; markActive?: boolean },
  ): boolean
  showBot(portId: string, open: boolean, sameBot: boolean, chatSessionId?: string | null): boolean
  isBotInFront(portId: string): boolean
}

/**
 * Tracks per-port focus and explicit open/prompt/steer activity so unfocused windows and passive
 * remote echoes (`opened: []` / `opened: false`) do not clear or suppress session or Bot unread.
 */
export function createPortFocus(
  deps: PortFocusDeps,
  shown?: ReadonlyMap<string, ReadonlySet<string>>,
): PortFocus {
  const ports = new Map<string, PortState>()
  const stateOf = (portId: string): PortState => {
    let state = ports.get(portId)
    if (!state) {
      state = { on: new Set() }
      ports.set(portId, state)
    }
    return state
  }
  const isLocal = (portId: string): boolean => !deps.portDevice?.(portId)
  const isInShownBot = (portId: string, sessionId: string): boolean =>
    !!deps.showingPorts?.(sessionId)?.includes(portId)

  return {
    isFocused: (portId) => !ports.get(portId)?.off,
    delete: (portId) => {
      ports.delete(portId)
    },
    clearBot: (portId) => {
      stateOf(portId).bot = undefined
    },
    activateSession(portId, sessionId) {
      if (!portId || ports.get(portId)?.off) return
      const inBot = isInShownBot(portId, sessionId)
      if (!inBot && !shown?.get(portId)?.has(sessionId)) return
      const state = stateOf(portId)
      if (inBot) state.bot = true
      state.on.add(sessionId)
    },
    syncSessions(portId, next, focused, opened) {
      const state = stateOf(portId)
      const wasOff = !!state.off
      const wasWoke = !!state.woke
      state.off = focused === false
      if (state.off && state.bot) state.bot = false
      state.woke = !state.off && next.size === 0 && (wasOff || wasWoke)
      if (next.size === 0 || focused !== undefined || opened !== undefined) {
        state.modern = focused !== undefined || opened !== undefined
      }
      for (const id of state.on) {
        if (!next.has(id)) state.on.delete(id)
      }
      return !state.off && next.size > 0 && (wasOff || wasWoke)
    },
    canReadSession(portId, sessionId, options) {
      const state = stateOf(portId)
      if (state.off) return false
      const direct = options?.direct ?? false
      const entering = options?.entering ?? true
      const markActive = options?.markActive ?? false
      const viaBot = entering && !!(state.bot ?? !state.modern) && isInShownBot(portId, sessionId)
      const eligible =
        isLocal(portId) || direct || (!markActive && state.on.has(sessionId)) || viaBot
      if (eligible && markActive) state.on.add(sessionId)
      return eligible
    },
    showBot(portId, open, sameBot, chatSessionId) {
      const state = stateOf(portId)
      const woke = !!state.woke
      state.woke = false
      if (state.off) {
        state.bot = false
        return false
      }
      const hasActiveChat = !!(chatSessionId && state.on.has(chatSessionId))
      const modernActive = !!(state.bot && sameBot) || hasActiveChat
      state.bot =
        isLocal(portId) || open || woke || (state.modern ? modernActive : state.bot !== false)
      return state.bot
    },
    isBotInFront(portId) {
      const state = ports.get(portId)
      if (state?.off) return false
      return isLocal(portId) || (!deps.hasLocalPort?.() && !!(state?.bot ?? !state?.modern))
    },
  }
}
