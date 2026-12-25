// Startup environment overrides applied to the daemon's settings on each launch.
// Invalid environment values are logged and ignored so saved settings are never cleared.

import { parsePort } from '@shared/remote/address'
import { parseListenWords, type DirectListen } from '@shared/remote/listen'
import { RELAY_MODE_ENV } from '@shared/remote/own-relay'
import { isRelayRoutingMode } from '@shared/remote/relay'
import type { Logger } from '../main/log'
import type { SettingsStore } from '../main/settings'

/** Names the direct connections' port at every start, in place of the one picked on the first. */
export const DIRECT_PORT_ENV = 'KETTU_DIRECT_PORT'

/** Names where direct connections listen at every start: `all`, or interfaces and addresses. */
export const DIRECT_LISTEN_ENV = 'KETTU_DIRECT_LISTEN'

/** Opts in to letting paired web clients manage relays, discovery, and device pairing at start. */
export const WEB_REMOTE_ADMIN_ENV = 'KETTU_WEB_REMOTE_ADMIN'

/** Reads `KETTU_DIRECT_LISTEN`; null when it is not as it should be. */
export function parseListenEnv(text: string): { listen: DirectListen } | null {
  return parseListenWords(text.split(',').filter((word) => word.trim() !== ''))
}

/** Parses a boolean daemon environment variable (`1`/`true`/`yes`/`on` or `0`/`false`/`no`/`off`). */
export function parseWebAdminEnv(raw: string): boolean | null {
  switch (raw.trim().toLowerCase()) {
    case '1':
    case 'true':
    case 'yes':
    case 'on':
      return true
    case '0':
    case 'false':
    case 'no':
    case 'off':
      return false
    default:
      return null
  }
}

/** Applies valid daemon startup environment overrides to `settings`, ignoring invalid values. */
export function applyDaemonEnvSettings(
  settings: SettingsStore,
  env: NodeJS.ProcessEnv,
  log: Pick<Logger, 'error'>,
): void {
  // A container publishes a port chosen before it starts, which a random one cannot be.
  const wantedPort = env[DIRECT_PORT_ENV]?.trim()
  if (wantedPort) {
    const port = parsePort(wantedPort)
    if (port === null) {
      log.error(`${DIRECT_PORT_ENV} must be a port from 1024 to 65535; it is ignored`)
    } else if (port !== settings.get().remote.direct.port) {
      settings.update({ remote: { direct: { port } } })
    }
  }
  const wantedListen = env[DIRECT_LISTEN_ENV]?.trim()
  if (wantedListen) {
    const parsed = parseListenEnv(wantedListen)
    if (!parsed) {
      log.error(
        `${DIRECT_LISTEN_ENV} must be all, or names of interfaces and IP addresses separated ` +
          'by commas; it is ignored',
      )
    } else if (
      JSON.stringify(parsed.listen) !== JSON.stringify(settings.get().remote.direct.listen ?? null)
    ) {
      settings.update({ remote: { direct: { listen: parsed.listen } } })
    }
  }
  const wantedWebAdmin = env[WEB_REMOTE_ADMIN_ENV]?.trim()
  if (wantedWebAdmin) {
    const enabled = parseWebAdminEnv(wantedWebAdmin)
    if (enabled === null) {
      log.error(`${WEB_REMOTE_ADMIN_ENV} must be on/off or 1/0; it is ignored`)
    } else if (enabled !== settings.get().remote.webRemoteAdmin) {
      settings.update({ remote: { webRemoteAdmin: enabled } })
    }
  }
  const wantedRelayMode = env[RELAY_MODE_ENV]?.trim().toLowerCase()
  if (wantedRelayMode) {
    if (isRelayRoutingMode(wantedRelayMode)) {
      if (wantedRelayMode !== settings.get().remote.relayMode) {
        settings.setRelayMode(wantedRelayMode)
      }
    } else {
      log.error(`${RELAY_MODE_ENV} must be priority or auto; it is ignored`)
    }
  }
}
