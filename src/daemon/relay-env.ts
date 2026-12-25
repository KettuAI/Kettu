// Applies self-hosted relay links from KETTU_RELAY_LINK / KETTU_RELAY_LINKS at daemon startup.
// Bounded to MAX_SAVED_OWN_RELAYS entries and cancellable on shutdown or startup rollback so a
// stopping daemon never writes settings or access keys after handing off its data directory.

import {
  parseRelayLink,
  RELAY_LINK_ENV,
  RELAY_LINKS_ENV,
  type AddOwnRelayInput,
  type OwnRelayCheck,
  type OwnRelayInput,
  type UpdateOwnRelayInput,
} from '@shared/remote/own-relay'
import { MAX_SAVED_OWN_RELAYS } from '@shared/remote/relay'
import type { OwnRelayConfig } from '@shared/settings'
import type { Logger } from '../main/log'

export interface DaemonRelayEnvOptions {
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  isStopping(): boolean
  getOwnRelays(): readonly OwnRelayConfig[]
  getAccessKey(id: string): string | null
  useOwn(input: OwnRelayInput, signal: AbortSignal): Promise<OwnRelayCheck>
  addOwn(input: AddOwnRelayInput, signal: AbortSignal): Promise<OwnRelayCheck>
  updateOwn(input: UpdateOwnRelayInput, signal: AbortSignal): Promise<OwnRelayCheck>
  log: Pick<Logger, 'info' | 'warn' | 'error'>
}

function stopped(options: Pick<DaemonRelayEnvOptions, 'signal' | 'isStopping'>): boolean {
  return options.signal.aborted || options.isStopping()
}

/**
 * Starts applying `KETTU_RELAY_LINKS` (preferred) or `KETTU_RELAY_LINK` if present in `env`, or
 * returns `null` when neither is configured. Never logs relay URLs or access keys and never
 * rejects unhandled.
 */
export function startDaemonRelayEnv(options: DaemonRelayEnvOptions): Promise<void> | null {
  const relayLinksRaw = options.env[RELAY_LINKS_ENV]?.trim()
  const relayLink = options.env[RELAY_LINK_ENV]?.trim()
  if (!relayLinksRaw && !relayLink) return null
  const task = relayLinksRaw
    ? applyRelayLinks(relayLinksRaw, options)
    : applyRelayLink(relayLink!, options)
  return task.catch((error: unknown) => {
    if (stopped(options)) return
    const envName = relayLinksRaw ? RELAY_LINKS_ENV : RELAY_LINK_ENV
    const detail = error instanceof Error ? error.name : 'unexpected error'
    options.log.error(`Could not apply ${envName}: ${detail}`)
  })
}

async function applyRelayLink(link: string, options: DaemonRelayEnvOptions): Promise<void> {
  if (stopped(options)) return
  const parsed = parseRelayLink(link)
  if (!parsed?.key) {
    options.log.error(`${RELAY_LINK_ENV} must be the link the relay printed, with its key`)
    return
  }
  const existing = options.getOwnRelays().find((entry) => entry.url === parsed.url)
  if (
    existing &&
    existing.enabled &&
    existing.pin === parsed.pin &&
    options.getAccessKey(existing.id) === parsed.key
  ) {
    return
  }
  const result = await options.useOwn(
    { url: parsed.url, key: parsed.key, pin: parsed.pin },
    options.signal,
  )
  if (stopped(options)) return
  if (result.ok) options.log.info(`Using the relay in ${RELAY_LINK_ENV}`)
  else options.log.error(`The relay in ${RELAY_LINK_ENV} did not pass its check: ${result.problem}`)
}

async function applyRelayLinks(raw: string, options: DaemonRelayEnvOptions): Promise<void> {
  const allItems = raw
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  if (allItems.length > MAX_SAVED_OWN_RELAYS) {
    options.log.warn(
      `${RELAY_LINKS_ENV} lists ${allItems.length} relays; only the first ${MAX_SAVED_OWN_RELAYS} will be applied`,
    )
  }
  const items = allItems.slice(0, MAX_SAVED_OWN_RELAYS)
  // The log names a relay by its place in the variable, since its address and key are private.
  for (const [index, item] of items.entries()) {
    if (stopped(options)) return
    const which = `relay ${index + 1} in ${RELAY_LINKS_ENV}`
    const parsed = parseRelayLink(item)
    if (!parsed?.key) {
      options.log.error(`${RELAY_LINKS_ENV} contains an invalid relay link (missing key or URL)`)
      continue
    }
    const existing = options.getOwnRelays().find((entry) => entry.url === parsed.url)
    if (existing) {
      if (
        existing.enabled &&
        existing.pin === parsed.pin &&
        options.getAccessKey(existing.id) === parsed.key
      ) {
        continue
      }
      const updated = await options.updateOwn(
        {
          id: existing.id,
          url: parsed.url,
          key: parsed.key,
          pin: parsed.pin,
          enabled: true,
        },
        options.signal,
      )
      if (stopped(options)) return
      if (updated.ok) options.log.info(`Updated ${which}`)
      else options.log.error(`The ${which} failed its check: ${updated.problem}`)
      continue
    }
    const added = await options.addOwn(
      { url: parsed.url, key: parsed.key, pin: parsed.pin },
      options.signal,
    )
    if (stopped(options)) return
    if (added.ok) options.log.info(`Added ${which}`)
    else options.log.error(`The ${which} failed its check: ${added.problem}`)
  }
}
