// Host RPC handlers for session send methods with optional atomic unarchive.

import type { HostParams } from '@shared/agent-host'
import type { PortDevice } from '@shared/remote/device'
import type { AgentId, FromDevice, UserContent } from '@shared/thread'
import type { SessionManager } from '../sessions'

export interface SessionSendRpcDeps {
  sessions: SessionManager
  shareSurfaces(sessionId: string, content: readonly UserContent[]): void
  runUserSend<T>(sessionId: string, fn: () => Promise<T>): Promise<T>
  fromDevice(device: PortDevice | null): FromDevice | undefined
  isCommentBatchStopped(batchId: string): boolean
  noteAgentUsed(agentId: AgentId): void
}

export function runSessionPromptRpc(
  deps: SessionSendRpcDeps,
  { sessionId, content, language, requestId, unarchive }: HostParams<'sessions.prompt'>,
  { portId, device }: { portId: string; device: PortDevice | null },
): Promise<void> {
  const { sessions } = deps
  sessions.assertUserWritable(sessionId)
  deps.shareSurfaces(sessionId, content)
  sessions.dropUnreadMark(sessionId)
  const send = () =>
    sessions.sendWithOptionalUnarchive(sessionId, unarchive, () =>
      sessions.prompt(sessionId, content, portId, deps.fromDevice(device), language),
    )
  return sessions.sends.onceVoid(sessionId, requestId, () => deps.runUserSend(sessionId, send))
}

export function runSessionSendRpc(
  deps: SessionSendRpcDeps,
  { sessionId, content, language, requestId, unarchive }: HostParams<'sessions.send'>,
  { portId, device }: { portId: string; device: PortDevice | null },
): Promise<{ itemId: string | null }> {
  const { sessions } = deps
  sessions.assertUserWritable(sessionId)
  deps.shareSurfaces(sessionId, content)
  sessions.dropUnreadMark(sessionId)
  const queueOptions =
    language !== undefined || requestId !== undefined
      ? {
          ...(language !== undefined ? { language } : {}),
          ...(requestId !== undefined ? { requestId } : {}),
        }
      : undefined
  return deps.runUserSend(sessionId, () =>
    sessions.sendWithOptionalUnarchive(sessionId, unarchive, () =>
      sessions.queue(sessionId, content, portId, deps.fromDevice(device), undefined, queueOptions),
    ),
  )
}

export function runSessionQueueRpc(
  deps: SessionSendRpcDeps,
  {
    sessionId,
    content,
    comments,
    commentBatch,
    language,
    requestId,
    unarchive,
  }: HostParams<'sessions.queue'>,
  { portId, device }: { portId: string; device: PortDevice | null },
): Promise<{ itemId: string | null }> {
  const { sessions } = deps
  sessions.assertUserWritable(sessionId)
  deps.shareSurfaces(sessionId, content)
  const queueOptions =
    language !== undefined || requestId !== undefined || commentBatch !== undefined
      ? {
          ...(language !== undefined ? { language } : {}),
          ...(requestId !== undefined ? { requestId } : {}),
          ...(commentBatch !== undefined ? { commentBatch } : {}),
        }
      : undefined
  sessions.dropUnreadMark(sessionId)
  return deps.runUserSend(sessionId, () => {
    if (commentBatch && deps.isCommentBatchStopped(commentBatch.batchId)) {
      return Promise.resolve({ itemId: null })
    }
    return sessions.sendWithOptionalUnarchive(sessionId, unarchive, () =>
      sessions.queue(sessionId, content, portId, deps.fromDevice(device), comments, queueOptions),
    )
  })
}

export async function runSessionSwitchAgentRpc(
  deps: SessionSendRpcDeps,
  { requestId, unarchive, ...params }: HostParams<'sessions.switchAgent'>,
  { portId, device }: { portId: string; device: PortDevice | null },
): Promise<void> {
  const { sessions } = deps
  sessions.assertUserWritable(params.sessionId)
  deps.shareSurfaces(params.sessionId, params.content)
  const send = () =>
    sessions.sendWithOptionalUnarchive(
      params.sessionId,
      unarchive,
      () => sessions.switchAgent(params, portId, deps.fromDevice(device)),
      { skipAgentEnabledCheck: true },
    )
  await sessions.sends.onceVoid(params.sessionId, requestId, () =>
    deps.runUserSend(params.sessionId, send),
  )
  if (sessions.isOwnSession(params.sessionId)) deps.noteAgentUsed(params.agentId)
}
