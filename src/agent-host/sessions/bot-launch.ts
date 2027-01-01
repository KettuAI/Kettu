// What a Bot's main chat is prepared and started with.

import type { Bot, BotGrantLevel } from '@shared/bots'
import type { ProviderPins } from './provider-pins'
import type { ConfigOption } from '@shared/thread'

/** Input shared by `prepareBotMainSession` and `createBotMainSession`. */
export interface BotMainSessionPrepareParams {
  bot: Bot
  workspaceDir: string
  workspaceScoped: boolean
  /** Bot chat id (`BotChat.id`) so initial `<kettu-bot-context>` resolves before `chat.sessionId` binds. */
  chatId?: string
  level?: BotGrantLevel
  inheritAgentMode?: boolean
  mode?: string | null
  serviceTier?: string | null
  outside?: true
  autoTitle?: boolean
}

/** Resolved launch parameters for a Bot main/sibling chat, shared by prepare and create/adopt. */
export interface BotMainLaunchPlan {
  effectiveLevel: BotGrantLevel
  explicitMode: string | null
  initialNativeMode: string | null
  autoTitle: boolean
  resolvedProvider: ReturnType<ProviderPins['resolveInitialProvider']>
  startValues: Record<string, string | boolean>
  explicitStartCategories: Set<ConfigOption['category']>
  skipRememberKeys: Set<string>
  startsFullAccess: boolean
  key: string
}
