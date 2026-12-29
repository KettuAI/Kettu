// Renderer wrappers for cross-version remote session continuation actions: transparently fall back
// where safe (e.g. Goal pause/cancel -> sessions.cancel on v0.1.111 hosts) and surface a clear
// localized upgrade prompt naming the remote host when an older host lacks a newer RPC.

import {
  formatRemoteHostTooOld,
  isUnsupportedRemoteMethodError,
  runCompatGoalAction,
  type RemoteAutoContinueMethod,
  type RemoteHostCompatInfo,
} from '@shared/remote-session-compat'
import type { SessionGoalAction } from '@shared/session-goal'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { errorMessage, host, resolveSessionHost } from './host'
import { i18n } from './i18n'

/** Looks up the remote host's display name and reported Kettu version for a session, if remote. */
export function remoteSessionHostInfo(sessionId: string): RemoteHostCompatInfo {
  const hostId = resolveSessionHost(sessionId)
  if (typeof hostId !== 'string') return {}
  try {
    const state = useHostsStore.getState()
    const match = otherHosts(state).find((entry) => entry.id === hostId)
    if (!match) return {}
    return {
      hostName: match.name || null,
      hostVersion: match.version ?? null,
    }
  } catch {
    return {}
  }
}

/** Converts an unsupported remote RPC error into a localized upgrade prompt naming the remote host. */
export function remoteSessionActionError(
  method: RemoteAutoContinueMethod,
  sessionId: string,
  error: unknown,
  fallbackMessage?: string,
): string {
  if (isUnsupportedRemoteMethodError(error)) {
    return formatRemoteHostTooOld(method, remoteSessionHostInfo(sessionId), (key, values) =>
      i18n.t(key, values),
    )
  }
  return fallbackMessage ?? errorMessage(error)
}

function wrapUpgradeError(
  method: RemoteAutoContinueMethod,
  sessionId: string,
  error: unknown,
): unknown {
  if (!isUnsupportedRemoteMethodError(error)) return error
  const message = formatRemoteHostTooOld(method, remoteSessionHostInfo(sessionId), (key, values) =>
    i18n.t(key, values),
  )
  return Object.assign(new Error(message), { code: 'unknown_method' })
}

/** Dispatches `sessions.goalAction` with `sessions.cancel` fallback on older remote hosts. */
export async function dispatchGoalAction(
  sessionId: string,
  action: SessionGoalAction,
): Promise<{ fallback: 'cancel' | null }> {
  try {
    return await runCompatGoalAction({
      action,
      callGoalAction: () => host('sessions.goalAction', { sessionId, action }),
      callCancelFallback: () => host('sessions.cancel', { sessionId }),
    })
  } catch (error) {
    throw wrapUpgradeError('sessions.goalAction', sessionId, error)
  }
}

/** Dispatches `sessions.planContinue` and turns older-host rejections into a clear upgrade prompt. */
export async function dispatchPlanContinue(sessionId: string): Promise<void> {
  try {
    await host('sessions.planContinue', { sessionId })
  } catch (error) {
    throw wrapUpgradeError('sessions.planContinue', sessionId, error)
  }
}

/** Dispatches `sessions.cancelContinue` and turns older-host rejections into a clear upgrade prompt. */
export async function dispatchCancelContinue(sessionId: string): Promise<void> {
  try {
    await host('sessions.cancelContinue', { sessionId })
  } catch (error) {
    throw wrapUpgradeError('sessions.cancelContinue', sessionId, error)
  }
}

/** Dispatches `sessions.interruptSteer` and turns older-host rejections into a clear upgrade prompt. */
export async function dispatchInterruptSteer(sessionId: string, entryId: string): Promise<void> {
  try {
    await host('sessions.interruptSteer', { sessionId, entryId })
  } catch (error) {
    throw wrapUpgradeError('sessions.interruptSteer', sessionId, error)
  }
}
