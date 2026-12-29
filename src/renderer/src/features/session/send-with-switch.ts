// Shared user-message delivery helper for session triggers outside the main composer.
// Honors staged agent/role switches and staged provider handoffs via `sessions.switchAgent`
// before clearing the staged switch, falling back to `sessions.prompt` or `sessions.queue`.

import type { RetrySwitchAgentParams } from '@shared/agent-host'
import type { CommentBatchMessage } from '@shared/artifact-comments'
import { providerHandoffTarget, resolveEffectiveProvider } from '@shared/provider-switch-policy'
import type { QueuedComments, UserContent } from '@shared/thread'
import { errorCode, errorMessage, host, sessionHost } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { sendOnce } from '@renderer/lib/send-once'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import {
  setPendingSwitch,
  setProviderSwitch,
  useAgentSwitchStore,
} from '@renderer/stores/agent-switch'
import { sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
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

export function isLegacyUnarchiveFallbackError(error: unknown): boolean {
  const code = errorCode(error)
  const msg = errorMessage(error)
  const data =
    typeof error === 'object' && error !== null && 'data' in error
      ? (error as { data?: unknown }).data
      : undefined
  if (
    code === 'restricted' &&
    typeof data === 'object' &&
    data !== null &&
    (data as { archived?: unknown }).archived === true
  ) {
    return true
  }
  if (code === 'invalid_params' && /unarchive/i.test(msg)) return true
  if (code === 'unknown_method' || code === 'not_implemented') return true
  if (code === 'restricted' && !/project|项目/i.test(msg) && /archived|已归档/i.test(msg)) {
    return true
  }
  return false
}

/**
 * Dispatches a send RPC with `unarchive: true` on newer hosts, falling back to an explicit
 * `sessions.unarchive` + retry when connected to an older host that rejects `unarchive` or
 * archived-session sends.
 */
export async function withLegacyUnarchiveFallback<T>(
  sessionId: string,
  unarchive: boolean,
  sendWithUnarchive: () => Promise<T>,
  sendWithoutUnarchive: () => Promise<T>,
): Promise<T> {
  if (!unarchive) return sendWithoutUnarchive()
  try {
    return await sendWithUnarchive()
  } catch (caught) {
    if (!isLegacyUnarchiveFallbackError(caught)) throw caught
    await host('sessions.unarchive', { sessionId })
    return sendWithoutUnarchive()
  }
}

const activeRestoreSends = new Set<string>()

/** Acquires a per-session send lock when restoring an archived session; returns false if already in flight. */
export function claimArchivedRestoreSend(
  sessionId: string,
  archivedRestore: boolean,
): boolean | null {
  const restoreFirst =
    archivedRestore || sessionArchived(useSessionsStore.getState().byId, sessionId)
  if (!restoreFirst) return false
  if (activeRestoreSends.has(sessionId)) return null
  activeRestoreSends.add(sessionId)
  return true
}

/** Releases the per-session restore send lock acquired by `claimArchivedRestoreSend`. */
export function releaseArchivedRestoreSend(sessionId: string, restoreFirst: boolean): void {
  if (restoreFirst) activeRestoreSends.delete(sessionId)
}

/** Sends a `sessions.queue` or `sessions.switchAgent` payload with optional atomic unarchive + fallback. */
export function hostSendMaybeUnarchive<M extends 'sessions.queue' | 'sessions.switchAgent'>(
  method: M,
  params: Parameters<typeof host<M>>[1],
  unarchive: boolean,
): ReturnType<typeof host<M>> {
  return withLegacyUnarchiveFallback(
    params.sessionId,
    unarchive,
    () => host(method, { ...params, unarchive: true } as Parameters<typeof host<M>>[1]),
    () => host(method, params),
  ) as ReturnType<typeof host<M>>
}

/** Claims the archived-session restore lock and returns send/release wrappers for the composer. */
export function beginArchivedSend(sessionId: string, archivedRestore: boolean) {
  const restore = claimArchivedRestoreSend(sessionId, archivedRestore)
  if (restore === null) return null
  return {
    send: <M extends 'sessions.queue' | 'sessions.switchAgent'>(
      method: M,
      params: Parameters<typeof host<M>>[1],
    ) => hostSendMaybeUnarchive(method, params, restore),
    wrapFinish: (finish: () => void) => () => {
      releaseArchivedRestoreSend(sessionId, restore)
      finish()
    },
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
  /** Atomically unarchive an archived session before delivering the message. */
  unarchive?: boolean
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
  const {
    sessionId,
    content,
    method,
    place,
    sent,
    unarchive: explicitUnarchive,
    queueExtra,
    requestId,
    beforeSend,
    onArrived,
  } = options
  const staged = stagedSwitchTarget(sessionId)
  const shouldUnarchive =
    explicitUnarchive === true || sessionArchived(useSessionsStore.getState().byId, sessionId)

  const dispatch = async (reqId: string, again: boolean): Promise<SendSessionMessageResult> => {
    beforeSend?.({ again, switching: staged !== null })
    if (staged) {
      await withLegacyUnarchiveFallback(
        sessionId,
        shouldUnarchive,
        () =>
          host('sessions.switchAgent', {
            sessionId,
            ...staged.target,
            content,
            unarchive: true,
            requestId: reqId,
          }),
        () =>
          host('sessions.switchAgent', {
            sessionId,
            ...staged.target,
            content,
            requestId: reqId,
          }),
      )
      clearStagedSwitch(sessionId, staged.kind)
      return { itemId: null, switched: true }
    }
    if (method === 'prompt') {
      await withLegacyUnarchiveFallback(
        sessionId,
        shouldUnarchive,
        () => host('sessions.prompt', { sessionId, content, unarchive: true, requestId: reqId }),
        () => host('sessions.prompt', { sessionId, content, requestId: reqId }),
      )
      if (useAgentSwitchStore.getState().providers[sessionId]?.mode === 'same-protocol') {
        setProviderSwitch(sessionId, null)
      }
      return { itemId: null, switched: false }
    }
    const result = await withLegacyUnarchiveFallback(
      sessionId,
      shouldUnarchive,
      () =>
        host('sessions.queue', {
          sessionId,
          content,
          ...(queueExtra?.comments ? { comments: queueExtra.comments } : {}),
          ...(queueExtra?.commentBatch ? { commentBatch: queueExtra.commentBatch } : {}),
          unarchive: true,
          requestId: reqId,
        }),
      () =>
        host('sessions.queue', {
          sessionId,
          content,
          ...(queueExtra?.comments ? { comments: queueExtra.comments } : {}),
          ...(queueExtra?.commentBatch ? { commentBatch: queueExtra.commentBatch } : {}),
          requestId: reqId,
        }),
    )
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
