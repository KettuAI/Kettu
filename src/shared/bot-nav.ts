// Pure navigation helpers for resolving host-scoped Bot view targets and unavailable-Bot states.

import type { BotSessionRef } from './bots'
import { hostOfScopedBotId, rawBotIdFromKey, scopedBotIdForHost } from './bot-sidebar-dedupe'

export interface ResolveBotSessionTargetInput {
  bot: Pick<BotSessionRef, 'botId'> & {
    requestId?: string | null
    homeHostId?: string | null
  }
  /** Host where the session itself lives (`null` for this computer). */
  sessionHostId: string | null
  /** Authoritative host-scoped `request.botId` from the Bot store when the request is known. */
  requestBotId?: string | null
  /** Learned home host ID of `bot.requestId` when known. */
  requestHostId?: string | null
  /** Whether a given host ID is a known paired remote host on this client. */
  isKnownRemoteHost?: (hostId: string) => boolean
}

/**
 * Resolves the renderer-scoped Bot ID (`kettu-host:<hostId>:<rawId>` for remote Bots, bare
 * `<rawId>` for local Bots) that a session's Bot breadcrumb or work bar should navigate to.
 * Never drops the remote host prefix for a remote session whose Bot lives on that host.
 */
export function resolveBotSessionTargetId(input: ResolveBotSessionTargetInput): string {
  const { bot, sessionHostId, requestBotId, requestHostId, isKnownRemoteHost } = input
  const rawId = rawBotIdFromKey(bot.botId)
  if (requestBotId && rawBotIdFromKey(requestBotId) === rawId) {
    return requestBotId
  }
  const existingHost = hostOfScopedBotId(bot.botId)
  if (existingHost !== null) {
    if (requestHostId && requestHostId !== existingHost) {
      return scopedBotIdForHost(requestHostId, rawId)
    }
    return bot.botId
  }
  if (requestHostId) {
    return scopedBotIdForHost(requestHostId, rawId)
  }
  if (sessionHostId !== null) {
    if (bot.homeHostId === undefined || bot.homeHostId === null) {
      return scopedBotIdForHost(sessionHostId, rawId)
    }
    if (isKnownRemoteHost?.(bot.homeHostId)) {
      return scopedBotIdForHost(bot.homeHostId, rawId)
    }
  }
  return bot.botId
}

export type BotUnavailableKind = 'loading' | 'offline' | 'unavailable'

export interface BotUnavailableStateInput {
  /** Home host ID of the target Bot (`null` for local / unknown bare ID). */
  hostId: string | null
  /** Whether that remote host is currently offline / away. */
  hostOffline: boolean
  /** Whether the target host's Bot list is still loading. */
  hostLoading: boolean
  /** Whether the local Bot list has completed its initial load. */
  botsLoaded: boolean
}

/**
 * Classifies why a navigated Bot view currently has no resolved `BotView` so the workbench renders
 * a calm loading / offline / temporarily-unavailable state instead of the "New Bot" onboarding page.
 */
export function resolveBotUnavailableKind(input: BotUnavailableStateInput): BotUnavailableKind {
  if (input.hostId !== null && input.hostOffline) return 'offline'
  if (input.hostId !== null ? input.hostLoading : !input.botsLoaded) return 'loading'
  return 'unavailable'
}
