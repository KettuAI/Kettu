// Work a Bot runs on another computer.

import type { BotRequest } from '@shared/bots'
import { effectiveBotRequestLevel } from '@shared/bot-grants'
import type { BotReceiptJob, ToolEntry } from '@shared/thread'
import type { BotWorkPermissionReason, BotWorkPermissionSnapshot } from '../sessions/deps'
import type { ToolDelivery } from '../session-tools/types'

export function remoteToolEntryToSnapshot(
  request: BotRequest,
  entry: ToolEntry,
): BotWorkPermissionSnapshot {
  const permission = entry.permission!
  let reason: BotWorkPermissionReason
  let requiresUser: boolean
  if (permission.questions && permission.questions.length > 0) {
    reason = 'question'
    requiresUser = false
  } else if (permission.plan !== undefined) {
    reason = 'plan'
    requiresUser = false
  } else if (permission.elicitation) {
    reason = 'elicitation'
    requiresUser = true
  } else if (permission.risky || (permission.risk && permission.risk !== 'safe')) {
    reason = 'risky'
    requiresUser = true
  } else {
    reason = 'above_grant'
    requiresUser = true
  }
  return {
    workSessionId: request.sessionId!,
    botId: request.botId,
    requestId: permission.requestId,
    toolEntryId: entry.id,
    toolTitle: entry.title,
    toolKind: entry.toolKind,
    agentId: request.agentId,
    hostId: request.targetHostId,
    hostName: request.targetHostName,
    projectPath: request.projectPath,
    locations: entry.locations,
    ...(entry.rawInput !== undefined ? { rawInput: entry.rawInput } : {}),
    permission,
    reason,
    requiresUser,
    ...(permission.mcpTool ? { mcpTool: permission.mcpTool } : {}),
  }
}

/** A request as a row of the receipt in the chat that handed it out. */
export function receiptJobOf(request: BotRequest): BotReceiptJob {
  const level = request.level ? effectiveBotRequestLevel(request) : undefined
  return {
    requestId: request.id,
    title: request.title,
    agentId: request.agentId,
    targetHostId: request.targetHostId,
    targetHostName: request.targetHostName,
    projectPath: request.projectPath,
    projectName: request.projectName,
    ...(request.workspace ? { workspace: true as const } : {}),
    branch: request.branch,
    ...(level ? { level } : {}),
    sessionId: request.sessionId,
    status: request.status,
    ...(request.status === 'queued' && request.waitsFor ? { waitsFor: request.waitsFor } : {}),
  }
}

/** Extracts `ToolDelivery` from a remote `send_session` bridge payload when reported. */
export function parseRemoteToolDelivery(data: unknown, urgent: boolean): ToolDelivery {
  if (data && typeof data === 'object') {
    const raw = data as { delivered?: unknown; reason?: unknown }
    if (
      raw.delivered === 'sent' ||
      raw.delivered === 'queued' ||
      raw.delivered === 'steered' ||
      raw.delivered === 'interrupted'
    ) {
      return {
        delivered: raw.delivered,
        ...(typeof raw.reason === 'string' && raw.reason.trim() !== ''
          ? { reason: raw.reason }
          : {}),
      }
    }
  }
  return urgent
    ? { delivered: 'queued', reason: 'remote host did not report delivery status' }
    : { delivered: 'queued' }
}
