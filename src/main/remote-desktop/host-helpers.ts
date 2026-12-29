// Pure request/error formatting helpers shared by RemoteDesktopHostService.

import type {
  ComputerToolErrorCode,
  ComputerToolErrorReason,
  RemoteComputerCallResult,
  RemoteComputerHoldSnapshot,
} from '@shared/computer-use'
import { PortRequestError, type PortError } from '@shared/port-rpc'
import type { RemoteDesktopTransportHint } from '@shared/remote-desktop'
import type { NativePluginLogger } from '../native-plugins/host'

export const EMPTY_U8 = new Uint8Array(0)

export const NO_PROGRAM_MESSAGE = 'This build of Kettu cannot share this computer’s screen'

export const SILENT_LOG: NativePluginLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export function agentSessionKey(deviceId: string, sourceSessionId: string): string {
  return `${deviceId}:${sourceSessionId}`
}

export function agentFailure(
  code: ComputerToolErrorCode,
  message: string,
  hold: RemoteComputerHoldSnapshot | null = null,
  reason?: ComputerToolErrorReason,
): RemoteComputerCallResult {
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { code, message, ...(reason ? { reason } : {}) },
    isError: true,
    hold,
  }
}

export function agentStoppedFailure(hostLabel?: string): RemoteComputerCallResult {
  const message = hostLabel
    ? `Computer use on “${hostLabel}” was stopped by the user for this turn (user stop, not a ` +
      'pairing permission limit or offline host). Wait for their next message before using ' +
      `“${hostLabel}” again.`
    : 'Computer use was stopped by the user for this turn (user stop, not a settings or ' +
      'permission limit). Wait for their next message before using the computer again.'
  return agentFailure('stopped', message, null, 'user_stopped')
}

export function asRecord(params: unknown): Record<string, unknown> {
  if (params === undefined || params === null) return {}
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new PortRequestError({ code: 'invalid_params', message: 'params must be an object' })
  }
  return params as Record<string, unknown>
}

export function requireViewerId(record: Record<string, unknown>): string {
  const id = record.viewerId
  if (typeof id !== 'string' || id.trim().length === 0 || id.length > 128) {
    throw new PortRequestError({
      code: 'invalid_params',
      message: 'viewerId must be a non-empty string',
    })
  }
  return id
}

export function transportHintFromVia(
  via: 'direct' | 'relay' | 'p2p' | 'local',
): RemoteDesktopTransportHint {
  if (via === 'p2p') return 'p2p'
  if (via === 'relay') return 'relay'
  return 'direct'
}

export function toPortError(error: unknown): PortError {
  if (error instanceof PortRequestError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.data !== undefined ? { data: error.data } : {}),
    }
  }
  return {
    code: 'internal',
    message: error instanceof Error && error.message ? error.message : String(error),
  }
}
