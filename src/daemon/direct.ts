// `kettu direct`: the port and the addresses devices connect to directly, as Settings shows them in
// the app, and a change of the port after the app's warning.

import { setTimeout as delay } from 'node:timers/promises'
import type { DirectStatus, DirectUnavailable } from '@shared/host-control'
import { addressKey, addressText } from '@shared/remote/address'
import { listenText } from '@shared/remote/listen'
import type { DirectAddress } from '@shared/remote/protocol'
import { ControlError, type ControlClient, type DaemonStatus, type DirectReport } from './control'
import { DIRECT_LISTEN_ENV } from './env-settings'

/** Why the port could not be opened, as the app says it. */
const CANNOT_LISTEN: Record<DirectUnavailable['reason'], string> = {
  port_in_use: 'another program is using it',
  not_permitted: 'the system did not allow it',
  address_missing: 'no address picked to listen on is there now',
  other: 'something on this computer kept Kettu from it',
}

/** The line `kettu status` shows for direct connections. */
export function directLine(status: DirectStatus | null): string {
  if (!status) return 'unknown, remote access is not running'
  switch (status.state) {
    case 'off':
      return 'off'
    case 'failed':
      return `cannot listen on port ${status.port}, ${CANNOT_LISTEN[status.reason]}`
    case 'listening':
      return status.addresses.length === 0
        ? `listening on port ${status.port}, no private or VPN address found yet`
        : `listening on port ${status.port} at ${status.addresses.map(addressText).join(', ')}`
  }
}

function list(addresses: DirectAddress[], label: (address: DirectAddress) => string): string {
  const shown = addresses.map(addressText)
  const width = Math.max(...shown.map((text) => text.length))
  return shown
    .map((text, index) => `  ${text.padEnd(width)}  ${label(addresses[index]!)}`.trimEnd())
    .join('\n')
}

/** What `findAddresses` leaves out, said where the port is open on those addresses too. */
const LEFT_OUT =
  'Not listed: loopback, link-local, public and 198.18.0.0/15 addresses, container and VM bridges.\n'

/** What `kettu direct` prints: the port and the addresses devices try, or why nothing listens. */
export function directReport(report: DirectReport): string {
  const { status, own } = report
  const webLine =
    report.web === true
      ? 'LAN HTTP web client: on (cleartext HTTP without HTTPS; trusted network or VPN only).\n'
      : 'LAN HTTP web client: off (enable on a trusted network or VPN with kettu direct web on).\n'
  const listenLine = report.listenEnvInvalid
    ? `${DIRECT_LISTEN_ENV} is invalid, so direct connections do not listen for this run.\n` +
      `Fix or unset ${DIRECT_LISTEN_ENV} (use all, or comma-separated interfaces and IP addresses), or run kettu direct listen <name>|all.\n`
    : report.listen
      ? report.listen.length > 0
        ? `Listens only on: ${report.listen.map(listenText).join(', ')}.\n`
        : 'Nothing is picked to listen on; pick with kettu direct listen <name>, or all.\n'
      : ''
  const waiting = (status && 'unavailable' in status ? (status.unavailable ?? []) : [])
    .map(
      ({ target, reason }) =>
        `  ${target}: ${reason === 'address_missing' ? 'not there now; it is used once it is back' : CANNOT_LISTEN[reason]}\n`,
    )
    .join('')
  const missing = waiting ? `Not listening on:\n${waiting}` : ''
  const yours = own.length > 0 ? `Your addresses:\n${list(own, () => '')}\n` : ''
  if (!status) {
    return (
      `Remote access is not running, so direct connections do not listen; the port is ${report.port}.\n` +
      listenLine +
      webLine +
      yours
    )
  }
  switch (status.state) {
    case 'off':
      return `Direct connections are off.\n${webLine}${yours}`
    case 'failed':
      if (status.reason === 'address_missing') {
        return (
          `Direct connections do not listen: ${CANNOT_LISTEN.address_missing}.\n` +
          listenLine +
          missing +
          'They never widen to every address by themselves; kettu direct listen all does.\n' +
          webLine +
          yours
        )
      }
      return (
        `Direct connections cannot listen on port ${status.port}: ${CANNOT_LISTEN[status.reason]}.\n` +
        `Pick another port with kettu direct port <port>, or try this one again with\n` +
        `kettu direct port ${status.port}.\n` +
        listenLine +
        missing +
        webLine +
        yours
      )
    case 'listening': {
      // With nothing picked the port is open on more addresses than the list holds.
      const everywhere = !report.listen
      const where = everywhere ? 'Listens on every address of this computer.\n' : listenLine
      const leftOut = everywhere ? LEFT_OUT : ''
      const head = `Direct connections listen on port ${status.port}.\n${where}${missing}${webLine}`
      if (status.addresses.length === 0) {
        return (
          head +
          'No private or VPN address found yet; add one of your own with\n' +
          'kettu direct add <host>:<port>.\n' +
          leftOut
        )
      }
      const owned = new Set(own.map(addressKey))
      const label = (address: DirectAddress): string =>
        owned.has(addressKey(address)) ? 'yours' : 'found on this computer'
      return `${head}Addresses devices try:\n${list(status.addresses, label)}\n${leftOut}`
    }
  }
}

/** How long `kettu direct` waits for remote access that is still starting. */
const STARTING_WAIT_MS = 10_000
const STARTING_POLL_MS = 250

/** Whether remote access, which starts after the agent host, may still come up by itself. */
function mayStillStart({ agent, remote }: DaemonStatus['hosts']): boolean {
  if (remote.state === 'idle') return agent.state !== 'failed' && agent.state !== 'stopped'
  return remote.state === 'starting' || remote.state === 'ready' || remote.state === 'waiting'
}

/**
 * `kettu direct`: prints the port and the addresses, once remote access that is still starting has
 * said what it listens on. Resolves with the exit code: 0 while it listens, 1 when it does not.
 */
export async function showDirect(
  client: Pick<ControlClient, 'call'>,
  write: (text: string) => void,
  clock: { now(): number; wait(ms: number): Promise<unknown> } = {
    now: () => Date.now(),
    wait: (ms) => delay(ms),
  },
): Promise<number> {
  const deadline = clock.now() + STARTING_WAIT_MS
  for (;;) {
    const late = clock.now() >= deadline
    try {
      const report = await client.call('direct.get', undefined)
      if (report.status || late || !mayStillStart((await client.call('status', undefined)).hosts)) {
        write(directReport(report))
        return report.status?.state === 'listening' ? 0 : 1
      }
    } catch (error) {
      // The daemon answers so until it has its hosts.
      if (late || !(error instanceof ControlError) || error.code !== 'unavailable') throw error
    }
    await clock.wait(STARTING_POLL_MS)
  }
}

/** What a new port means for devices, as the app warns before it changes. */
export function portWarning(port: number): string {
  return (
    `Direct connections move to port ${port}. Devices online get the new address, but devices that\n` +
    'are offline and only connect directly cannot find this computer until they scan a new code\n' +
    'or their address is changed. A port you forward has to change too.\n'
  )
}

export interface PortTerminal {
  write(text: string): void
  /** What kept the change from being made, as a line on stderr. */
  error(message: string): void
  /** Input is a terminal, where the owner can be asked. */
  interactive: boolean
  /** Asks a question; null once input ends. */
  ask(question: string): Promise<string | null>
}

/**
 * `kettu direct port`: warns what a new port means, asks unless `yes`, then moves the port or tries
 * the same one again. Resolves with the exit code: 0 once it listens, 1 when it does not.
 */
export async function changePort(
  client: Pick<ControlClient, 'call'>,
  terminal: PortTerminal,
  port: number,
  yes: boolean,
): Promise<number> {
  const current = await client.call('direct.get', undefined)
  if (current.port !== port) {
    terminal.write(portWarning(port))
    if (!yes) {
      if (!terminal.interactive) {
        terminal.error('Changing the port needs --yes when there is no terminal to ask on')
        return 1
      }
      const answer = await terminal.ask('Change the port? [y/N] ')
      if (answer === null || !/^y(es)?$/i.test(answer.trim())) {
        terminal.write(`The port stays ${current.port}.\n`)
        return 1
      }
    }
  } else if (current.status?.state !== 'listening') {
    terminal.write(`Trying port ${port} again.\n`)
  }
  const report = await client.call('direct.port', { port })
  terminal.write(directReport(report))
  return report.status?.state === 'listening' ? 0 : 1
}
