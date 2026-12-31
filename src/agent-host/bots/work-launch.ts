import { isTrustedBotWorkSource } from '@shared/bot-grants'
import {
  botDefaultWorkVisibility,
  type Bot,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
  type BotSessionRef,
} from '@shared/bots'
import type { ToolMessage } from '@shared/host-dispatch'
import type { BotSessionBridge } from './manager-deps'

export function workBotRef(bot: Bot, request: BotRequest, fromOutside: boolean): BotSessionRef {
  const source = request.source.kind
  return {
    botId: bot.id,
    role: 'work',
    requestId: request.id,
    homeHostId: null,
    botName: bot.name,
    botHandle: bot.handle,
    sourceKind: fromOutside && isTrustedBotWorkSource(source) ? 'channel' : source,
    visibility: request.workspace
      ? 'bot_private'
      : (request.visibility ?? botDefaultWorkVisibility(bot)),
  }
}

export function workLaunchParams(
  request: BotRequest,
  bot: BotSessionRef,
  prompt: ToolMessage,
  mode: string | null,
  currentBranch: boolean,
) {
  return {
    projectPath: request.projectPath,
    agentId: request.agentId,
    model: request.model,
    ...(request.effort ? { effort: request.effort } : {}),
    prompt,
    title: request.title,
    ...(mode ? { mode } : {}),
    ...(request.role ? { role: request.role } : {}),
    worktree: request.worktree,
    ...(currentBranch ? { currentBranch: true as const } : {}),
    ...(request.repositories?.length ? { repositories: request.repositories } : {}),
    ...(request.baseBranch ? { baseBranch: request.baseBranch } : {}),
    bot,
  }
}

/** Stop the late session by its returned ID, never by the request's replacement ID. */
export async function discardLateSession(
  sessions: BotSessionBridge,
  remote: (call: BotRemoteCall) => Promise<BotRemoteAnswer>,
  hostId: string | null,
  sessionId: string,
): Promise<void> {
  if (hostId !== null) {
    await remote({ kind: 'stop_session', hostId, sessionId })
    const result = await remote({ kind: 'delete_session', hostId, sessionId })
    if (!result.ok) throw new Error(result.message)
    return
  }
  await sessions.stopSession?.(sessionId).catch(() => {})
  if (sessions.deleteBotWorkSession) await sessions.deleteBotWorkSession(sessionId)
  else await sessions.deleteSession(sessionId)
}
