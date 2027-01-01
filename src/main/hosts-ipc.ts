// IPC handlers for paired hosts, SSH/WSL host routes, discovery, and P2P retry.

import { homedir } from 'node:os'
import { join } from 'node:path'
import { type BrowserWindow, dialog, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { addressKey, parseDirectAddress } from '@shared/remote/address'
import { DEVICE_ID } from '@shared/remote/device'
import {
  accountComputers,
  attachClientKinds,
  parsePairGroup,
  type DiscoveredHosts,
} from '@shared/remote/discovery'
import {
  isHostRelayRoute,
  isHostStartupMode,
  isSshIdleTimeoutMinutes,
  MAX_HOST_ADDRESSES,
  normalizeHostDisplayName,
  parseIdentityFile,
  parseSshAddress,
  parseWslDistroName,
  type HostPairStart,
  type HostRelayRoute,
  type HostsStatus,
  type SshManageAction,
  type SshManageResult,
  type WslManageAction,
  type WslManageResult,
} from '@shared/remote/hosts'
import { parsePairingLink } from '@shared/remote/pairing'
import type { DirectAddress } from '@shared/remote/protocol'
import { isRelayHostId } from '@shared/remote/relay'
import { effectiveDesktopCloudEnabled } from '@shared/settings'
import type { DiscoveredPairOptions, IpcInvokeChannel, IpcInvokeResult } from '@shared/ipc'
import type { Account } from './account'
import { sendEvent } from './events'
import { deviceName, pairingCode } from './host-admin'
import { t } from './i18n'
import { PageOwners } from './page-cleanup'
import type { HostPairingListener, RemoteHost } from './remote-host'
import type { SettingsStore } from './settings'
import { listSshConfigHosts } from './ssh-config'
import { listWslDistros } from './wsl-distros'

/** The longest text a pairing link may be: its version, keys and every address it may carry. */
export const MAX_PAIRING_LINK = 4096

/** A known host's id: untrusted input from the renderer. */
function hostIdArg(value: unknown): string {
  if (typeof value !== 'string' || !DEVICE_ID.test(value)) throw new Error('Not a host id')
  return value
}

/** A local custom display name for a known host, or null to clear back to its hostname. */
function hostDisplayNameArg(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string') {
    throw new Error('"hosts:set-display-name" takes a string or null')
  }
  const trimmed = value.trim()
  if (trimmed === '') return null
  const normalized = normalizeHostDisplayName(trimmed)
  if (!normalized) throw new Error('Invalid host display name')
  return normalized
}

/** The addresses a host is tried at, as the owner edited them: each one once, one at least. */
function hostAddresses(value: unknown): DirectAddress[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_HOST_ADDRESSES) {
    throw new Error(`A host takes 1 to ${MAX_HOST_ADDRESSES} addresses`)
  }
  const addresses = value.map(parseDirectAddress)
  if (addresses.some((address) => address === null)) throw new Error('Not an address')
  const kept = addresses as DirectAddress[]
  if (new Set(kept.map(addressKey)).size !== kept.length) throw new Error('An address is repeated')
  return kept
}

/** Per-host relay route preference, validated at the IPC boundary. */
function hostRelayRouteArg(value: unknown): HostRelayRoute {
  if (!isHostRelayRoute(value)) {
    throw new Error('"hosts:set-relay-route" takes "auto", "own", or "official"')
  }
  return value
}

/** What a window asks of a pairing with a host of the account, or null when it is not that. */
function discoveredPairOptions(value: unknown): DiscoveredPairOptions | null {
  if (typeof value !== 'object' || value === null) return null
  const { group } = value as Record<string, unknown>
  const parsed = group === undefined ? undefined : parsePairGroup(group)
  if (parsed === null) return null
  return parsed ? { group: parsed } : {}
}

export interface HostsIpcDeps {
  settings: SettingsStore
  account: Account
  remoteHost: RemoteHost
  hostsStatus(): HostsStatus
  computerModel(): Promise<string>
}

export type HostsIpcHandle = <C extends IpcInvokeChannel>(
  channel: C,
  arity: number,
  fn: (
    caller: { window: BrowserWindow | null; event: IpcMainInvokeEvent },
    ...args: unknown[]
  ) => IpcInvokeResult<C> | Promise<IpcInvokeResult<C>>,
) => void

export function registerHostsIpc(handle: HostsIpcHandle, deps: HostsIpcDeps): void {
  const { settings, account, remoteHost, hostsStatus, computerModel } = deps

  handle('hosts:status', 0, () => hostsStatus())
  // Each pairing belongs to the page that pasted its link or typed the SSH address, which alone
  // hears it.
  const pairOwners = new PageOwners<WebContents>((id) => remoteHost.closeHostPairing(id))
  const pairFor = async (
    page: WebContents,
    start: (listener: HostPairingListener) => Promise<number | null>,
  ): Promise<HostPairStart> => {
    // One can end before its id is back here.
    let over = false
    const pairId = await start((id, pairing) => {
      over ||= pairing.state === 'added' || pairing.state === 'failed'
      if (over) pairOwners.release(id)
      sendEvent(page, 'hosts:pairing', { pairId: id, pairing })
    })
    if (pairId === null) return { kind: 'unavailable' }
    if (!over) pairOwners.add(pairId, page)
    return { kind: 'pairing', pairId }
  }
  handle('hosts:pair', 2, async ({ event }, value, target): Promise<HostPairStart> => {
    const link = typeof value === 'string' && value.length <= MAX_PAIRING_LINK ? value.trim() : ''
    const payload = parsePairingLink(link)
    if (!payload) return { kind: 'invalid' }
    if (target !== null && target !== undefined) hostIdArg(target)
    const hostId = typeof target === 'string' ? target : undefined
    const publicKey = Buffer.from(payload.hostKey).toString('base64')
    if (publicKey === remoteHost.publicKey) return { kind: 'self' }
    if (hostId !== undefined) {
      const existing = remoteHost.knownHosts.find((entry) => entry.id === hostId)
      if (!existing || existing.publicKey !== publicKey) return { kind: 'other_host' }
    }
    const model = await computerModel()
    return pairFor(event.sender, (listener) => remoteHost.pairHost(link, model, listener, hostId))
  })
  handle('hosts:ssh-config', 0, () => listSshConfigHosts({ known: remoteHost.hosts ?? [] }))
  handle('hosts:add-ssh', 1, async ({ event }, value): Promise<HostPairStart> => {
    const address = parseSshAddress(value)
    if (!address) return { kind: 'invalid' }
    const model = await computerModel()
    return pairFor(event.sender, (listener) => remoteHost.addSshHost(address, model, listener))
  })
  handle('hosts:choose-key-file', 0, async ({ window }) => {
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.chooseSshKey'),
      defaultPath: join(homedir(), '.ssh'),
      properties: ['openFile', 'showHiddenFiles', 'dontAddToRecent'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : parseIdentityFile(result.filePaths[0])
  })
  // Supports both official relays (cloud enabled + signed in) and self-hosted relays (account-free).
  handle('hosts:discover', 0, async (): Promise<DiscoveredHosts> => {
    const cloudEnabled = effectiveDesktopCloudEnabled(settings.get())
    const status = cloudEnabled ? account.status() : null
    const [discovered, clients] = await Promise.all([
      remoteHost.discover(),
      cloudEnabled && status?.state === 'signed-in' ? account.clients().catch(() => null) : null,
    ])
    if (clients && status?.state === 'signed-in') void account.syncClientName()
    if (discovered.state !== 'ok' || !clients || status?.state !== 'signed-in') return discovered
    const computers = accountComputers({
      listed: discovered.hosts,
      // Folded hosts too: one of this account that turned this computer away is still added.
      known: remoteHost.knownHosts.filter((host) => !host.removed),
      clients,
      account: status.account.id,
      now: Date.now(),
    })
    const hosts = attachClientKinds(discovered.hosts, clients)
    return { ...discovered, hosts, computers }
  })
  handle('hosts:pair-discovered', 2, async ({ event }, relayId, value): Promise<HostPairStart> => {
    if (!isRelayHostId(relayId)) return { kind: 'invalid' }
    const options = discoveredPairOptions(value)
    if (!options || (options.group && !options.group.hosts.includes(relayId))) {
      return { kind: 'invalid' }
    }
    const model = await computerModel()
    return pairFor(event.sender, (listener) =>
      remoteHost.pairDiscovered(relayId, model, listener, options.group),
    )
  })
  handle('hosts:pair-match', 3, ({ event }, value, match, reverse) => {
    if (typeof match !== 'boolean' || typeof reverse !== 'boolean') {
      throw new Error('"hosts:pair-match" takes whether they match and whether to let it in here')
    }
    const pairId = pairingCode(value)
    // Only a computer that serves devices itself can let the host it connects to in.
    const letIn = reverse && settings.get().remote.enabled
    if (pairOwners.owns(pairId, event.sender)) remoteHost.matchHostPairing(pairId, match, letIn)
  })
  handle('hosts:pair-close', 1, ({ event }, value) => {
    const pairId = pairingCode(value)
    if (!pairOwners.owns(pairId, event.sender)) return
    pairOwners.release(pairId)
    remoteHost.closeHostPairing(pairId)
  })
  handle('hosts:rename', 2, (_, id, name) =>
    remoteHost.renameOnHost(hostIdArg(id), deviceName(name)) ? null : 'not_connected',
  )
  handle('hosts:set-display-name', 2, (_, id, name) =>
    remoteHost.setHostDisplayName(hostIdArg(id), hostDisplayNameArg(name)) ? null : 'unknown_host',
  )
  handle('hosts:set-addresses', 2, (_, id, addresses) =>
    remoteHost.setHostAddresses(hostIdArg(id), hostAddresses(addresses)) ? null : 'unknown_host',
  )
  handle('hosts:set-relay-route', 2, (_, id, route) =>
    remoteHost.setHostRelayRoute(hostIdArg(id), hostRelayRouteArg(route)) ? null : 'unknown_host',
  )
  handle('hosts:remove', 1, (_, id) =>
    remoteHost.removeHost(hostIdArg(id)) ? null : 'unknown_host',
  )
  handle('hosts:disconnect', 1, (_, id) =>
    remoteHost.disconnectHost(hostIdArg(id)) ? null : 'unknown_host',
  )
  handle('hosts:retry', 0, () => remoteHost.resume({ retry: true }))
  handle('hosts:retry-p2p', 1, (_, id) =>
    remoteHost.retryP2p(id === null || id === undefined ? null : hostIdArg(id)),
  )
  handle('hosts:measure-relays', 0, () => remoteHost.measureClientRelays())
  const manageSsh = (id: unknown, action: SshManageAction): Promise<SshManageResult> =>
    remoteHost.manageSshHost(hostIdArg(id), action)
  handle('hosts:update-ssh', 1, (_, id) => manageSsh(id, { kind: 'update' }))
  handle('hosts:change-ssh', 2, (_, id, value) => {
    const address = parseSshAddress(value)
    if (!address) throw new Error('"hosts:change-ssh" takes an SSH address')
    return manageSsh(id, { kind: 'address', address })
  })
  handle('hosts:reconnect', 1, (_, id) => manageSsh(id, { kind: 'reconnect' }))
  handle('hosts:set-ssh-startup', 2, (_, id, startup) => {
    if (!isHostStartupMode(startup)) throw new Error('"hosts:set-ssh-startup" takes a startup mode')
    return manageSsh(id, { kind: 'startup', startup })
  })
  handle('hosts:set-ssh-idle-timeout', 2, (_, id, minutes) => {
    if (!isSshIdleTimeoutMinutes(minutes)) throw new Error('"hosts:set-ssh-idle-timeout" invalid')
    return manageSsh(id, { kind: 'idle_timeout', minutes })
  })
  handle('hosts:uninstall', 2, (_, id, data) => {
    if (typeof data !== 'boolean') throw new Error('"hosts:uninstall" takes whether to delete data')
    return manageSsh(id, { kind: 'uninstall', data })
  })
  handle('hosts:wsl-distros', 0, () => listWslDistros({ known: remoteHost.hosts ?? [] }))
  handle(
    'hosts:add-wsl',
    2,
    async ({ event }, distroValue, startupValue): Promise<HostPairStart> => {
      const distro = parseWslDistroName(distroValue)
      if (!distro) return { kind: 'invalid' }
      const startup = isHostStartupMode(startupValue) ? startupValue : 'on_launch'
      const model = await computerModel()
      return pairFor(event.sender, (listener) =>
        remoteHost.addWslHost(distro, startup, model, listener),
      )
    },
  )
  const manageWsl = (id: unknown, action: WslManageAction): Promise<WslManageResult> =>
    remoteHost.manageWslHost(hostIdArg(id), action)
  handle('hosts:update-wsl', 1, (_, id) => manageWsl(id, { kind: 'update' }))
  handle('hosts:wake-wsl', 1, (_, id) => manageWsl(id, { kind: 'wake' }))
  handle('hosts:disconnect-wsl', 1, (_, id) => manageWsl(id, { kind: 'disconnect' }))
  handle('hosts:set-wsl-startup', 2, (_, id, startup) => {
    if (!isHostStartupMode(startup)) throw new Error('"hosts:set-wsl-startup" takes a startup mode')
    return manageWsl(id, { kind: 'startup', startup })
  })
  handle('hosts:uninstall-wsl', 2, (_, id, data) => {
    if (typeof data !== 'boolean') throw new Error('"hosts:uninstall-wsl" takes a boolean')
    return manageWsl(id, { kind: 'uninstall', data })
  })
}
