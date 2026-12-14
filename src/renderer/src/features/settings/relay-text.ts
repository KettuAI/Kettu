// What Settings › Remote access says of the Kettu relay, from the host's report.

import { useTranslation } from 'react-i18next'
import type { RelayStatus } from '@shared/remote/relay-host'
import { relaySummary, type OwnRelayReport, type RemoteStatus } from '@shared/remote/status'
import { useHostContext } from '@renderer/lib/host-features'
import { useCloudOffHere } from './use-cloud-off-here'

function enabledOwnReports(status: RemoteStatus | null): OwnRelayReport[] {
  const relay = status?.relay
  if (!relay) return []
  if (relay.ownRelays && relay.ownRelays.length > 0) {
    return relay.ownRelays.filter((entry) => entry.enabled !== false)
  }
  return relay.own ? [relay.own] : []
}

/** Whether devices may reach the host through at least one relay (cloud or self-hosted). */
export function relayInUse(status: RemoteStatus | null): boolean {
  return status?.relay?.state === 'on' || enabledOwnReports(status).length > 0
}

/**
 * What the status line says of the relay, or null when it adds nothing, as on this computer while
 * Kettu's cloud is off and no own relay is active.
 */
export function useRelayLine(status: RemoteStatus | null): {
  part: string | null
  problem: { text: string; hint: string; conflict: boolean } | null
  /** What the line says while the relay is still connecting, null when it is not. */
  connecting: string | null
  signInHint: string | null
} {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const cloudOff = useCloudOffHere()
  const relay = status?.relay
  const owns = enabledOwnReports(status)
  const primaryOwn = owns[0] ?? null
  const connectedOwns = owns.filter((entry) =>
    entry.connection ? entry.connection.state === 'connected' : entry.rtt !== null,
  )
  const ownLabel = (entry: OwnRelayReport): string => entry.name?.trim() || relayHostName(entry.url)
  const host = primaryOwn ? ownLabel(primaryOwn) : ''
  const connectedOwnHost = connectedOwns[0] ? ownLabel(connectedOwns[0]) : host
  const officialRelay = cloudOff ? undefined : relay
  const officialStates =
    officialRelay?.state === 'on' ? officialRelay.relays.map((r) => r.connection) : []

  const officialConnected = officialStates.some((c) => c.state === 'connected')
  const ownConnected = connectedOwns.length > 0

  const officialError = officialRelay?.state === 'on' ? firstError(officialRelay.relays) : null
  const officialAuthProblem =
    officialRelay?.state === 'on' ? (officialRelay.authProblem ?? null) : null
  const firstOwnError = (() => {
    for (const entry of owns) {
      const conn = entry.connection
      if (conn && (conn.state === 'retrying' || conn.state === 'refused')) return conn.error
    }
    return null
  })()

  const conflict =
    officialStates.some((c) => c.state === 'conflict') ||
    owns.some((entry) => entry.connection?.state === 'conflict')
  const anyConnected = officialConnected || ownConnected
  const anyConnecting =
    !anyConnected &&
    (officialStates.some((c) => c.state === 'connecting') ||
      owns.some(
        (entry) =>
          entry.connection?.state === 'connecting' || (!entry.connection && entry.rtt === null),
      ))
  const failed =
    !anyConnected &&
    (conflict || officialError !== null || firstOwnError !== null || officialAuthProblem !== null)
  const problemIsOwnOnly =
    owns.length > 0 &&
    !officialError &&
    !officialAuthProblem &&
    (firstOwnError !== null || owns.some((entry) => entry.connection?.state === 'conflict'))
  const error = firstOwnError ?? officialError
  const group = errorGroup(error)

  const summary = cloudOff && owns.length === 0 ? null : relaySummary(relay)
  const part =
    officialConnected && ownConnected
      ? connectedOwns.length > 1
        ? t('remote.status.relaysBothMany', { count: connectedOwns.length })
        : t('remote.status.relaysBoth', { host: connectedOwnHost })
      : ownConnected
        ? connectedOwns.length > 1
          ? t('remote.status.ownRelaysMany', { count: connectedOwns.length })
          : t('remote.status.ownRelay', { host: connectedOwnHost })
        : officialConnected
          ? t('remote.status.relay')
          : null

  return {
    part,
    problem: failed
      ? {
          text: conflict
            ? t('remote.relay.conflict')
            : problemIsOwnOnly
              ? t('remote.relay.own.lineFailed', { host })
              : officialAuthProblem
                ? t(`remote.relay.authFailed.${officialAuthProblem}`)
                : t('remote.relay.failed'),
          hint: conflict
            ? t('remote.relay.conflictHint', onHost)
            : problemIsOwnOnly && group === 'refused'
              ? t('remote.relay.own.refusedHint')
              : officialAuthProblem && !problemIsOwnOnly
                ? t(`remote.relay.authFailedHint.${officialAuthProblem}`)
                : t(`remote.relay.errorHint.${group}`),
          conflict,
        }
      : null,
    connecting: !anyConnecting
      ? null
      : owns.length > 0 && officialStates.length === 0
        ? t('remote.relay.own.connecting', { host })
        : t('remote.relay.connecting'),
    signInHint:
      !cloudOff && officialRelay?.state === 'signed_out' && summary !== 'connected'
        ? t('remote.relay.signInHint', onHost)
        : null,
  }
}

/** A relay's host and port as the page names it, without the scheme. */
export function relayHostName(url: string): string {
  return URL.parse(url)?.host ?? url
}

function firstError(relays: RelayStatus[]): string | null {
  for (const { connection } of relays) {
    if (connection.state === 'retrying' || connection.state === 'refused') return connection.error
  }
  return null
}

/** The few kinds of failure the hint tells apart. */
export function errorGroup(error: string | null): 'refused' | 'busy' | 'unreachable' {
  if (error === 'unauthorized' || error === 'forbidden') return 'refused'
  if (error === 'too_many') return 'busy'
  return 'unreachable'
}
