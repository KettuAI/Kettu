// Shared contracts for discovering Bots and routing agent handoffs (`list_bots` / `handoff_to_bot`)
// across paired online hosts while preserving existing grant, privacy, and approval-card boundaries.

import type {
  BotCheckFolderResult,
  BotGrantLevel,
  BotHostTarget,
  BotRequestStatus,
  BotView,
  BotWorkOrigin,
} from './bots'
import type { BotHandoffPayload } from './bot-handoff'
import type { Platform } from './platform'

/** Snapshot of Bots hosted on one paired remote host, returned by `list_remote_bots`. */
export interface RemoteHostBots {
  hostId: string
  hostName: string
  platform: Platform
  online: boolean
  bots: BotView[]
}

/** One file a handed-off Bot saved for the caller. */
export interface RemoteHandoffFile {
  name: string
  path: string
  bytes: number
}

/** Parameters sent from a caller's host to a paired target Bot's Home Host via `bots.agentHandoff`. */
export interface RemoteAgentHandoffParams {
  botId: string
  sourceSessionId: string
  sourceHostId: string
  sourceHostName?: string
  text: string
  contextSummary?: string
  title?: string
  mode?: string
  callerLevel: BotGrantLevel
  origin: BotWorkOrigin
  chain: string[]
  fromBotId: string | null
  fromBotName?: string
  fromBotHandle?: string
  senderLabel?: string
  allowedByOwner?: true
  requestId?: string
}

/** Acknowledgement returned by `bots.agentHandoff` once the remote Bot accepts the job. */
export interface RemoteAgentHandoffStarted {
  handoffId: string
  botId: string
  botName: string
  botHandle: string
  botSessionId: string | null
  requestId?: string
  status?: BotRequestStatus
}

/** Live or settled outcome returned by `bots.agentHandoffResult`. */
export interface RemoteAgentHandoffResult {
  found: boolean
  status: 'running' | 'completed' | 'failed'
  botSessionId?: string | null
  requestId?: string
  summary?: string | null
  endedAt?: number
  files?: RemoteHandoffFile[]
}

/** Parameters sent to `bots.agentHandoffFollowUp` to follow up on an active remote handoff. */
export interface RemoteAgentHandoffFollowUpParams {
  handoffId: string
  sourceSessionId: string
  text: import('./host-dispatch').ToolMessage
  now?: boolean
}

/** Delivery outcome returned by `bots.agentHandoffFollowUp`. */
export interface RemoteAgentHandoffFollowUpResult {
  delivered: 'sent' | 'steered' | 'interrupted' | 'queued'
  reason?: string
  arrived?: true
}

/** Event payload emitted by the target Bot's host when a remote agent handoff settles. */
export interface RemoteAgentHandoffSettledEvent {
  handoffId: string
  botId: string
  botName: string
  botHandle: string
  status: 'completed' | 'failed'
  summary: string | null
  endedAt: number
  files?: RemoteHandoffFile[]
}

export const BOT_REMOTE_HANDOFF_METHODS = [
  'bots.listTargets',
  'bots.checkFolder',
  'bots.handoff',
  'bots.agentHandoff',
  'bots.agentHandoffResult',
  'bots.agentHandoffFollowUp',
] as const

export interface BotRemoteHandoffContract {
  'bots.listTargets': {
    params: { botId?: string; force?: boolean } | void
    result: { targets: BotHostTarget[] }
  }
  /** Validates a local or remote extra folder path for safety and existence without adding it to sidebar projects. */
  'bots.checkFolder': {
    params: { hostId: string | null; path: string }
    result: BotCheckFolderResult
  }
  'bots.handoff': {
    params: BotHandoffPayload & { requestId?: string }
    result: { botSessionId: string; entryId: string }
  }
  'bots.agentHandoff': {
    params: RemoteAgentHandoffParams
    result: RemoteAgentHandoffStarted
  }
  'bots.agentHandoffResult': {
    params: { handoffId: string }
    result: RemoteAgentHandoffResult
  }
  'bots.agentHandoffFollowUp': {
    params: RemoteAgentHandoffFollowUpParams
    result: RemoteAgentHandoffFollowUpResult
  }
}

export type BotRemoteHandoffEvent = {
  type: 'bot.handoffSettled'
} & RemoteAgentHandoffSettledEvent
