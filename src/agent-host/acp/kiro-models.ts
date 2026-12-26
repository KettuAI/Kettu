// Kiro CLI model-list collapse protection: while Kiro's short-lived 1h access_token is being
// refreshed in the background after startup, `session/new` may return a single fallback model
// before sending a follow-up `config_option_update` or returning the full list on the next probe.

import type { Platform } from '@shared/platform'
import {
  threadFromSnapshot,
  type AgentId,
  type ConfigOption,
  type ThreadState,
} from '@shared/thread'
import type { AgentConnection, SessionTarget } from '../connection'
import { newTurnScope, type MapperOutput } from '../session-updates'
import type { KiroTokenState } from '../vendor-usage/kiro'

/** How long a hidden Kiro probe waits for a delayed config update or token renewal before retry. */
export const DEFAULT_KIRO_REFRESH_WAIT_MS = 4_000
/** Window after a Kiro process starts during which an async model list refresh may still arrive. */
export const DEFAULT_KIRO_STARTUP_WINDOW_MS = 15_000
/** Read-only SQLite poll interval while waiting for Kiro CLI to finish renewing an expired token. */
export const DEFAULT_KIRO_TOKEN_POLL_MS = 350

/** Deduplicated selectable model choices from a Kiro config list. */
export function kiroModelChoices(
  config: readonly ConfigOption[],
): NonNullable<ConfigOption['choices']> {
  const option =
    config.find((item) => item.category === 'model' && item.type === 'select') ??
    config.find((item) => item.category === 'model')
  if (!option || option.type !== 'select' || !option.choices?.length) return []
  const seen = new Set<string>()
  const valid: NonNullable<ConfigOption['choices']> = []
  for (const choice of option.choices) {
    const key = choice.value.trim().toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    valid.push(choice)
  }
  return valid
}

/**
 * True when an incoming Kiro config collapses a cached multi-model list (>= 2 models) down to at
 * most a single model (such as Kiro's local fallback while its access_token is still refreshing).
 */
export function isKiroCollapsedModelList(
  cachedConfig: readonly ConfigOption[],
  incomingConfig: readonly ConfigOption[],
): boolean {
  return kiroModelChoices(cachedConfig).length >= 2 && kiroModelChoices(incomingConfig).length <= 1
}

export type KiroRefreshWaitResult =
  { kind: 'updated'; config: ConfigOption[] } | { kind: 'retry'; tokenState: KiroTokenState | null }

export interface WaitForKiroModelRefreshOptions {
  agentId: AgentId
  sessionId: string
  projectPath: string
  platform: Platform
  initialConfig: readonly ConfigOption[]
  connection: AgentConnection
  tokenBefore: KiroTokenState | null
  inspectToken: () => Promise<KiroTokenState>
  timeoutMs: number
  pollMs: number
  isStopped: () => boolean
}

function hiddenKiroThread(
  agentId: AgentId,
  sessionId: string,
  projectPath: string,
  config: readonly ConfigOption[],
): ThreadState {
  const now = Date.now()
  return threadFromSnapshot({
    session: {
      id: sessionId,
      agentId,
      projectPath,
      acpSessionId: sessionId,
      status: 'ready',
      title: null,
      config: [...config],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: now,
      updatedAt: now,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
}

/**
 * Keeps a hidden Kiro probe session open briefly so any follow-up `config_option_update` sent
 * once Kiro finishes refreshing its token is captured instead of dropped as an update for a
 * closed session. Resolves early as soon as a multi-model update arrives, or shortly after the
 * read-only token state transitions from `renewal_due` to `live` so the caller can retry once.
 */
export async function waitForKiroModelRefresh(
  options: WaitForKiroModelRefreshOptions,
): Promise<KiroRefreshWaitResult> {
  const {
    agentId,
    sessionId,
    projectPath,
    platform,
    initialConfig,
    connection,
    tokenBefore,
    inspectToken,
    timeoutMs,
    pollMs,
    isStopped,
  } = options
  if (timeoutMs <= 0 || isStopped() || connection.isClosed) {
    return { kind: 'retry', tokenState: tokenBefore }
  }

  let currentConfig = [...initialConfig]
  const thread = hiddenKiroThread(agentId, sessionId, projectPath, currentConfig)
  const scope = newTurnScope()
  let seq = 0
  let settled = false
  let doneTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let settleTimer: ReturnType<typeof setTimeout> | null = null
  let latestToken: KiroTokenState | null = tokenBefore
  let registered = false

  return await new Promise<KiroRefreshWaitResult>((resolve) => {
    const finish = (result: KiroRefreshWaitResult): void => {
      if (settled) return
      settled = true
      if (doneTimer) clearTimeout(doneTimer)
      if (pollTimer) clearTimeout(pollTimer)
      if (settleTimer) clearTimeout(settleTimer)
      if (registered && typeof connection.unregister === 'function') {
        connection.unregister(sessionId, target)
      }
      resolve(result)
    }

    const target: SessionTarget = {
      context: () => ({
        thread,
        replaying: false,
        cancelling: false,
        scope,
        now: Date.now(),
        nextId: () => `kiro-opt-${++seq}`,
        sessionIdFor: () => null,
        platform,
      }),
      apply: (output: MapperOutput) => {
        if (settled) return
        for (const patch of output.patches) {
          if (patch.op !== 'session.update' || !patch.changes.config) continue
          currentConfig = [...patch.changes.config]
          thread.session = { ...thread.session, config: currentConfig }
          if (kiroModelChoices(currentConfig).length >= 2) {
            finish({ kind: 'updated', config: currentConfig })
            return
          }
        }
      },
      requestPermission: async () => 'cancelled',
      send: () => {},
      startMode: () => null,
    }

    if (typeof connection.register === 'function') {
      connection.register(sessionId, target)
      registered = true
      if (settled && typeof connection.unregister === 'function') {
        connection.unregister(sessionId, target)
      }
    }
    if (settled) return

    const deadline = Date.now() + timeoutMs
    doneTimer = setTimeout(() => {
      void inspectToken()
        .catch(() => latestToken)
        .then((tokenState) => finish({ kind: 'retry', tokenState }))
    }, timeoutMs)

    void connection.closed.then(() => finish({ kind: 'retry', tokenState: latestToken }))

    if (tokenBefore === 'renewal_due') {
      const stepMs = Math.max(10, Math.min(pollMs, timeoutMs))
      const poll = (): void => {
        if (settled) return
        if (isStopped() || connection.isClosed) {
          finish({ kind: 'retry', tokenState: latestToken })
          return
        }
        void inspectToken()
          .then((state) => {
            if (settled) return
            latestToken = state
            if (state === 'live') {
              // Give a trailing `config_option_update` a brief moment before retrying `session/new`.
              const grace = Math.min(stepMs, Math.max(0, deadline - Date.now()))
              if (grace <= 0) {
                finish({ kind: 'retry', tokenState: state })
                return
              }
              settleTimer = setTimeout(() => finish({ kind: 'retry', tokenState: state }), grace)
              return
            }
            const left = deadline - Date.now()
            if (left > 0) pollTimer = setTimeout(poll, Math.min(stepMs, left))
          })
          .catch(() => {
            if (settled) return
            const left = deadline - Date.now()
            if (left > 0) pollTimer = setTimeout(poll, Math.min(stepMs, left))
          })
      }
      pollTimer = setTimeout(poll, stepMs)
    }
  })
}
