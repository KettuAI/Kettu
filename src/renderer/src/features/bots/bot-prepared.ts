// Prepared session lifecycle for blank Bot chats (main chat before turn 1 and `+ New chat`
// sibling drafts), keeping slow-starting agents warm in the background while staying strictly
// isolated from New session's `prepared.ts` slot.

import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChatStart, BotGrantLevel } from '@shared/bots'
import type { AgentId } from '@shared/thread'
import { errorCode, errorMessage, hostAt } from '@renderer/lib/host'
import { loadBotCommands, receiveBotPreparedCommands } from '@renderer/stores/bot-commands'

export interface BotPrepareTarget {
  /** The home host of the Bot, null for this computer. */
  hostId: string | null
  /** Scoped Bot ID (`bot.id`). */
  botId: string
  /** Chat ID (`shownChat.id`) when targeting a specific blank chat, or null for default main. */
  chatId: string | null
  agentId: AgentId
  model: string | null
  effort: string | null
  serviceTier?: string | null
  mode: string | null
  /** Effective chat grant level so level changes re-prepare cleanly. */
  level: BotGrantLevel
}

export interface BotPreparedState {
  token: number
  key: string
  scopeKey: string
  hostId: string | null
  botId: string
  agentId: AgentId
  preparedId: string | null
  opening: boolean
  error: string | null
}

interface BotPreparedStore {
  prepared: BotPreparedState | null
}

export const useBotPreparedStore = create<BotPreparedStore>()(() => ({ prepared: null }))

// Same leave and idle cleanup windows as New session's prepared lifecycle.
const LEFT_MS = 60_000
const IDLE_MS = 30 * 60_000
// Quick switches between Bots or agents open one session, for the last of them.
const SWITCH_MS = 200

let target: BotPrepareTarget | null = null
let shownCount = 0
let idle = false
let leftTimer: ReturnType<typeof setTimeout> | null = null
let idleTimer: ReturnType<typeof setTimeout> | null = null
let prepareToken = 0
// Opens the session a switch holds back; null when none is held back.
let openHeld: (() => void) | null = null
// Sessions discarded intentionally so their removal event does not trigger a re-prepare.
const discarded = new Set<string>()
// Older paired hosts that do not implement `bots.prepareChat`, cleared on reconnect/restart.
const unsupportedHosts = new Set<string>()
// Tokens of in-flight prepares claimed by an active send so late replies never race discard against adopt.
const claimedInFlight = new Map<
  number,
  { hostId: string | null; botId: string; settledSessionId: string | null; settled: boolean }
>()
const activeClaimByBot = new Map<string, number>()

const hostKeyOf = (hostId: string | null): string => hostId ?? ''
const botScopeOf = (hostId: string | null, botId: string): string =>
  `${hostKeyOf(hostId)}\0${botId}`

const keyOf = (t: BotPrepareTarget): string =>
  JSON.stringify([
    t.hostId,
    t.botId,
    t.chatId,
    t.agentId,
    t.model,
    t.effort,
    t.serviceTier ?? null,
    t.mode,
    t.level,
  ])

const scopeKeyOf = (t: Pick<BotPrepareTarget, 'hostId' | 'botId' | 'agentId'>): string =>
  JSON.stringify([t.hostId, t.botId, t.agentId])

function setPrepared(next: BotPreparedState | null): void {
  useBotPreparedStore.setState({ prepared: next })
}

function discardOnHost(hostId: string | null, botId: string, preparedId?: string): void {
  if (preparedId) discarded.add(preparedId)
  if (unsupportedHosts.has(hostKeyOf(hostId))) return
  hostAt(hostId, 'bots.discardPrepared', {
    botId,
    ...(preparedId !== undefined ? { preparedId } : {}),
  }).catch((error: unknown) => {
    const code = errorCode(error)
    if (code === 'unknown_method' || code === 'unsupported') {
      unsupportedHosts.add(hostKeyOf(hostId))
      return
    }
    console.warn(`Could not discard the prepared Bot session: ${errorMessage(error)}`)
  })
}

function startPayloadOf(t: BotPrepareTarget): BotChatStart {
  return {
    agentId: t.agentId,
    model: t.model,
    effort: t.effort,
    ...(t.serviceTier ? { serviceTier: t.serviceTier } : {}),
    ...(t.mode !== null ? { mode: t.mode } : {}),
  }
}

/**
 * Sets the active blank Bot chat target to pre-warm. Switching host, Bot, or agent discards the
 * previous prepared session immediately, and opens the next once no other switch follows or the
 * user types or sends; switching model/effort/mode/chat on the same Bot and agent reuses the
 * warmed session in place without cold restart.
 */
export function prepareBotChatFor(next: BotPrepareTarget | null): void {
  const current = useBotPreparedStore.getState().prepared
  target = next
  if (!next) {
    if (current) discardBotPrepared()
    return
  }
  const switched = current?.scopeKey !== scopeKeyOf(next)
  if (current && switched) discardBotPrepared()
  if (!switched || unsupportedHosts.has(hostKeyOf(next.hostId))) {
    void prepareBotChat(next)
    return
  }
  const token = startOpening(next)
  const open = (): void => {
    clearTimeout(timer)
    if (openHeld === open) openHeld = null
    if (token === prepareToken) void openPrepared(next, token, false)
  }
  const timer = setTimeout(open, SWITCH_MS)
  openHeld = open
}

/** Opens or reuses the prepared Bot blank-chat session on `t.hostId`. */
export async function prepareBotChat(t: BotPrepareTarget, replace = false): Promise<void> {
  const current = useBotPreparedStore.getState().prepared
  if (!replace && current?.key === keyOf(t) && (current.opening || current.preparedId !== null)) {
    return
  }
  if (unsupportedHosts.has(hostKeyOf(t.hostId))) {
    void loadBotCommands(t.hostId, t.botId, t.agentId, t.model)
    return
  }
  await openPrepared(t, startOpening(t), replace)
}

/** Shows the session as opening, and gives the token that says it is still the one wanted. */
function startOpening(t: BotPrepareTarget): number {
  const scopeKey = scopeKeyOf(t)
  const current = useBotPreparedStore.getState().prepared
  const token = ++prepareToken
  setPrepared({
    token,
    key: keyOf(t),
    scopeKey,
    hostId: t.hostId,
    botId: t.botId,
    agentId: t.agentId,
    preparedId: current?.scopeKey === scopeKey ? current.preparedId : null,
    opening: true,
    error: null,
  })
  return token
}

async function openPrepared(t: BotPrepareTarget, token: number, replace: boolean): Promise<void> {
  const key = keyOf(t)
  const scopeKey = scopeKeyOf(t)
  try {
    const result = await hostAt(t.hostId, 'bots.prepareChat', {
      botId: t.botId,
      ...(t.chatId !== null ? { chatId: t.chatId } : {}),
      start: startPayloadOf(t),
      ...(replace ? { replace: true } : {}),
    })
    const { preparedId, commands } = result
    const claimed = claimedInFlight.get(token)
    if (claimed) {
      claimedInFlight.delete(token)
      const botScope = botScopeOf(t.hostId, t.botId)
      if (activeClaimByBot.get(botScope) === token) activeClaimByBot.delete(botScope)
      // If the send already finished with a different sessionId, discard this un-adopted preparedId.
      // If the send is still running, let the host adopt or discard it cleanly without racing.
      if (preparedId !== null && claimed.settled && claimed.settledSessionId !== preparedId) {
        discardOnHost(t.hostId, t.botId, preparedId)
      }
      return
    }
    if (preparedId === null) {
      const now = useBotPreparedStore.getState().prepared
      if (token === prepareToken && now?.key === key) {
        setPrepared(null)
      }
      return
    }
    if (token !== prepareToken || useBotPreparedStore.getState().prepared?.key !== key) {
      discardOnHost(t.hostId, t.botId, preparedId)
      return
    }
    setPrepared({
      token,
      key,
      scopeKey,
      hostId: t.hostId,
      botId: t.botId,
      agentId: t.agentId,
      preparedId,
      opening: false,
      error: null,
    })
    if (commands && commands.length > 0) {
      receiveBotPreparedCommands(t.hostId, t.botId, t.agentId, commands)
    } else {
      void loadBotCommands(t.hostId, t.botId, t.agentId, t.model)
    }
  } catch (error) {
    claimedInFlight.delete(token)
    const botScope = botScopeOf(t.hostId, t.botId)
    if (activeClaimByBot.get(botScope) === token) activeClaimByBot.delete(botScope)
    const code = errorCode(error)
    if (code === 'unknown_method' || code === 'unsupported') {
      unsupportedHosts.add(hostKeyOf(t.hostId))
    }
    const now = useBotPreparedStore.getState().prepared
    if (token !== prepareToken || now?.key !== key) return
    setPrepared({ ...now, opening: false, error: errorMessage(error) })
    if (code !== 'host_offline' && code !== 'host_restarted') {
      void loadBotCommands(t.hostId, t.botId, t.agentId, t.model)
    }
  }
}

/** Discards the window's active Bot prepared session (ready or in-flight). */
export function discardBotPrepared(): void {
  prepareToken += 1
  const current = useBotPreparedStore.getState().prepared
  setPrepared(null)
  if (current) {
    discardOnHost(current.hostId, current.botId, current.preparedId ?? undefined)
  }
}

/**
 * Releases the renderer's handle right before `bots.sendMain` / `bots.sendChat` WITHOUT
 * discarding it on the host, so the host adopts the ready or in-flight prepared session.
 */
export function claimBotPreparedForSend(hostId: string | null, botId: string): string | null {
  openHeld?.()
  const current = useBotPreparedStore.getState().prepared
  if (!current || current.hostId !== hostId || current.botId !== botId) return null
  const preparedId = current.preparedId
  if (preparedId === null && current.opening) {
    const botScope = botScopeOf(hostId, botId)
    claimedInFlight.set(current.token, {
      hostId,
      botId,
      settledSessionId: null,
      settled: false,
    })
    activeClaimByBot.set(botScope, current.token)
  }
  prepareToken += 1
  setPrepared(null)
  return preparedId
}

/**
 * Cleans up any un-adopted Bot prepared handle after `bots.sendMain` / `bots.sendChat` completes.
 * If the send fell back to a fresh session instead of adopting `expectedPreparedId`, discards the
 * leftover prepared session so no idle agent process leaks.
 */
export function botChatSessionStarted(
  hostId: string | null,
  botId: string,
  sessionId: string,
  expectedPreparedId?: string | null,
): void {
  const botScope = botScopeOf(hostId, botId)
  const claimedToken = activeClaimByBot.get(botScope)
  if (claimedToken !== undefined) {
    const claimed = claimedInFlight.get(claimedToken)
    if (claimed) {
      claimed.settled = true
      claimed.settledSessionId = sessionId
    }
    activeClaimByBot.delete(botScope)
  }
  if (expectedPreparedId && expectedPreparedId !== sessionId) {
    discardOnHost(hostId, botId, expectedPreparedId)
  }
  const current = useBotPreparedStore.getState().prepared
  if (!current || current.hostId !== hostId || current.botId !== botId) return
  if (
    expectedPreparedId !== undefined &&
    current.preparedId !== sessionId &&
    (expectedPreparedId === null || current.preparedId !== expectedPreparedId)
  ) {
    return
  }
  prepareToken += 1
  setPrepared(null)
  if (current.preparedId && current.preparedId !== sessionId) {
    discardOnHost(hostId, botId, current.preparedId)
  }
}

/** Receives a Bot prepared session summary event routed exclusively from `bootstrap.ts`. */
export function receiveBotPrepared(summary: SessionSummary, hostId: string | null): void {
  if (summary.origin !== 'bot_main' && summary.bot === null) return
  if (summary.status !== 'ready') return
  const botId = summary.bot?.botId
  if (!botId) return
  const commands = summary.prepared?.commands
  if (commands && commands.length > 0) {
    receiveBotPreparedCommands(hostId, botId, summary.agentId, commands)
  }
  const current = useBotPreparedStore.getState().prepared
  if (!current || current.hostId !== hostId || current.botId !== botId) return
  if (current.agentId !== summary.agentId) return
  const opening = current.preparedId === summary.id ? current.opening : false
  setPrepared({ ...current, preparedId: summary.id, opening, error: null })
}

/** Handles `session.removed` for a Bot prepared session (re-warms if still in front and active). */
export function botPreparedRemoved(sessionId: string): boolean {
  if (discarded.delete(sessionId)) return true
  const current = useBotPreparedStore.getState().prepared
  if (current?.preparedId !== sessionId) return false
  prepareToken += 1
  setPrepared(null)
  if (shownCount > 0 && target && !idle) void prepareBotChat(target)
  return true
}

/** Marks a blank Bot composer as visible in front; cancels any pending leave-discard timer. */
export function enterBotEmptyComposer(): void {
  shownCount += 1
  if (leftTimer) {
    clearTimeout(leftTimer)
    leftTimer = null
  }
  noteBotPreparedActivity(true)
}

/** Marks a blank Bot composer as unmounted; discards after `LEFT_MS` once none remain visible. */
export function leaveBotEmptyComposer(): void {
  shownCount = Math.max(0, shownCount - 1)
  if (shownCount > 0) return
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  if (leftTimer) clearTimeout(leftTimer)
  leftTimer = setTimeout(() => {
    leftTimer = null
    if (shownCount === 0) discardBotPrepared()
  }, LEFT_MS)
}

/**
 * Typing, focusing, or picking options restarts the idle timer and re-warms an idle composer.
 * Typing also opens a session held back for switches; focus and picks (`looksOnly`) come with them.
 */
export function noteBotPreparedActivity(looksOnly = false): void {
  if (shownCount === 0) return
  if (!looksOnly) openHeld?.()
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    idleTimer = null
    idle = true
    discardBotPrepared()
  }, IDLE_MS)
  if (idle) {
    idle = false
    if (target) void prepareBotChat(target)
  }
}

/** Host restarted or reconnected: forget stale handles and re-warm if a blank Bot chat is visible. */
export function botPreparedHostRestarted(hostId: string | null = null): void {
  unsupportedHosts.delete(hostKeyOf(hostId))
  const current = useBotPreparedStore.getState().prepared
  if ((target?.hostId ?? null) !== hostId && (current?.hostId ?? null) !== hostId) return
  prepareToken += 1
  setPrepared(null)
  discarded.clear()
  if (shownCount > 0 && target && target.hostId === hostId && !idle) {
    void prepareBotChat(target)
  }
}

/** Clears cached Bot prepared state for a disconnected or forgotten remote host. */
export function forgetHostBotPrepared(hostId: string): void {
  unsupportedHosts.delete(hostKeyOf(hostId))
  const current = useBotPreparedStore.getState().prepared
  if (current?.hostId === hostId) {
    prepareToken += 1
    setPrepared(null)
  }
  if (target?.hostId === hostId) {
    target = null
  }
}

/** Selector hook reporting whether a blank Bot composer's prepared session is currently opening. */
export function useBotPreparedOpening(
  hostId: string | null,
  botId: string,
  agentId: AgentId,
): boolean {
  return useBotPreparedStore((s) => {
    const p = s.prepared
    return Boolean(
      p &&
      p.hostId === hostId &&
      p.botId === botId &&
      p.agentId === agentId &&
      p.opening &&
      p.preparedId === null &&
      p.error === null,
    )
  })
}

/** Resets all module-level timers and state for unit tests. */
export function resetBotPreparedForTests(): void {
  if (leftTimer) clearTimeout(leftTimer)
  if (idleTimer) clearTimeout(idleTimer)
  leftTimer = null
  idleTimer = null
  openHeld = null
  target = null
  shownCount = 0
  idle = false
  prepareToken = 0
  discarded.clear()
  unsupportedHosts.clear()
  claimedInFlight.clear()
  activeClaimByBot.clear()
  useBotPreparedStore.setState({ prepared: null })
}
