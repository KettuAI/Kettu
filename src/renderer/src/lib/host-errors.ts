// Host and port error formatting, code extraction, and window-revocation recovery helpers.

import { formatPortErrorMessage, portErrorCode } from '@shared/port-rpc'
import { isRawUnknownMethodMessage } from '@shared/remote-session-compat'
import { hostDownReason } from './host-folder-change'
import { i18n } from './i18n'

/** The code of a host or port error, if it has one. */
export const errorCode = portErrorCode

const UNTRUSTED_IPC_ERROR = /Rejected "[^"]+" (?:call|message) from untrusted sender/

function rawErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message === '' && portErrorCode(error) === null) return ''
  return formatPortErrorMessage(error)
}

/** Whether `error` indicates main revoked this window's IPC access until it reloads. */
export function isWindowRevokedError(error: unknown): boolean {
  if (errorCode(error) === 'window_revoked') return true
  return UNTRUSTED_IPC_ERROR.test(rawErrorMessage(error))
}

/**
 * Reloads the current app window via Electron's dedicated recovery IPC on desktop (which hides
 * browser views and bypasses subframe revocation), falling back to `window.location.reload()`.
 */
export function reloadAppWindow(): void {
  if (typeof window === 'undefined') return
  const kettu = window.kettu
  if (kettu?.client !== 'web' && typeof kettu?.app?.reloadWindow === 'function') {
    try {
      kettu.app.reloadWindow()
      return
    } catch {
      // Fall through to a renderer-side reload if the preload bridge is unavailable.
    }
  }
  window.location.reload()
}

/** What to show for a failed request: the host's own words, or the port's in the user's language. */
export function errorMessage(error: unknown): string {
  // The preload cannot translate, so its one error a user meets is worded here.
  if (errorCode(error) === 'window_revoked') return i18n.t('errors.windowRevoked')
  if (errorCode(error) === 'host_restarted') {
    return hostDownReason(error) ?? i18n.t('errors.hostRestarted')
  }
  if (errorCode(error) === 'host_offline') return i18n.t('errors.hostOffline')
  if (errorCode(error) === 'host_unknown') return i18n.t('errors.hostUnknown')
  if (errorCode(error) === 'timeout') return i18n.t('errors.hostTimeout')
  if (errorCode(error) === 'terminal_not_allowed') return i18n.t('errors.terminalNotAllowed')
  const raw = rawErrorMessage(error)
  if (
    (errorCode(error) === 'unknown_method' && isRawUnknownMethodMessage(raw)) ||
    (errorCode(error) === 'unsupported' && (raw.trim() === '' || raw.trim() === 'unsupported'))
  ) {
    return i18n.t('errors.hostTooOld')
  }
  if (UNTRUSTED_IPC_ERROR.test(raw)) return i18n.t('errors.windowRevoked')
  return raw
}

const SAFE_LOG_ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/
const MAX_LOG_ERROR_REASON_CHARS = 200
const TRANSLATED_PORT_ERROR_CODES = new Set([
  'window_revoked',
  'host_restarted',
  'host_offline',
  'host_unknown',
  'timeout',
  'terminal_not_allowed',
  'unknown_method',
  'unsupported',
])

/**
 * Formats a host, port, or thrown error into a single-line diagnostic summary with a safe error
 * code and concise reason. Never serializes the whole error object, `data`, or request parameters.
 */
export function errorLogSummary(error: unknown): string {
  const rawCode = errorCode(error)?.trim() ?? null
  const code = rawCode !== null && SAFE_LOG_ERROR_CODE.test(rawCode) ? rawCode : null
  const hasDisplayableMessage =
    typeof error === 'string' ||
    (error instanceof Error && typeof error.message === 'string') ||
    (typeof error === 'object' &&
      error !== null &&
      'message' in error &&
      typeof (error as { message: unknown }).message === 'string') ||
    (code !== null && TRANSLATED_PORT_ERROR_CODES.has(code))

  const compact = hasDisplayableMessage ? errorMessage(error).replace(/\s+/g, ' ').trim() : ''
  let reason: string | null = null
  if (compact !== '' && compact !== '[object Object]') {
    const chars = Array.from(compact)
    reason =
      chars.length <= MAX_LOG_ERROR_REASON_CHARS
        ? compact
        : `${chars.slice(0, MAX_LOG_ERROR_REASON_CHARS).join('')}…`
  }

  if (code && reason && reason !== code) return `${code}: ${reason}`
  if (code) return code
  if (reason) return reason
  return 'unknown_error'
}
