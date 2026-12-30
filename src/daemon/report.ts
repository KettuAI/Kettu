// What `kettu status`, `kettu devices` and `kettu terminal` print.

import { platformName } from '@shared/platform'
import type { DiscoveryRequestEvent } from '@shared/remote/discovery'
import type { RelayStatus } from '@shared/remote/relay-host'
import type { RelayReport } from '@shared/remote/status'
import type { DaemonStatus, DeviceSummary, HostStatus } from './control'
import { directLine } from './direct'

/** Why a relay did not sign the host in, as Settings says it. */
const RELAY_ERRORS: Record<string, string> = {
  unauthorized: 'it refused the key or the sign-in',
  forbidden: 'it refused the account',
  too_many: 'too many connections',
  unreachable: 'it cannot be reached',
  no_answer: 'it stopped answering',
  replaced: 'another copy of Kettu signed in as this computer',
}

function relayLine({ connection }: Pick<RelayStatus, 'connection'>): string {
  switch (connection.state) {
    case 'connecting':
      return 'connecting'
    case 'connected':
      return 'connected'
    case 'conflict':
      return (
        'stopped: another copy of Kettu signs in as this computer; ' +
        'Retry in Settings › Remote control, or restart the daemon'
      )
    case 'retrying':
    case 'refused':
      return `retrying, ${RELAY_ERRORS[connection.error] ?? `closed (${connection.error})`}`
  }
}

/** The rows `kettu status` shows for the relay: one per region while it is used. */
function cloudRows(relay: RelayReport): [string, string][] {
  if (!relay) return []
  if (relay.state === 'off') return [['Kettu relay', 'off, devices connect directly']]
  if (relay.state === 'signed_out') {
    if (relay.accountProblem) return [['Kettu relay', 'off, it needs an account']]
    return [['Kettu relay', 'not signed in; kettu login reaches this computer from anywhere']]
  }
  if (relay.relays.length === 0) return [['Kettu relay', 'starting']]
  return relay.relays.map((entry) => [`Relay ${entry.id}`, relayLine(entry)])
}

/** The rows `kettu status` shows for cloud relays and active self-hosted relays. */
export function relayRows(relay: RelayReport | undefined): [string, string][] {
  if (!relay) return []
  const list = relay.ownRelays?.length ? relay.ownRelays : relay.own ? [relay.own] : []
  const own = list
    .filter((e) => e.enabled !== false)
    .map((o): [string, string] => {
      const st = o.connection
        ? relayLine({ connection: o.connection })
        : o.rtt !== null
          ? 'connected'
          : 'connecting'
      const parts = [o.url, st, ...(o.rtt !== null && st === 'connected' ? [`${o.rtt} ms`] : [])]
      if (o.version) parts.push(`relay ${o.version}`)
      if (o.pinned) parts.push('certificate pinned')
      return [`Self-hosted relay${o.name || o.id ? ` ${o.name || o.id}` : ''}`, parts.join(', ')]
    })
  if (relay.state === 'off' && own.length > 0) return own
  return [...cloudRows(relay), ...own]
}

function host(status: HostStatus): string {
  const restarted =
    status.restarts > 0
      ? `, restarted ${status.restarts} time${status.restarts > 1 ? 's' : ''}`
      : ''
  switch (status.state) {
    case 'idle':
      return 'not started'
    case 'starting':
      return `starting${restarted}`
    case 'ready':
      return `ready (pid ${status.pid}${restarted})`
    case 'waiting':
      return `restarting${restarted}`
    case 'failed':
      return `failed, it exited too often${restarted}`
    case 'stopping':
      return 'stopping'
    case 'stopped':
      return 'stopped'
  }
}

function rows(entries: [string, string][]): string {
  const width = Math.max(...entries.map(([label]) => label.length)) + 1
  return entries.map(([label, value]) => `${`${label}:`.padEnd(width)} ${value}`).join('\n')
}

/** `account`: the line `accountLine` gives. */
export function runningReport(status: DaemonStatus, account: string): string {
  const how = status.service ? 'as a service' : 'in the foreground'
  const state = status.stopping ? 'is stopping' : `is running ${how}`
  const key =
    status.key.private === null
      ? `not made yet, it goes in ${status.key.path}`
      : status.key.private
        ? `in a file only you can read, ${status.key.path}`
        : `in a file others can read too, ${status.key.path}`
  const devices =
    status.connectedDevices === null
      ? 'unknown, remote access is not running'
      : String(status.connectedDevices)
  const pairedHosts =
    status.remoteHosts === undefined
      ? null
      : status.remoteHosts.total === 0
        ? '0'
        : `${status.remoteHosts.online} online / ${status.remoteHosts.total} total`
  return `Kettu daemon ${status.version} ${state} (pid ${status.pid})
${rows([
  ['Data folder', status.dataPath],
  ...(status.settingsWarning ? ([['Settings', status.settingsWarning]] as [string, string][]) : []),
  ['Private key', key],
  ['Agent host', host(status.hosts.agent)],
  ['Terminal host', host(status.hosts.terminal)],
  ['Remote host', host(status.hosts.remote)],
  ['Connected devices', devices],
  ...(pairedHosts !== null ? ([['Paired hosts', pairedHosts]] as [string, string][]) : []),
  ['Direct connections', directLine(status.direct)],
  ...(status.proxyWarning ? ([['Proxy', status.proxyWarning]] as [string, string][]) : []),
  ...relayRows(status.relay),
  ...(status.webRemoteAdmin !== undefined
    ? ([
        ['Web remote admin', status.webRemoteAdmin ? 'on (relays, discovery, pairing)' : 'off'],
      ] as [string, string][])
    : []),
  [
    'Account',
    status.relay?.state === 'signed_out' && status.relay.accountProblem
      ? `cannot be used: ${status.relay.accountProblem}`
      : account,
  ],
])}
${status.debug ? debugReport(status.debug) : ''}`
}

/** A debug run's inspectors, which anything on this computer can connect to without a password. */
function debugReport(debug: NonNullable<DaemonStatus['debug']>): string {
  const inspectors = debug.inspectors.map(({ name, url }): [string, string] => [name, url])
  return `
Debug mode is on until the next restart. Its inspectors listen on 127.0.0.1 without a password:
${rows(inspectors.length > 0 ? inspectors : [['Inspectors', 'none open yet']])}
${debug.file ? `They are also listed in ${debug.file}.\n` : ''}`
}

export interface ActiveSystemdServiceHint {
  activeState: string
  subState: string | null
  mainPid: number | null
}

export function stoppedReport(
  version: string,
  dataPath: string,
  account: string,
  activeService?: ActiveSystemdServiceHint | null,
  settingsWarning?: string | null,
): string {
  const stateDetail = activeService
    ? activeService.subState
      ? `${activeService.activeState} (${activeService.subState})`
      : activeService.activeState
    : null
  const pidDetail = activeService?.mainPid ? `, pid ${activeService.mainPid}` : ''
  const entries: [string, string][] = [
    ['Version', version],
    ['Data folder', dataPath],
    ...(settingsWarning ? ([['Settings', settingsWarning]] as [string, string][]) : []),
    ...(stateDetail
      ? ([['Systemd service', `kettu.service is ${stateDetail}${pidDetail}`]] as [string, string][])
      : []),
    ['Account', account],
  ]
  const note = stateDetail
    ? '\nNote: kettu.service is active in systemd, but no daemon answered on the control socket\n' +
      'in this data folder. Check `journalctl --user -u kettu` or set KETTU_DAEMON_DATA to\n' +
      "the running service's data folder rather than reinstalling the service.\n"
    : ''
  return `Kettu daemon is not running
${rows(entries)}
${note}`
}

export function devicesReport(devices: DeviceSummary[], now: number): string {
  if (devices.length === 0) return 'No devices are paired with this computer.\n'
  const table = [
    ['ID', 'NAME', 'KIND', 'PLATFORM', 'LAST CONNECTED'],
    ...devices.map((device) => [
      device.id,
      device.name,
      device.kind,
      platformName(device.platform),
      device.otherAccount
        ? 'another account'
        : device.connected
          ? 'connected now'
          : since(device.lastConnectedAt, now),
    ]),
  ]
  const widths = table[0]!.map((_, column) => Math.max(...table.map((row) => row[column]!.length)))
  return (
    table
      .map((row) =>
        row
          .map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!)))
          .join('  '),
      )
      .join('\n') + '\n'
  )
}

/**
 * What `kettu requests` shows of the device of the account that asks to be added; `added` once the
 * owner said add and only the device's confirmation is left.
 */
export function requestReport(
  pending: { event: DiscoveryRequestEvent; added: boolean; addedName?: string } | null,
  now: number,
): string {
  const request = pending?.event.request
  if (!pending || request?.state !== 'confirm') {
    return (
      'No device of your Kettu account asks to be added.\n' +
      'Run `kettu requests --watch` (or `kettu pair`) to wait for incoming requests.\n'
    )
  }
  const { device, code, expiresAt, deviceConfirmed } = request
  const about = [device.model, platformName(device.platform)]
    .filter((part) => part !== '')
    .join(', ')
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  const left = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  const addedAs = pending.addedName ?? device.name
  return [
    `${device.name}${about ? ` (${about})` : ''} asks to be added to this computer.`,
    `Code: ${code.slice(0, 3)} ${code.slice(3)}`,
    pending.added
      ? `Added as ${addedAs}, waiting for ${device.name} to confirm the code.`
      : deviceConfirmed
        ? 'Its user confirmed the code.'
        : 'Its user has not confirmed the code yet.',
    pending.added
      ? 'You can still rename it before confirmation: kettu requests add <name>.'
      : `Answer within ${left}: kettu requests add [<name>], or kettu requests reject.`,
    device.known ? 'This device was added before.' : '',
  ]
    .filter((line) => line !== '')
    .join('\n')
    .concat('\n')
}

function since(at: number | null, now: number): string {
  if (at === null) return 'never'
  const minutes = Math.floor(Math.max(0, now - at) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  return `${Math.floor(hours / 24)} d ago`
}

/** Whether devices may use the terminal, as Settings › Remote access says it in the app. */
export function terminalReport(allowed: boolean): string {
  return allowed
    ? 'Paired devices may use the terminal: they can run any command on this computer, beyond what\n' +
        'an agent asks to run. To take access away from a device, find its id with kettu devices and\n' +
        'run kettu devices remove <id>.\n'
    : 'Devices may not use the terminal. kettu terminal on lets them.\n'
}

/** Whether paired web clients may manage this daemon's relays, discovery, and device pairing. */
export function webAdminReport(enabled: boolean): string {
  return enabled
    ? "Web remote admin is on: paired web clients can manage this host's relays, discovery,\n" +
        'and device pairing in Settings > Remote access. Run `kettu web-admin off` to disable.\n'
    : 'Web remote admin is off: paired web clients see remote access settings as read-only.\n' +
        'Run `kettu web-admin on` to allow web management of relays, discovery, and pairing.\n'
}
