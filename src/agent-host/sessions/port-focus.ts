export interface PortFocusDeps {
  portDevice?(portId: string): unknown
  hasLocalPort?(): boolean
  showingPorts?(sessionId: string): readonly string[]
}

interface PortState {
  off?: boolean
  modern?: boolean
  bot?: boolean
  botId?: string
  blurredBotId?: string
  wokeBotId?: string
  epochs: Map<string, number>
  on: Set<string>
}

export interface PortFocus {
  isFocused(portId: string): boolean
  delete(portId: string): void
  clearBot(portId: string): void
  captureEpoch(portId: string | null | undefined, sessionId: string): number
  activateSession(
    portId: string | null | undefined,
    sessionId: string,
    expectedEpoch?: number,
  ): number | undefined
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
  showBot(
    portId: string,
    open: boolean,
    sameBot: boolean,
    chatSessionId?: string | null,
    botId?: string,
  ): boolean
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
  let nextEpoch = 0
  const stateOf = (portId: string): PortState => {
    let state = ports.get(portId)
    if (!state) {
      state = { epochs: new Map(), on: new Set() }
      ports.set(portId, state)
    }
    return state
  }
  const isLocal = (portId: string): boolean => !deps.portDevice?.(portId)
  const isInShownBot = (portId: string, sessionId: string): boolean =>
    !!deps.showingPorts?.(sessionId)?.includes(portId)
  const pruneEpochs = (
    portId: string,
    state: PortState,
    shownNow: ReadonlySet<string> | undefined,
    keepPassiveBot = false,
  ): void => {
    for (const id of state.epochs.keys()) {
      const keptInBot = (state.bot || keepPassiveBot) && isInShownBot(portId, id)
      if (!shownNow?.has(id) && !keptInBot) {
        state.epochs.delete(id)
      }
    }
  }

  return {
    isFocused: (portId) => !ports.get(portId)?.off,
    delete: (portId) => {
      ports.delete(portId)
    },
    clearBot(portId) {
      const state = ports.get(portId)
      if (!state) return
      state.bot = undefined
      state.botId = undefined
      state.wokeBotId = undefined
      if (!state.off) state.blurredBotId = undefined
      for (const id of state.on) {
        if (!shown?.get(portId)?.has(id)) state.on.delete(id)
      }
      pruneEpochs(portId, state, shown?.get(portId), false)
    },
    captureEpoch(portId, sessionId) {
      if (!portId || ports.get(portId)?.off) return 0
      if (!isInShownBot(portId, sessionId) && !shown?.get(portId)?.has(sessionId)) return 0
      const state = stateOf(portId)
      let epoch = state.epochs.get(sessionId)
      if (epoch === undefined) {
        epoch = ++nextEpoch
        state.epochs.set(sessionId, epoch)
      }
      return epoch
    },
    activateSession(portId, sessionId, expectedEpoch) {
      if (!portId) return undefined
      const current = ports.get(portId)
      if (current?.off) return undefined
      const inBot = isInShownBot(portId, sessionId)
      if (!inBot && !shown?.get(portId)?.has(sessionId)) {
        current?.epochs.delete(sessionId)
        return undefined
      }
      if (expectedEpoch !== undefined) {
        if (!current || current.epochs.get(sessionId) !== expectedEpoch) return undefined
        if (inBot) current.bot = true
        current.on.add(sessionId)
        return expectedEpoch
      }
      const state = current ?? stateOf(portId)
      if (inBot) state.bot = true
      state.on.add(sessionId)
      let epoch = state.epochs.get(sessionId)
      if (epoch === undefined) {
        epoch = ++nextEpoch
        state.epochs.set(sessionId, epoch)
      }
      return epoch
    },
    syncSessions(portId, next, focused, opened) {
      const state = stateOf(portId)
      const wasOff = !!state.off
      state.off = focused === false
      if (state.off) {
        if (!wasOff) state.blurredBotId = state.bot ? (state.botId ?? '') : undefined
        if (state.bot) state.bot = false
        state.wokeBotId = undefined
        state.epochs.clear()
      } else if (next.size > 0) {
        state.blurredBotId = undefined
        state.wokeBotId = undefined
      } else if (wasOff && state.blurredBotId !== undefined) {
        state.wokeBotId = state.blurredBotId
        state.blurredBotId = undefined
      }
      if (next.size === 0 || focused !== undefined || opened !== undefined) {
        state.modern = focused !== undefined || opened !== undefined
      }
      for (const id of state.on) {
        if (!next.has(id)) state.on.delete(id)
      }
      if (!state.off) pruneEpochs(portId, state, next, true)
      return !state.off && next.size > 0 && wasOff
    },
    canReadSession(portId, sessionId, options) {
      const state = ports.get(portId)
      if (state?.off) return false
      const direct = options?.direct ?? false
      const entering = options?.entering ?? true
      const markActive = options?.markActive ?? false
      const inBot = isInShownBot(portId, sessionId)
      const viaBot = entering && !!(state?.bot ?? !state?.modern) && inBot
      const eligible =
        isLocal(portId) || direct || (!markActive && !!state?.on.has(sessionId)) || viaBot
      if (eligible && markActive) {
        const target = state ?? stateOf(portId)
        target.on.add(sessionId)
        if (inBot) target.bot = true
      }
      return eligible
    },
    showBot(portId, open, sameBot, chatSessionId, botId) {
      const state = stateOf(portId)
      const wokeId = state.wokeBotId
      state.wokeBotId = undefined
      if (botId !== undefined) state.botId = botId
      if (state.off) {
        state.bot = false
        state.epochs.clear()
        return false
      }
      const woke = wokeId !== undefined && (wokeId === '' || !botId || wokeId === botId)
      const hasActiveChat = !!(chatSessionId && state.on.has(chatSessionId))
      const modernActive = !!(state.bot && sameBot) || hasActiveChat
      state.bot =
        isLocal(portId) ||
        open ||
        woke ||
        (state.modern ? modernActive : !sameBot || state.bot !== false)
      pruneEpochs(portId, state, shown?.get(portId), false)
      return state.bot
    },
    isBotInFront(portId) {
      const state = ports.get(portId)
      if (state?.off) return false
      return isLocal(portId) || (!deps.hasLocalPort?.() && !!(state?.bot ?? !state?.modern))
    },
  }
}
