// `kettu hosts` 出向主机管理 CLI：负责格式化已配对主机与同账号可发现主机列表，
// 并通过控制套接字驱动配对链接、同账号发现（含 --reverse 双向互加）以及 SSH 添加交互流程。

import { platformName } from '@shared/platform'
import { addressText } from '@shared/remote/address'
import type { DiscoveredHosts } from '@shared/remote/discovery'
import {
  hostDisplayName,
  type HostPairingFailure,
  type HostPairingState,
  type HostStatus as RemoteHostStatus,
  type ReverseOutcome,
  type SshAddress,
  type SshStep,
} from '@shared/remote/hosts'
import type { ControlClient } from './control'

export interface HostCliTerminal {
  write(text: string): void
  ask(question: string, initial?: string): Promise<string | null>
}

/** The terminal of `kettu hosts pair`, whose code only a person may confirm. */
export interface HostPairTerminal extends HostCliTerminal {
  /** What kept the pairing from starting, as a line on stderr. */
  error(message: string): void
  /** Answers come from a terminal, not from a pipe or a file. */
  stdinIsTTY: boolean
  /** The code to compare shows on a terminal. */
  stdoutIsTTY: boolean
}

const FAILURES: Record<HostPairingFailure, string> = {
  void: 'The pairing code expired or was cancelled.',
  rejected: 'The host owner turned down this computer.',
  unreachable: 'Could not reach the host.',
  wrong_account: 'This computer is signed in to another Kettu account than the host.',
  signed_out: 'Sign in with `kettu login` to reach this host through the Kettu relay.',
  update_client: 'Update Kettu on this computer to connect to this host.',
  update_host: 'Update Kettu on that host to connect to it.',
  busy: 'The host is answering another pairing request right now; try again shortly.',
  cooling_down: 'The host paused new account pairing requests after repeated rejections.',
  host_offline: 'The host is offline or not discoverable right now.',
  other_account: 'The host is signed in to another Kettu account.',
  other_host: 'That pairing link belongs to a different host.',
  device_limit:
    'Your Kettu plan has reached its device limit. Remove an unused device or upgrade your plan before adding another host.',
  ssh_missing: 'No ssh command was found on this computer.',
  ssh_unreachable: 'Could not reach the SSH server.',
  ssh_auth: 'SSH authentication failed; load your key into ssh-agent or pass --identity.',
  ssh_host_unknown: 'Unknown SSH host key; run ssh once in a terminal to verify its fingerprint.',
  ssh_host_changed: 'The SSH host key changed; check your known_hosts before retrying.',
  ssh_forwarding: 'The SSH server refused TCP forwarding.',
  ssh_unsupported: 'That machine platform is not supported by the Kettu daemon.',
  ssh_install: 'Installing or updating the Kettu daemon over SSH failed.',
  ssh_not_running: 'Kettu is installed there, but the daemon is not running.',
  ssh_failed: 'Adding the host over SSH failed.',
  wsl_missing: 'wsl.exe is not available on this computer.',
  wsl_unsupported_version: 'This WSL distribution uses WSL 1; upgrade it to WSL 2 first.',
  wsl_uninitialized: 'This WSL distribution has not finished first-time Linux user setup.',
  wsl_unsupported: 'This WSL distribution is not supported by the Kettu daemon.',
  wsl_install: 'Installing or updating the Kettu daemon inside WSL failed.',
  wsl_not_running: 'Kettu is installed in this WSL distribution, but its daemon is not running.',
  wsl_failed: 'Adding the local WSL distribution failed.',
}

const REVERSE_NOTES: Record<ReverseOutcome, string> = {
  added: 'Reverse pairing succeeded: that host can now dispatch sessions to this computer too.',
  unsupported:
    'Reverse pairing is not supported by that host version; upgrade it for bidirectional dispatch.',
  failed:
    'Reverse pairing did not complete; pair from that host if bidirectional access is needed.',
}

function formatTable(rows: string[][]): string {
  const widths = rows[0]!.map((_, col) => Math.max(...rows.map((row) => row[col]!.length)))
  return (
    rows
      .map((row) =>
        row
          .map((cell, col) => (col === row.length - 1 ? cell : cell.padEnd(widths[col]!)))
          .join('  '),
      )
      .join('\n') + '\n'
  )
}

function hostStateText(host: RemoteHostStatus): string {
  if (host.removed) return 'removed'
  switch (host.connection.state) {
    case 'online':
      return 'online'
    case 'connecting':
      return 'connecting'
    case 'offline':
      return host.connection.relay ? `offline (${host.connection.relay})` : 'offline'
    case 'stopped':
      return `stopped (${host.connection.reason})`
  }
}

function hostRouteText(host: RemoteHostStatus): string {
  if (host.connection.state === 'online') {
    if ('peer' in host.connection) return 'p2p'
    if ('relay' in host.connection) {
      if (host.connection.own) return `own relay (${host.connection.relay})`
      return host.connection.region ? `relay (${host.connection.region})` : 'relay'
    }
    return `direct (${addressText(host.connection.address)})`
  }
  if (host.ssh) return `ssh (${host.ssh.target})`
  if (host.relay) return 'relay'
  if (host.addresses.length > 0) return `direct (${addressText(host.addresses[0]!)})`
  return '-'
}

/** 格式化 `kettu hosts` 的已配对出向主机表。 */
export function hostsReport(hosts: RemoteHostStatus[]): string {
  if (hosts.length === 0) {
    return (
      'No remote hosts are paired from this computer.\n' +
      'Run `kettu hosts discover`, `kettu hosts add <link>`, or `kettu hosts ssh <user@host>`.\n'
    )
  }
  return formatTable([
    ['ID', 'NAME', 'PLATFORM', 'STATUS', 'ROUTE'],
    ...hosts.map((host) => [
      host.id,
      hostDisplayName(host),
      platformName(host.platform),
      hostStateText(host),
      hostRouteText(host),
    ]),
  ])
}

/** 格式化 `kettu hosts discover` 的可发现主机表（兼容官方中继与自建中继）。 */
export function discoveredHostsReport(result: DiscoveredHosts): string {
  if (result.state === 'signed_out') {
    return (
      'Not signed in to a Kettu account and no self-hosted relay is configured.\n' +
      'Run `kettu login` or configure your own relay with `kettu relay use <link>` first.\n'
    )
  }
  if (result.state === 'unavailable') {
    return 'Could not reach a relay to list discoverable hosts.\n'
  }
  if (result.hosts.length === 0) {
    return 'No other discoverable hosts are online right now.\n'
  }
  const hasOwn = result.hosts.some((host) => Boolean(host.ownRelay))
  return (
    formatTable([
      hasOwn
        ? ['RELAY ID', 'NAME', 'PLATFORM', 'KIND', 'RELAY']
        : ['RELAY ID', 'NAME', 'PLATFORM', 'KIND'],
      ...result.hosts.map((host) =>
        hasOwn
          ? [
              host.relayId,
              host.name,
              platformName(host.platform),
              host.kind ?? '-',
              host.ownRelay ?? 'official',
            ]
          : [host.relayId, host.name, platformName(host.platform), host.kind ?? '-'],
      ),
    ]) + 'Run `kettu hosts pair <relay-id> [--reverse]` to pair.\n'
  )
}

function formatCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`
}

function sshStepLine(step: SshStep): string {
  switch (step.step) {
    case 'connecting':
      return 'Connecting over SSH…'
    case 'installing':
      return `Installing Kettu ${step.version} on the remote machine…`
    case 'updating':
      return `Updating Kettu from ${step.from} to ${step.to}…`
    case 'adding':
      return 'Registering this computer on the remote daemon…'
    case 'opening':
      return 'Opening the encrypted channel…'
  }
}

function formatFailure(reason: HostPairingFailure, detail?: string): string {
  const base = FAILURES[reason] ?? `Pairing failed (${reason}).`
  return detail ? `${base}\n${detail}` : base
}

/** 通用出向配对事件流执行器。 */
function runHostPairing(
  client: ControlClient,
  terminal: HostCliTerminal,
  signal: AbortSignal,
  start: () => Promise<{ pairId: number }>,
  options: { reverse?: boolean } = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    let pairId: number | null = null
    let settled = false
    let askedCompare = false
    let lastLine = ''

    const sayOnce = (line: string): void => {
      if (line === lastLine) return
      lastLine = line
      terminal.write(`${line}\n`)
    }

    const finish = (code: number, line: string): void => {
      if (settled) return
      settled = true
      if (line) terminal.write(`${line}\n`)
      client.close()
      resolve(code)
    }

    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      client.close()
      reject(error)
    }

    const askCompare = async (code: string): Promise<void> => {
      if (askedCompare) return
      askedCompare = true
      terminal.write(
        `Verification code: ${formatCode(code)}\n` +
          'Confirm this 6-digit code matches the one shown on the target host.\n',
      )
      const answer = await terminal.ask('Codes match? [y/N] ')
      if (settled) return
      const matched = answer !== null && /^y(es)?$/i.test(answer.trim())
      if (pairId === null) return finish(1, 'Pairing ended before it was ready.')
      await client.call('hosts.pairMatch', {
        pairId,
        match: matched,
        ...(matched && options.reverse ? { reverse: true } : {}),
      })
      if (!matched) {
        finish(1, 'Cancelled: codes did not match.')
        return
      }
      sayOnce('Confirmed. Waiting for the host owner to approve…')
    }

    const handleState = (pairing: HostPairingState): void => {
      switch (pairing.state) {
        case 'connecting':
          sayOnce('Connecting to the host…')
          return
        case 'confirm':
          if (pairing.code) {
            sayOnce(
              `Verification code: ${formatCode(pairing.code)}\n` +
                'Waiting for the host owner to confirm and add this computer…',
            )
          } else {
            sayOnce('Waiting for the host owner to confirm and add this computer…')
          }
          return
        case 'compare':
          if (!pairing.matched) void askCompare(pairing.code).catch(fail)
          else sayOnce('Confirmed. Waiting for the host owner to approve…')
          return
        case 'ssh':
          sayOnce(sshStepLine(pairing))
          return
        case 'added': {
          const action = pairing.updated ? 'Updated' : 'Added'
          const lines = [`${action} ${hostDisplayName(pairing.host)} (${pairing.host.id}).`]
          if (pairing.reverse) lines.push(REVERSE_NOTES[pairing.reverse])
          finish(0, lines.join('\n'))
          return
        }
        case 'failed':
          finish(1, formatFailure(pairing.reason, pairing.detail))
      }
    }

    signal.addEventListener('abort', () => finish(130, '\nCancelled.'), { once: true })
    client.onClose(() => fail(new Error('The daemon closed the connection')))
    client.onEvent((event) => {
      if (event.type !== 'host-pairing' || settled) return
      if (pairId !== null && event.pairId !== pairId) return
      pairId ??= event.pairId
      handleState(event.pairing)
    })
    start().then(({ pairId: id }) => (pairId ??= id), fail)
  })
}

/** `kettu hosts add <link>`：通过配对链接添加远端主机。 */
export function pairHostLink(
  client: ControlClient,
  link: string,
  terminal: HostCliTerminal,
  signal: AbortSignal,
): Promise<number> {
  return runHostPairing(client, terminal, signal, () => client.call('hosts.pair', { link }))
}

/** `kettu hosts pair <relay-id> [--reverse]`：通过同账号发现配对远端主机。 */
export function pairHostDiscovered(
  client: ControlClient,
  relayId: string,
  reverse: boolean,
  terminal: HostPairTerminal,
  signal: AbortSignal,
): Promise<number> {
  // Checked before the host hears of this computer, so no request is left waiting there.
  if (!terminal.stdinIsTTY || !terminal.stdoutIsTTY) {
    client.close()
    terminal.error(
      'Pairing needs a person to compare a code. Run `kettu hosts pair` yourself in a terminal on this computer, ' +
        'or add the computer from the Kettu app in Settings > Computers > Add computer.',
    )
    return Promise.resolve(1)
  }
  return runHostPairing(
    client,
    terminal,
    signal,
    () => client.call('hosts.pairDiscovered', { relayId }),
    { reverse },
  )
}

/** `kettu hosts ssh <target> [-p <port>] [-i <identity>]`：通过 SSH 添加远端主机。 */
export function addHostSsh(
  client: ControlClient,
  address: SshAddress,
  terminal: HostCliTerminal,
  signal: AbortSignal,
): Promise<number> {
  return runHostPairing(client, terminal, signal, () => client.call('hosts.addSsh', { address }))
}
