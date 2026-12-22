import type { TFunction } from 'i18next'
import { compareVersions } from '@shared/market-publish'
import { platformName } from '@shared/platform'
import { addressText, isLocalHost } from '@shared/remote/address'
import {
  hostDisplayName,
  hostOriginalName,
  nextRemoteHostName,
  normalizeHostDisplayName,
  type ClientRelayNodes,
  type HostChangeFailure,
  type HostRelayRoute,
  type HostStatus,
} from '@shared/remote/hosts'
import type { DirectAddress } from '@shared/remote/protocol'
import { hostOwnRelay, RELAY_URL, trustedRelay } from '@shared/remote/relay'
import { localizedRegionName } from '@shared/remote/relay-regions'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { isRelayPage, isWeb } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'
import type { WebHost } from '@renderer/stores/web-host'
import { relayHostName } from './relay-text'
import {
  buildHostRelayChain,
  classifyHostActiveRoute,
  hostHasMultiRelay,
  relayHostLabel,
  type HostRelayChainItem,
} from './relay-ui-model'

export { platformName }

/** A direct address as its path: the same network for a private one, direct for the rest. */
function directAt(t: TFunction<'settings'>, address: DirectAddress): string {
  const text = addressText(address)
  return isLocalHost(address.host)
    ? t('hosts.via.lanAt', { address: text })
    : t('hosts.via.directAt', { address: text })
}

export type ConfiguredRelay =
  | { kind: 'kettu' }
  | { kind: 'own'; host: string }
  | { kind: 'both'; host: string }
  | { kind: 'none' }

/** Resolves the runtime official relay origin from client relay nodes or build config. */
export function mainRelayOrigin(relayNodes?: ClientRelayNodes | null): string | null {
  const official = relayNodes?.official
  const main = official?.find((node) => node.id === 'main')
  if (main) return main.url
  if (typeof __KETTU_RELAY_URL__ === 'string' && __KETTU_RELAY_URL__) {
    return __KETTU_RELAY_URL__
  }
  return official?.[0]?.url ?? null
}

/**
 * The relays configured for a non-SSH host, whether it is online or offline: the Kettu relay,
 * the owner's own relay, both alongside each other, or none (direct only).
 */
export function configuredRelay(
  host: Pick<HostStatus, 'relay' | 'connection'>,
  mainRelayUrl?: string | null,
): ConfiguredRelay {
  const { connection, relay } = host
  if (relay) {
    const main = mainRelayUrl || mainRelayOrigin() || RELAY_URL
    const own = hostOwnRelay(relay, main)
    const hasOfficial = relay.urls.some((url) => trustedRelay(url, main))
    if (own && hasOfficial) return { kind: 'both', host: relayHostName(own.url) }
    if (own) return { kind: 'own', host: relayHostName(own.url) }
    if (hasOfficial) return { kind: 'kettu' }
  }
  if (connection.state === 'online' && 'relay' in connection) {
    return connection.own
      ? { kind: 'own', host: relayHostName(connection.relay) }
      : { kind: 'kettu' }
  }
  return { kind: 'none' }
}

/** Localized short label for a host relay chain item (Official / Community / Self-hosted alias). */
export function hostChainItemLabel(t: TFunction<'settings'>, item: HostRelayChainItem): string {
  if (item.kind === 'official') return t('hosts.via.officialRelay')
  if (item.kind === 'community') return t('hosts.via.communityRelay')
  const name = item.name?.trim()
  const host = item.origin ? relayHostLabel(item.origin) : item.slot
  return name ? name : host
}

/**
 * How a host is reached: over SSH at the address the user typed, through Quality Relay Pool,
 * Sponsor Relay Pool, Self-hosted relay, P2P, or direct. When offline, reflects the host's
 * configured relays instead of assuming direct only.
 */
export function routeText(
  t: TFunction<'settings'>,
  host: Pick<HostStatus, 'connection' | 'ssh' | 'wsl' | 'relay' | 'relayRoute'>,
  mainRelayUrl: string | null | undefined,
  relayNodes: ClientRelayNodes | null | undefined,
): string {
  if (host.ssh) return t('hosts.via.sshAt', { target: host.ssh.target })
  if (host.wsl) return t('hosts.via.wslAt', { distro: host.wsl.distro })
  const { connection } = host
  if (connection.state !== 'online') {
    const chain = buildHostRelayChain(host, relayNodes, mainRelayUrl)
    if (chain.length === 0) return t('hosts.via.noRelay')
    if (chain.length === 1) {
      const only = chain[0]!
      if (only.kind === 'official') return t('hosts.via.officialRelay')
      if (only.kind === 'community') return t('hosts.via.communityRelay')
      return t('hosts.via.ownRelayAt', { host: hostChainItemLabel(t, only) })
    }
    return t('hosts.via.multiRelayCount', { count: chain.length })
  }
  if ('peer' in connection) return t('hosts.via.p2p')
  if (!('relay' in connection)) return directAt(t, connection.address)

  const classified = classifyHostActiveRoute(host, relayNodes, mainRelayUrl)
  if (classified.kind === 'own') {
    const label = classified.ownName?.trim() || relayHostName(connection.relay)
    return t('hosts.via.ownRelayAt', { host: label })
  }
  const locale = currentLocale()
  const region =
    localizedRegionName(connection.region, connection.regionNames, locale) ??
    (classified.cloudNode
      ? classified.cloudNode.id === 'main'
        ? t('remote.relay.regionMain')
        : localizedRegionName(classified.cloudNode.name, classified.cloudNode.names, locale)
      : null)
  if (classified.kind === 'official') {
    return region ? t('hosts.via.officialAt', { region }) : t('hosts.via.officialRelay')
  }
  return region ? t('hosts.via.communityAt', { region }) : t('hosts.via.communityRelay')
}

/** The route alone, as the sidebar names it beside a host online. */
export function routeName(
  t: TFunction<'settings'>,
  host: Pick<HostStatus, 'ssh' | 'wsl' | 'connection' | 'relay' | 'relayRoute'>,
  relayNodes: ClientRelayNodes | null | undefined,
): string {
  if (host.ssh) return t('hosts.via.ssh')
  if (host.wsl) return t('hosts.via.wsl')
  const { connection } = host
  if (connection.state !== 'online') return t('hosts.via.direct')
  if ('peer' in connection) return t('hosts.via.p2p')
  if ('relay' in connection) {
    if (connection.own) return t('hosts.via.ownRelay')
    const kind = classifyHostActiveRoute(host, relayNodes, mainRelayOrigin(relayNodes)).kind
    return t(kind === 'official' ? 'hosts.via.officialRelay' : 'hosts.via.communityRelay')
  }
  return isLocalHost(connection.address.host) ? t('hosts.via.lan') : t('hosts.via.direct')
}

export interface HostRouteBadgeInfo {
  label: string
  tone: 'success' | 'primary' | 'neutral'
  rtt: number | null
  isFailover?: boolean
}

/**
 * Compact route badge for an online host in Settings › Computers and its detail page.
 * Cloud relays display localized region names and tier labels without exposing raw domains/IPs.
 */
export function hostRouteBadge(
  t: TFunction<'settings'>,
  host: Pick<HostStatus, 'ssh' | 'wsl' | 'connection' | 'relay' | 'relayRoute'>,
  relayNodes: ClientRelayNodes | null | undefined,
): HostRouteBadgeInfo | null {
  const { connection } = host
  if (connection.state !== 'online') return null
  if (host.ssh) return { label: t('hosts.via.ssh'), tone: 'success', rtt: null }
  if (host.wsl) return { label: t('hosts.via.wsl'), tone: 'success', rtt: null }
  if ('peer' in connection) {
    return { label: t('hosts.via.p2p'), tone: 'success', rtt: null }
  }
  if (!('relay' in connection)) {
    return {
      label: isLocalHost(connection.address.host)
        ? t('hosts.via.lanDirect')
        : t('hosts.via.direct'),
      tone: 'success',
      rtt: null,
    }
  }
  const classified = classifyHostActiveRoute(host, relayNodes, mainRelayOrigin(relayNodes))
  if (classified.kind === 'own') {
    const label = classified.ownName?.trim()
      ? t('hosts.via.ownRelayShort', { name: classified.ownName.trim() })
      : t('hosts.via.ownRelay')
    return {
      label,
      tone: 'primary',
      rtt: classified.rtt,
      isFailover: classified.isFailover,
    }
  }
  const locale = currentLocale()
  const region =
    localizedRegionName(connection.region, connection.regionNames, locale) ??
    (classified.cloudNode
      ? classified.cloudNode.id === 'main'
        ? t('remote.relay.regionMain')
        : localizedRegionName(classified.cloudNode.name, classified.cloudNode.names, locale)
      : null)
  if (classified.kind === 'official') {
    return {
      label: region ? t('hosts.via.officialShort', { region }) : t('hosts.via.officialRelay'),
      tone: 'success',
      rtt: classified.rtt,
      isFailover: classified.isFailover,
    }
  }
  return {
    label: region ? t('hosts.via.communityShort', { region }) : t('hosts.via.communityRelay'),
    tone: 'success',
    rtt: classified.rtt,
    isFailover: classified.isFailover,
  }
}

/** Whether a non-SSH host has two or more relay choices configured. */
export function hostHasDualRelay(
  host: Pick<HostStatus, 'ssh' | 'relay' | 'connection'>,
  mainRelayUrl: string | null | undefined,
  relayNodes: ClientRelayNodes | null | undefined,
): boolean {
  return hostHasMultiRelay(host, relayNodes, mainRelayUrl)
}

/** Localized label for a per-host relay route preference. */
export function hostRelayRouteLabel(
  t: TFunction<'settings'>,
  route: HostRelayRoute,
  host?: Pick<HostStatus, 'ssh' | 'relay' | 'connection'>,
  relayNodes?: ClientRelayNodes | null,
): string {
  if (route === 'follow') return t('hosts.page.relayPreference.follow')
  if (route === 'auto') return t('hosts.page.relayPreference.auto')
  if (route === 'prefer:official' || route === 'official') {
    return t('hosts.page.relayPreference.preferTarget', {
      target: t('hosts.via.officialRelay'),
    })
  }
  if (route === 'prefer:community') {
    return t('hosts.page.relayPreference.preferTarget', {
      target: t('hosts.via.communityRelay'),
    })
  }
  if (route.startsWith('prefer:own:')) {
    const origin = route.slice('prefer:own:'.length)
    const chain = host ? buildHostRelayChain(host, relayNodes, mainRelayOrigin(relayNodes)) : []
    const matched = chain.find((item) => item.origin === origin)
    const label = matched?.name?.trim() || relayHostLabel(origin)
    return t('hosts.page.relayPreference.preferTarget', { target: label })
  }
  return t('hosts.page.relayPreference.own')
}

const SEP = ' \u00b7 '

/** Whether a remote host's reported Kettu/daemon version is strictly older than this computer's. */
export function isOlderHostVersion(
  hostVersion: string | null | undefined,
  selfVersion: string | null | undefined,
): boolean {
  const remote = hostVersion?.trim() ?? ''
  const local = selfVersion?.trim() ?? ''
  if (!remote || !local) return false
  return compareVersions(remote, local) < 0
}

/** Formatted Kettu version string for a host, or null when no version is known. */
export function hostVersionText(
  t: TFunction<'settings'>,
  version: string | null | undefined,
  selfVersion?: string | null,
  stopped = false,
): string | null {
  const trimmed = version?.trim() ?? ''
  if (!trimmed) return null
  if (!stopped && isOlderHostVersion(trimmed, selfVersion)) {
    return t('hosts.versionOlder', { version: trimmed })
  }
  return t('hosts.version', { version: trimmed })
}

/**
 * Computes the next local display name for a remote host: clears back to null when blank or
 * identical to the host's reported hostname.
 */
export function nextHostDisplayName(
  currentDisplayName: string | undefined,
  hostname: string,
  draft: string,
): { changed: boolean; value: string | null } {
  const normalized = normalizeHostDisplayName(draft)
  const value = normalized === null || normalized === hostname ? null : normalized
  return { changed: value !== (currentDisplayName ?? null), value }
}

/**
 * Clearly labeled original hostname shown when a custom local display name overrides it, or null
 * when no custom display name is active.
 */
export function hostOriginalNameText(
  t: TFunction<'settings'>,
  originalHostname: string | null | undefined,
): string | null {
  const trimmed = originalHostname?.trim()
  return trimmed ? t('hosts.hostname', { hostname: trimmed }) : null
}

/**
 * Renames a paired computer across all platforms by updating its canonical `remote.name` via
 * `settings.update` (so the host broadcasts `host.renamed` to every paired desktop and mobile
 * device), then clears any legacy local `displayName` override.
 */
export async function renameRemoteHost(
  t: TFunction<'settings'>,
  host: Pick<HostStatus, 'id' | 'name' | 'displayName' | 'systemName' | 'connection'>,
  draft: string,
): Promise<string | null> {
  const next = nextRemoteHostName(host, draft)
  if (!next.changed) return null
  if (host.connection.state !== 'online') {
    return t('hosts.failed.not_connected', { name: hostDisplayName(host) })
  }
  try {
    await window.kettu.hosts.request(host.id, 'settings.update', {
      patch: { remote: { name: next.value } },
    })
    if (host.displayName !== undefined) {
      await window.kettu.hosts.setDisplayName(host.id, null)
    }
    return null
  } catch (error) {
    return errorMessage(error)
  }
}

/** The line under a host's name in Settings > Computers: route, version, and original hostname (if renamed). */
export function hostRowLine(
  t: TFunction<'settings'>,
  host: Pick<
    HostStatus,
    | 'name'
    | 'displayName'
    | 'systemName'
    | 'version'
    | 'connection'
    | 'ssh'
    | 'wsl'
    | 'relay'
    | 'relayRoute'
  >,
  selfVersion: string | null | undefined,
  mainRelayUrl: string | null | undefined,
  relayNodes: ClientRelayNodes | null | undefined,
): string {
  const original = hostOriginalName(host)
  const version = hostVersionText(t, host.version, selfVersion, host.connection.state === 'stopped')
  return [routeText(t, host, mainRelayUrl, relayNodes), version, hostOriginalNameText(t, original)]
    .filter((part): part is string => !!part)
    .join(SEP)
}

/** The line under a host's name for search indexing: system, version, route, and original hostname (if renamed). */
export function hostLine(
  t: TFunction<'settings'>,
  host: HostStatus,
  mainRelayUrl: string | null | undefined,
  relayNodes: ClientRelayNodes | null | undefined,
): string {
  const original = hostOriginalName(host)
  return [
    platformName(host.platform),
    hostVersionText(t, host.version),
    routeText(t, host, mainRelayUrl, relayNodes),
    hostOriginalNameText(t, original),
  ]
    .filter((part): part is string => !!part)
    .join(SEP)
}

// Read when the text is made; the switch changes rarely and Settings redraws when it does.
const cloudOff = (): boolean => !isWeb && !useSettingsStore.getState().settings.cloud.enabled

/** Whether a host is online, and when it last was while it is not. */
export function connectionText(
  t: TFunction<'settings'>,
  host: Pick<HostStatus, 'connection' | 'lastOnlineAt'>,
  now = Date.now(),
): string {
  const { connection } = host
  switch (connection.state) {
    case 'online':
      return t('hosts.state.online')
    case 'connecting':
      return t('hosts.state.connecting')
    case 'offline':
      if (connection.disconnected) return t('hosts.state.disconnected')
      if (connection.wslPaused) {
        return t(`hosts.state.wsl.${connection.wslPaused}`)
      }
      // Every relay saying the host is not signed in is as offline as no answer at all, and so
      // is any relay reason while this computer keeps off Kettu's cloud.
      if (connection.relay && connection.relay !== 'host_offline' && !cloudOff()) {
        return t(`hosts.state.relay.${connection.relay}`)
      }
      return host.lastOnlineAt === null
        ? t('hosts.state.offline')
        : t('hosts.state.offlineSince', { ago: mediumAgo(host.lastOnlineAt, now) })
    case 'stopped':
      return t(`hosts.state.${connection.reason}`)
  }
}

/** Changes a host through main: null once done, else what to show for it. */
export async function changeHost(
  t: TFunction<'settings'>,
  host: Pick<HostStatus, 'name' | 'displayName'>,
  change: () => Promise<HostChangeFailure | null>,
): Promise<string | null> {
  try {
    const failure = await change()
    return failure === null ? null : t(`hosts.failed.${failure}`, { name: hostDisplayName(host) })
  } catch (error) {
    return errorMessage(error)
  }
}

/** The line under the host's name: its system, Kettu's version, and the page's address. */
export function webHostLine(t: TFunction<'settings'>, host: WebHost): string {
  return [
    host.platform && platformName(host.platform),
    host.version && t('hosts.version', { version: host.version }),
    host.address
      ? directAt(t, host.address)
      : t(isRelayPage ? 'hosts.via.ownRelay' : 'hosts.via.relay'),
  ]
    .filter((part): part is string => !!part)
    .join(' · ')
}
