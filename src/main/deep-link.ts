// Handles `kettu://` custom protocol registration and sanitized deep-link dispatch in main.

import type { AppCommand } from '@shared/ipc'
import { parseNavigationDeepLink } from '@shared/deep-links'
import { parseMarketplaceLink } from '@shared/marketplace-links'
import {
  KETTU_URL_SCHEME,
  extractDeepLinkSecrets,
  isKettuDeepLink,
  parseProviderImportLink,
  redactKettuDeepLink,
} from '@shared/provider-links'

export interface ProtocolClientApp {
  isPackaged: boolean
  setAsDefaultProtocolClient(protocol: string): boolean
}

export interface DeepLinkLogger {
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
}

export interface DeepLinkDispatcherOptions {
  isQuitting: () => boolean
  registerSecret: (secret: string) => void
  sendCommand: (command: AppCommand) => void
  log: DeepLinkLogger
}

export interface DeepLinkDispatcher {
  /** Processes an incoming deep-link URL; returns true when a command was dispatched or queued. */
  handle(rawUrl: string): boolean
  /** Flushes any cold-start deep links once the main window is ready. */
  markReady(): void
}

const MAX_PENDING_COMMANDS = 4

/**
 * Registers Kettu as the OS handler for `kettu://` in packaged builds.
 * Development runs intentionally skip registration so `pnpm dev` does not hijack the installed app.
 */
export function registerKettuProtocolClient(app: ProtocolClientApp, log?: DeepLinkLogger): boolean {
  if (!app.isPackaged) return false
  try {
    const ok = app.setAsDefaultProtocolClient(KETTU_URL_SCHEME)
    if (!ok) {
      log?.warn('Could not register custom URL protocol client', { scheme: KETTU_URL_SCHEME })
    }
    return ok
  } catch (error) {
    log?.warn('Failed to register custom URL protocol client', {
      scheme: KETTU_URL_SCHEME,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

/** Extracts and registers any embedded deep-link secrets before logging starts. */
export function registerDeepLinkArgvSecrets(
  argv: readonly string[],
  registerSecret: (secret: string) => void,
): void {
  for (const arg of argv) {
    if (typeof arg !== 'string' || !isKettuDeepLink(arg)) continue
    for (const secret of extractDeepLinkSecrets(arg)) {
      registerSecret(secret)
    }
  }
}

/**
 * Creates the main-process deep-link dispatcher.
 * Security invariant: secrets are registered with the redactor first, and only the redacted
 * `kettu://<host><path>` summary is ever logged.
 */
export function createDeepLinkDispatcher(options: DeepLinkDispatcherOptions): DeepLinkDispatcher {
  let ready = false
  let pending: AppCommand[] = []

  const dispatch = (command: AppCommand): void => {
    if (options.isQuitting()) return
    if (!ready) {
      pending = [...pending.slice(-(MAX_PENDING_COMMANDS - 1)), command]
      return
    }
    options.sendCommand(command)
  }

  return {
    handle(rawUrl: string): boolean {
      if (!isKettuDeepLink(rawUrl)) return false

      // Register any embedded API key with the log redactor before doing anything else.
      for (const secret of extractDeepLinkSecrets(rawUrl)) {
        options.registerSecret(secret)
      }

      const safeUrl = redactKettuDeepLink(rawUrl)
      const listing = parseMarketplaceLink(rawUrl)
      if (listing !== null) {
        options.log.info('Received Marketplace listing deep link', { url: safeUrl })
        dispatch({ kind: 'open-marketplace-listing', address: listing })
        return true
      }
      const navigation = parseNavigationDeepLink(rawUrl)
      if (navigation.ok) {
        if (navigation.target.kind === 'session') {
          options.log.info('Received session navigation deep link', {
            url: safeUrl,
            hasHost: Boolean(navigation.target.hostId),
          })
          dispatch({
            kind: 'open-session',
            sessionId: navigation.target.sessionId,
            ...(navigation.target.hostId ? { hostId: navigation.target.hostId } : {}),
            fromDeepLink: true,
          })
          return true
        }
        if (navigation.target.kind === 'artifact') {
          options.log.info('Received artifact navigation deep link', {
            url: safeUrl,
            hasPlace: navigation.target.place !== null,
          })
          dispatch({
            kind: 'open-artifact',
            artifactId: navigation.target.artifactId,
            ...(navigation.target.place ? { place: navigation.target.place } : {}),
            fromDeepLink: true,
          })
          return true
        }
        if (navigation.target.kind === 'request') {
          options.log.info('Received request navigation deep link', {
            url: safeUrl,
            hasHost: Boolean(navigation.target.hostId),
          })
          dispatch({
            kind: 'open-request',
            requestId: navigation.target.requestId,
            ...(navigation.target.hostId ? { hostId: navigation.target.hostId } : {}),
            fromDeepLink: true,
          })
          return true
        }
        options.log.info('Received project navigation deep link', {
          url: safeUrl,
          by: navigation.target.path ? 'path' : 'id',
          hasHost: Boolean(navigation.target.hostId),
        })
        dispatch({
          kind: 'open-project-target',
          ...(navigation.target.path ? { path: navigation.target.path } : {}),
          ...(navigation.target.id ? { id: navigation.target.id } : {}),
          ...(navigation.target.hostId ? { hostId: navigation.target.hostId } : {}),
        })
        return true
      }

      if (navigation.reason !== 'not_navigation_link') {
        options.log.warn('Rejected invalid navigation deep link', {
          url: safeUrl,
          reason: navigation.reason,
        })
        return false
      }

      const parsed = parseProviderImportLink(rawUrl)
      if (parsed.ok) {
        options.log.info('Received provider import deep link', {
          url: safeUrl,
          mode: parsed.draft.presetId ? 'preset' : 'custom',
          hasKey: Boolean(parsed.draft.apiKey),
        })
        dispatch({ kind: 'import-provider', draft: parsed.draft })
        return true
      }

      if (parsed.reason === 'not_provider_import') {
        options.log.info('Ignored unsupported deep link path', { url: safeUrl })
        return false
      }

      options.log.warn('Rejected invalid provider import deep link', {
        url: safeUrl,
        reason: parsed.reason,
      })
      dispatch({ kind: 'import-provider-invalid', reason: parsed.reason })
      return true
    },

    markReady(): void {
      if (ready) return
      ready = true
      if (options.isQuitting()) {
        pending = []
        return
      }
      const queued = pending
      pending = []
      for (const command of queued) {
        options.sendCommand(command)
      }
    },
  }
}
