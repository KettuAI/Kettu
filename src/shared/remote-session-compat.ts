// Cross-version compatibility helpers for remote session Auto-continue, Goal, and Steer RPCs
// when a newer desktop client talks to an adjacent older remote host (e.g. v0.1.112 -> v0.1.111).

import { formatPortErrorMessage, portErrorCode } from './port-rpc'
import type { SessionGoalAction } from './session-goal'

export type RemoteAutoContinueMethod =
  | 'sessions.planContinue'
  | 'sessions.cancelContinue'
  | 'sessions.goalAction'
  | 'sessions.interruptSteer'
  | 'sessions.resumeInterrupted'

/** First host version that introduced each session continuation RPC. */
export const REMOTE_AUTO_CONTINUE_MIN_VERSION: Readonly<Record<RemoteAutoContinueMethod, string>> =
  {
    'sessions.planContinue': '0.1.111',
    'sessions.cancelContinue': '0.1.100',
    'sessions.goalAction': '0.1.112',
    'sessions.interruptSteer': '0.1.112',
    'sessions.resumeInterrupted': '0.1.108',
  }

const RAW_UNKNOWN_METHOD_RE = /^unknown method\b/i

/** Whether a wire error message is the raw unlocalized "Unknown method ..." string from a host. */
export function isRawUnknownMethodMessage(message: string): boolean {
  const trimmed = message.trim()
  return trimmed === '' || trimmed === 'unknown_method' || RAW_UNKNOWN_METHOD_RE.test(trimmed)
}

/** Whether an RPC failure indicates the remote host version does not implement the requested method. */
export function isUnsupportedRemoteMethodError(error: unknown): boolean {
  const code = portErrorCode(error)
  if (code === 'unknown_method' || code === 'unsupported') return true
  return RAW_UNKNOWN_METHOD_RE.test(formatPortErrorMessage(error).trim())
}

export interface CompatGoalActionInput {
  action: SessionGoalAction
  callGoalAction(): Promise<unknown>
  callCancelFallback(): Promise<unknown>
}

/**
 * Runs a Goal control action with backwards-compatible fallback for remote hosts older than
 * v0.1.112 (which lack `sessions.goalAction`): `pause` and `cancel` degrade cleanly to
 * `sessions.cancel`, while `resume` rethrows so the caller can show a clear upgrade prompt.
 */
export async function runCompatGoalAction(
  input: CompatGoalActionInput,
): Promise<{ fallback: 'cancel' | null }> {
  try {
    await input.callGoalAction()
    return { fallback: null }
  } catch (error) {
    if (
      isUnsupportedRemoteMethodError(error) &&
      (input.action === 'pause' || input.action === 'cancel')
    ) {
      await input.callCancelFallback()
      return { fallback: 'cancel' }
    }
    throw error
  }
}

export interface RemoteHostCompatInfo {
  hostName?: string | null
  hostVersion?: string | null
}

export type RemoteCompatLocaleKey =
  | 'session:remoteCompat.hostTooOld'
  | 'session:remoteCompat.hostTooOldNamed'
  | 'session:remoteCompat.hostTooOldNamedVersion'

/** Formats a localized upgrade prompt for an unsupported remote session continuation RPC. */
export function formatRemoteHostTooOld(
  method: RemoteAutoContinueMethod,
  info: RemoteHostCompatInfo,
  translate: (key: RemoteCompatLocaleKey, values?: Record<string, string>) => string,
): string {
  const requiredVersion = REMOTE_AUTO_CONTINUE_MIN_VERSION[method]
  const hostName = info.hostName?.trim() || null
  const currentVersion = info.hostVersion?.trim().replace(/^v/i, '') || null
  if (hostName && currentVersion) {
    return translate('session:remoteCompat.hostTooOldNamedVersion', {
      host: hostName,
      currentVersion,
      version: requiredVersion,
    })
  }
  if (hostName) {
    return translate('session:remoteCompat.hostTooOldNamed', {
      host: hostName,
      version: requiredVersion,
    })
  }
  return translate('session:remoteCompat.hostTooOld', {
    version: requiredVersion,
  })
}
