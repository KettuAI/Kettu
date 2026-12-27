// Shared user-message delivery helper for session triggers outside the main composer.
// Honors staged agent/role switches and staged provider handoffs via `sessions.switchAgent`
// before clearing the staged switch, falling back to `sessions.prompt` or `sessions.queue`.

import type { RetrySwitchAgentParams } from '@shared/agent-host'
import type { CommentBatchMessage } from '@shared/artifact-comments'
import { providerHandoffTarget, resolveEffectiveProvider } from '@shared/provider-switch-policy'
import type { QueuedComments, UserContent } from '@shared/thread'
import { host, sessionHost } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { sendOnce } from '@renderer/lib/send-once'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import {
  setPendingSwitch,
  setProviderSwitch,
  useAgentSwitchStore,
} from '@renderer/stores/agent-switch'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { buildStagedOwnConfig, ownModelOptionId } from './composer/staged-own-model'

export interface StagedSwitch {
  kind: 'agent' | 'provider'
  target: RetrySwitchAgentParams
}

/**
 * Resolves any staged agent/role switch or staged provider handoff waiting on `sessionId` into
 * parameters for `sessions.switchAgent` / `sessions.retry`, or returns null if none is staged.
 */
export function stagedSwitchTarget(sessionId: string): StagedSwitch | null {
  const { pending: pendingMap, providers: providerMap } = useAgentSwitchStore.getState()
  const language = i18n.language || undefined
  const pending = pendingMap[sessionId] ?? null
  if (pending) {
    return {
      kind: 'agent',
      target: {
        agentId: pending.agentId,
        ...(Object.keys(pending.values).length > 0 ? { options: pending.values } : {}),
        ...(pending.provider !== undefined ? { provider: pending.provider } : {}),
        ...(pending.role !== undefined
          ? { role: pending.role === null ? null : pending.role.ref }
          : {}),
        ...(pending.summarize ? { summarize: true } : {}),
        ...(language ? { language } : {}),
      },
    }
  }

  const providerSwitch = providerMap[sessionId] ?? null
  if (providerSwitch?.mode !== 'handoff') return null
  const threadSession = useThreadsStore.getState().replicas[sessionId]?.state?.session
  const summary = useSessionsStore.getState().byId[sessionId]
  const agentId = threadSession?.agentId ?? summary?.agentId
  if (!agentId) return null

  const hostId = sessionHost(sessionId)
  const sessionConfig = threadSession?.config ?? []
  const ownOptions = optionsOn(useAgentOptionsStore.getState(), hostId)[agentId]
  const effectiveProvider = resolveEffectiveProvider({
    optimistic: undefined,
    pendingProvider: threadSession?.pendingProvider,
    localSwitch: providerSwitch,
    sessionProvider: threadSession?.provider ?? summary?.provider,
  })
  const stagedOwnConfig = buildStagedOwnConfig({
    providerSwitch,
    effectiveProvider,
    sessionConfig,
    ownOptions,
  })
  const target = providerHandoffTarget({
    agentId,
    providerSwitch,
    modelOptionId: ownModelOptionId({
      pickedOptionId: providerSwitch.targetModelOptionId,
      sessionConfig,
      ownOptions,
    }),
    sessionConfig: stagedOwnConfig ?? sessionConfig,
  })
  if (!target) return null
  return {
    kind: 'provider',
    target: {
      ...target,
      ...(language ? { language } : {}),
    },
  }
}

/** Clears the staged switch state corresponding to a completed `sessions.switchAgent` / retry. */
export function clearStagedSwitch(sessionId: string, kind: StagedSwitch['kind']): void {
  if (kind === 'agent') {
    setPendingSwitch(sessionId, null)
    setProviderSwitch(sessionId, null)
  } else {
    setProviderSwitch(sessionId, null)
  }
}

export interface SendSessionMessageOptions {
  sessionId: string
  content: UserContent[]
  /** RPC used when no staged agent switch or provider handoff is active. */
  method: 'prompt' | 'queue'
  /** Deduplication place label passed to `sendOnce` when `requestId` is omitted. */
  place: string
  /** Deduplication payload passed to `sendOnce` when `requestId` is omitted. */
  sent: unknown
  /** Optional extra payload forwarded only when sending via `sessions.queue`. */
  queueExtra?: {
    comments?: QueuedComments
    commentBatch?: CommentBatchMessage
  }
  /** Pre-allocated idempotency key; skips `sendOnce` wrapper when supplied. */
  requestId?: string
  /** Hook invoked immediately before dispatching the host request. */
  beforeSend?: (info: { again: boolean; switching: boolean }) => void
  /** Invoked when a timed-out send is later confirmed to have arrived on the host. */
  onArrived?: () => void
}

export interface SendSessionMessageResult {
  itemId: string | null
  switched: boolean
}

/**
 * Sends a user message to `sessionId`, routing through `sessions.switchAgent` when an agent/role
 * switch or incompatible provider handoff is staged, and clearing that staged switch once the
 * host accepts (or later confirms) the delivery.
 */
export async function sendSessionMessage(
  options: SendSessionMessageOptions,
): Promise<SendSessionMessageResult> {
  const { sessionId, content, method, place, sent, queueExtra, requestId, beforeSend, onArrived } =
    options
  const staged = stagedSwitchTarget(sessionId)

  const dispatch = async (reqId: string, again: boolean): Promise<SendSessionMessageResult> => {
    beforeSend?.({ again, switching: staged !== null })
    if (staged) {
      await host('sessions.switchAgent', {
        sessionId,
        ...staged.target,
        content,
        requestId: reqId,
      })
      clearStagedSwitch(sessionId, staged.kind)
      return { itemId: null, switched: true }
    }
    if (method === 'prompt') {
      await host('sessions.prompt', { sessionId, content, requestId: reqId })
      if (useAgentSwitchStore.getState().providers[sessionId]?.mode === 'same-protocol') {
        setProviderSwitch(sessionId, null)
      }
      return { itemId: null, switched: false }
    }
    const result = await host('sessions.queue', {
      sessionId,
      content,
      ...(queueExtra?.comments ? { comments: queueExtra.comments } : {}),
      ...(queueExtra?.commentBatch ? { commentBatch: queueExtra.commentBatch } : {}),
      requestId: reqId,
    })
    const itemId = result?.itemId ?? null
    if (
      itemId === null &&
      useAgentSwitchStore.getState().providers[sessionId]?.mode === 'same-protocol'
    ) {
      setProviderSwitch(sessionId, null)
    }
    return { itemId, switched: false }
  }

  if (requestId !== undefined) {
    return dispatch(requestId, false)
  }

  return sendOnce({
    place,
    hostId: sessionHost(sessionId),
    scope: sessionId,
    sent: staged ? [sent, staged] : sent,
    send: dispatch,
    onArrived: () => {
      if (staged) clearStagedSwitch(sessionId, staged.kind)
      onArrived?.()
    },
  })
}
