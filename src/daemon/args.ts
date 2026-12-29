// The `kettu` command line: one command, `--help` and `--version`, anything else a usage error.

import { parseArgs } from 'node:util'
import {
  CONFIG_SYNC_CORE_DOMAINS,
  CONFIG_SYNC_OPTIONAL_KEYS,
  type ConfigSyncDomainKey,
} from '@shared/config-sync'
import type { LogLevel } from '@shared/log/process-log'
import {
  EXTERNAL_MCP_PORT_MAX,
  EXTERNAL_MCP_PORT_MIN,
  type ExternalMcpSettings,
} from '@shared/external-mcp'
import { parseAddress, parsePort } from '@shared/remote/address'
import {
  normalizeSshAddressTarget,
  parseIdentityFile,
  parseSshPort,
  parseSshTarget,
  sshTargetProblem,
  type SshAddress,
} from '@shared/remote/hosts'
import { normalizeShortPairingCode, parsePairingLink } from '@shared/remote/pairing'
import { parseListenWords, type DirectListen } from '@shared/remote/listen'
import type { DirectAddress } from '@shared/remote/protocol'
import { isRelayHostId, isRelayRoutingMode, type RelayRoutingMode } from '@shared/remote/relay'
import type { ReportExtra, ReportRangeName } from '@shared/report'
import { normalizeCustomProxyUrl, type ProxySettings } from '@shared/settings'
import type { UpdateChannel } from '@shared/updates'
import { ADDRESS_PROBLEM, LISTEN_PROBLEM, PORT_PROBLEM } from './control'
import { LOG_LEVELS, LOG_PROCESSES } from './logs'
import { validateDaemonCustomProxy } from './proxy'
import { quoteCliValue as quote } from './terminal-text'

export type Command =
  | { kind: 'help' }
  | { kind: 'version' }
  /** `debug`: this run opens the daemon's and its hosts' inspectors on 127.0.0.1. */
  | { kind: 'run'; debug: boolean }
  /** Restarts the service; `debug` makes the next run a debug run, `force` skips busy-work confirmation. */
  | { kind: 'restart'; debug: boolean; force: boolean }
  | { kind: 'status' }
  | { kind: 'devices' }
  | { kind: 'devices-remove'; id: string }
  /** 本 daemon 已配对出向主机管理（列出、同账号发现、链接添加、发现配对、SSH 添加与移除）。 */
  | { kind: 'hosts' }
  | { kind: 'hosts-discover' }
  | { kind: 'hosts-add'; link: string }
  | { kind: 'hosts-add-code'; code: string }
  | { kind: 'hosts-pair'; relayId: string; reverse: boolean }
  | { kind: 'hosts-ssh'; address: SshAddress }
  | { kind: 'hosts-remove'; id: string }
  /** A device of the account that asks to be added: shown, watched live, added, or turned down. */
  | { kind: 'requests'; watch: boolean }
  | { kind: 'requests-add'; name: string | null }
  | { kind: 'requests-reject' }
  /**
   * `noQr`：省略终端二维码，仅输出配对链接（`--link` / `--no-qr`）；
   * `code`: also make an 8-character code, which hands the link to the account service (`--code`);
   * `yes`：跳过本次配对确认与命名提示，自动使用设备默认名称确认添加（`-y` / `--yes`）。
   */
  | { kind: 'pair'; noQr: boolean; code: boolean; yes: boolean }
  | { kind: 'direct' }
  /** `yes`: change it without asking. */
  | { kind: 'direct-port'; port: number; yes: boolean }
  | { kind: 'direct-add'; address: DirectAddress }
  | { kind: 'direct-remove'; address: DirectAddress }
  | { kind: 'direct-listen'; listen: DirectListen }
  | { kind: 'direct-web'; enabled: boolean }
  | { kind: 'web-admin' }
  | { kind: 'web-admin-set'; enabled: boolean }
  | { kind: 'terminal' }
  | { kind: 'terminal-set'; allowed: boolean }
  | { kind: 'relay' }
  | { kind: 'relay-list' }
  | { kind: 'relay-use'; link: string }
  | { kind: 'relay-add'; link: string; name?: string }
  | { kind: 'relay-remove'; target: string }
  | { kind: 'relay-toggle'; target: string; enabled: boolean }
  | { kind: 'relay-order'; targets: string[] }
  | { kind: 'relay-mode'; mode: RelayRoutingMode }
  | { kind: 'relay-set'; official?: boolean; own?: boolean }
  | { kind: 'proxy-help' }
  | { kind: 'proxy-status' }
  | { kind: 'proxy-set'; proxy: ProxySettings }
  | { kind: 'proxy-clear' }
  | { kind: 'proxy-off' }
  | { kind: 'service-install' }
  | { kind: 'service-uninstall' }
  /** Updates to the latest release; `force` skips active-terminal/background-process confirmation. */
  | { kind: 'update'; force: boolean; channel?: UpdateChannel }
  /** `noQr`: omit the terminal QR code and print the URL and user code only (`--no-qr`). */
  | { kind: 'login'; noQr: boolean }
  | { kind: 'logout' }
  /** `request`: the JSON the desktop app sends, or null for none. */
  | { kind: 'ssh-setup'; request: string | null }
  /** `port`: loopback port on 127.0.0.1 bridged to stdio for Windows local WSL 2 connections. */
  | { kind: 'bridge'; port: number }
  /**
   * `description`: null to ask for it; `output`: null for a file in the current folder; `submit`:
   * submit it too without asking.
   */
  | {
      kind: 'report'
      description: string | null
      range: ReportRangeName
      extras: ReportExtra[]
      output: string | null
      submit: boolean
    }
  /** The times as given, a span ago or a date, read against the clock when the logs are. */
  | {
      kind: 'logs'
      process: string | null
      level: LogLevel | null
      op: string | null
      since: string | null
      until: string | null
      follow: boolean
    }
  | { kind: 'verbose'; on: boolean }
  | { kind: 'perf'; on: boolean; minutes?: number }
  /** `mcp connect`: the bridge's own command line, which `bin/kettu` hands it without Node.js. */
  | { kind: 'mcp'; args: string[] }
  /** `mcp` / `mcp status`: 查看对外开放的 Kettu 内置 MCP 状态与接入信息。 */
  | { kind: 'mcp-status' }
  /** `mcp on|off|http on|http off|port <n|auto>`: 变更对外开放 Kettu 内置 MCP 配置。 */
  | { kind: 'mcp-set'; patch: Partial<ExternalMcpSettings> }
  /** `mcp rotate-token`: 轮换本地 HTTP 端点的独立 Bearer Token。 */
  | { kind: 'mcp-rotate-token' }
  /** `agents ...`: local CLI agent control subcommand family (progressive disclosure). */
  | { kind: 'agents'; args: string[] }
  /** `sync` 子命令族：管理本 daemon 的 E2EE 配置云同步。 */
  | { kind: 'sync-status' }
  | { kind: 'sync-init' }
  | { kind: 'sync-restore'; recoveryCode: string }
  | { kind: 'sync-handoff'; targetHostId: string | null }
  | { kind: 'sync-now'; acceptReset: boolean }
  | { kind: 'sync-set-enabled'; enabled: boolean }
  | { kind: 'sync-set-domain'; domain: ConfigSyncDomainKey; enabled: boolean }
  | { kind: 'sync-set-backend'; backendId: string }
  | { kind: 'sync-set-auto-trust'; enabled: boolean }
  | { kind: 'sync-set-gate'; enabled: boolean }
  | { kind: 'sync-reset'; yes: boolean }
  /** What was wrong with the command line, in a short sentence. */
  | { kind: 'usage'; message: string }

export const HELP = `Usage: kettu <command>

Runs Kettu's hosts on this computer, for Kettu's clients to connect to.

Commands:
  run                          Run the daemon in the foreground
  restart [--force|-y]         Restart the service, confirming if built-in terminals or cgroup
                               background processes (nohup/setsid on Linux) are active
  status                       Say whether the daemon is running, with its details
  devices                      List the devices paired with this computer
  devices remove <id>          Remove a paired device and close its sessions
  hosts                        List the remote hosts this computer connects to
  hosts discover               List online hosts of your Kettu account you can pair with
  hosts add <link|code>        Pair with a remote host using a pairing link or 8-character code
  hosts pair <relay-id>        Pair with a discovered host of your Kettu account
  hosts ssh <user@host[:port]> Add a remote machine over SSH
  hosts remove <id>            Remove a paired remote host and disconnect it
  pair [--link] [--code] [--yes]
                               Add a device: QR code, link, or live account approval, and an
                               8-character code with --code
  requests [--watch]           Show or interactively watch account pairing requests
  requests add [<name>]        Add it, under another name if given, once the codes match
  requests reject              Turn it down
  direct                       Show the port and the addresses devices connect to directly
  direct port <port>           Listen on another port, from 1024 to 65535
  direct add <host>:<port>     Add an address of your own, such as a forwarded port
  direct remove <host>:<port>  Remove an address of your own
  direct listen all|<name>...  Listen on every address, or only on the interfaces and IP
                               addresses named, such as tailscale0, eth0/ipv4 or 100.64.0.1;
                               one that is not there is waited for, never replaced by all
  direct web on|off            Serve the web client over cleartext HTTP on the direct port
                               (off by default; trusted private network or VPN only)
  web-admin [status]           Say whether paired web clients may manage relays and pairing
  web-admin on|off             Allow or disallow paired web clients to manage this host's
                               relays, discovery and device pairing (off by default)
  terminal                     Say that paired devices may use this computer's terminal, which runs
                               any command; devices remove takes a device's access away
  relay status                 Say which relays devices reach this computer through
  relay list                   List routing mode, slot order, cloud pools and saved self-hosted relays
  relay add <link> [--name <n>] Check and add a self-hosted relay (up to 8 saved, 5 enabled)
  relay remove <id|url>        Remove a saved self-hosted relay and purge its access key
  relay enable <target>        Enable official (Quality Pool), community (Sponsor Pool), or a saved self-hosted relay (by id or url)
  relay disable <target>       Disable official (Quality Pool), community (Sponsor Pool), or a saved self-hosted relay (by id or url)
  relay order <targets...>     Set relay priority slot order (e.g. own:home official community)
  relay mode <priority|auto>   Set host relay routing mode (priority failover or auto latency)
  relay use <link>             Check your own relay from the link it printed, then enable it
  relay kettu [on|off]         Enable or disable the Kettu relay
  relay own [on|off]           Enable or disable your own saved relay
  relay off                    Turn off all cloud and self-hosted relays
  proxy [status]               Show the daemon's proxy mode, redacted URL and effective NO_PROXY
  proxy set <url>              Configure a custom proxy URL (supports --no-proxy and --mode)
  proxy clear                  Reset proxy mode to environment and clear any custom proxy URL
  proxy off                    Disable proxy (force direct connections, ignoring environment proxy)
  service install              Run the daemon as a service that starts with the computer
  service uninstall            Stop the service and remove it
  update [--force|-y] [--beta|--channel <stable|beta>]
                               Update to the latest release, and restart the service with it
  login [--no-qr]              Sign in to a Kettu account, confirmed in a browser on any device
  logout                       Sign out of the Kettu account
  report                       Save a problem report: the logs and settings, in a zip, and
                               submit it to Kettu when signed in, for an id to put in an issue
  logs                         Show the logs, filtered by the options below
  verbose on                   Turn on detailed records for 24 hours; they hold prompts and code
  verbose off                  Turn detailed records off
  perf on [--minutes <n>]      Turn on local performance logs (default 30 min, max 24h; no prompts)
  perf off                     Turn local performance logs off
  ssh-setup [<request>]        Run by Kettu's desktop app when it adds this computer over SSH
  mcp connect <server>         Connect an MCP client that speaks stdio to a server Kettu runs
                               (pass "kettu" to connect to Kettu's own built-in MCP server)
  mcp [status]                 Show external Kettu MCP status, stdio command, HTTP URL and token
  mcp on|off                   Enable or disable Kettu's built-in MCP for external local agents
  mcp http on|off              Enable or disable the local Streamable HTTP MCP endpoint
  mcp port <port|auto>         Set the local HTTP MCP port (1024-65535, or auto for random)
  mcp rotate-token             Rotate the bearer token for the local HTTP MCP endpoint
  agents <subcommand>          Control local or paired agents (list, run, send, wait, show, history, sessions;
                               run \`kettu agents --help\` for full usage)
  sync [status]                Show E2EE cloud sync status, backend, quota and domains
  sync init                    Create a new 256-bit E2EE master key and run initial sync
  sync restore <code>          Restore an existing E2EE master key from a recovery code
  sync handoff [<host-id>]     Pull the E2EE master key from an online paired computer
  sync now [--accept-reset]    Run a bidirectional E2EE sync immediately (or accept a remote vault reset)
  sync on|off                  Enable or pause E2EE cloud sync
  sync domain <name> on|off    Enable or disable a specific sync domain
  sync backend <id>            Switch sync backend (kettu-cloud, own-relay, or plugin id)
  sync auto-trust on|off       Auto-approve paired device key handoff over Noise
  sync gate on|off             Require explicit approval for synced executable assets
  sync reset --yes             Reset the encrypted remote sync vault and increment generation

Options:
  --debug                      With run or restart: open the daemon's and its hosts' Node.js
                               inspectors on 127.0.0.1 for that run only. They have no password,
                               so any program on this computer can run code in the daemon
  -y, --yes                    kettu pair: approve the device for this one-time code without asking;
                               kettu direct port: change the port without asking;
                               kettu restart / update: skip active terminal and background process confirmation;
                               kettu sync reset: confirm wiping the remote encrypted sync vault
  --force                      kettu restart / update: restart without prompting even when built-in
                               terminals or Linux kettu.service cgroup background processes run
  --beta                       kettu update: update from the beta channel (shorthand for --channel beta)
  --channel <stable|beta>      kettu update: release channel to check (stable or beta)
  --link                       kettu pair: omit the terminal QR code (print the link only)
  --code                       kettu pair: also make an 8-character code to type on the device,
                               which hands the link to the Kettu account service for a while
  --no-qr                      kettu pair / kettu login: omit the terminal QR code
  -w, --watch                  kettu requests: stay open and approve incoming requests interactively
  --reverse                    kettu hosts pair: also let the remote host connect back here
  -p, --port <port>            kettu hosts ssh: SSH server port
  -i, --identity <file>        kettu hosts ssh: absolute path to an SSH private key file
  -m, --message <text>         kettu report: what happened; asked for when left out
  --range <range>              kettu report: the time the logs cover: hour (the default),
                               today or 2d
  --with <items>               kettu report: also add any of titles, messages, verbose and
                               dumps, comma-separated; messages, verbose and dumps may hold
                               prompts, code and keys
  -o, --output <file>          kettu report: where to save the zip
  --submit                     kettu report: submit it to Kettu too, without asking
  --process <name>             kettu logs: one process's records, such as daemon or agent-host
  --level <level>              kettu logs: this level and above: debug, info, warn or error
  --op <id>                    kettu logs: one action's records
  --since <time>               kettu logs: from a time, or a span ago such as 30m, 2h or 1d
  --until <time>               kettu logs: up to a time, or a span ago
  -f, --follow                 kettu logs: keep showing new records
  --name <name>                kettu relay add: optional label for the self-hosted relay
  --no-proxy <list>            kettu proxy set: comma-separated hosts/CIDRs that bypass the proxy
  --mode <mode>                kettu proxy set: proxy mode (custom, environment or off)
  --accept-reset               kettu sync now: accept a newer remote vault generation after a vault reset
  -h, --help                   Show this help
  --version                    Show the version

Environment:
  KETTU_DAEMON_DATA            The data folder to use instead of the default
  KETTU_ACCOUNT_URL            The account service to sign in to instead of https://www.kettu.sh
  KETTU_DIRECT_PORT            The port for direct connections, applied at every start; without
                               it the first start picks one at random and keeps it
  KETTU_DIRECT_LISTEN          Where direct connections listen, applied at every start: all, or
                               interfaces and IP addresses separated by commas
  KETTU_RELAY_LINK             The link your own relay printed, checked and used at every start
  KETTU_RELAY_LINKS            Comma- or newline-separated self-hosted relay links applied at start
  KETTU_RELAY_MODE             Host relay routing mode (priority or auto), applied at start
  KETTU_WEB_REMOTE_ADMIN       Allow paired web clients to manage relays, discovery and device
                               pairing (on/off or 1/0, applied at every start)

Write an IPv6 address in brackets, as [fd00::1]:4567.
kettu status and the devices, hosts, requests, pair, direct, web-admin, terminal, relay and verbose commands exit
with 3 when the daemon is not running. kettu direct exits with 1 when direct connections cannot
listen. kettu report without a running daemon saves the logs and settings alone. On Linux,
kettu.service keeps KillMode=mixed to prevent orphan leaks, so restarting terminates active built-in
terminals and any background processes left in its cgroup (including nohup/setsid jobs).
`

export const PROXY_HELP = `Usage: kettu proxy <subcommand> [options]

Manage the daemon's outbound proxy settings (stored in settings.json).
When a self-hosted relay (ownRelay) is enabled, its host/IP is automatically
added to NO_PROXY so the daemon connects to your relay directly.

Subcommands:
  status                       Show active mode, redacted proxy URL and effective NO_PROXY (default)
  set <url>                    Set a custom proxy URL (http://, https://, socks://, or socks5://)
  set --mode <mode>            Set proxy mode explicitly: custom (requires <url>), environment, or off
  clear                        Reset proxy mode to environment and clear any custom proxy URL
  off                          Disable proxy completely (ignore environment proxy variables)

Options for \`kettu proxy set\`:
  --no-proxy <list>            Comma-separated bypass list (loopback and ownRelay are merged automatically)
  --mode <mode>                One of: custom, environment, off

Examples:
  kettu proxy status
  kettu proxy set http://127.0.0.1:7897 --no-proxy "10.0.0.0/8,.corp.local"
  kettu proxy set --mode off
  kettu proxy clear
`

const MAX_PROXY_URL_LENGTH = 2048
const MAX_PROXY_NO_PROXY_LENGTH = 4096

const OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  force: { type: 'boolean' },
  beta: { type: 'boolean' },
  channel: { type: 'string' },
  link: { type: 'boolean' },
  code: { type: 'boolean' },
  'no-qr': { type: 'boolean' },
  watch: { type: 'boolean', short: 'w' },
  reverse: { type: 'boolean' },
  port: { type: 'string', short: 'p' },
  identity: { type: 'string', short: 'i' },
  debug: { type: 'boolean' },
  message: { type: 'string', short: 'm' },
  range: { type: 'string' },
  with: { type: 'string' },
  output: { type: 'string', short: 'o' },
  submit: { type: 'boolean' },
  process: { type: 'string' },
  level: { type: 'string' },
  op: { type: 'string' },
  since: { type: 'string' },
  until: { type: 'string' },
  follow: { type: 'boolean', short: 'f' },
  'no-proxy': { type: 'string' },
  mode: { type: 'string' },
  name: { type: 'string' },
  'accept-reset': { type: 'boolean' },
  minutes: { type: 'string' },
} as const

type OptionName = keyof typeof OPTIONS

/** The command each option is for; help and version go with any. */
const OPTION_COMMAND: Partial<Record<OptionName, Command['kind']>> = {
  beta: 'update',
  channel: 'update',
  link: 'pair',
  code: 'pair',
  watch: 'requests',
  reverse: 'hosts-pair',
  port: 'hosts-ssh',
  identity: 'hosts-ssh',
  message: 'report',
  range: 'report',
  with: 'report',
  output: 'report',
  submit: 'report',
  process: 'logs',
  level: 'logs',
  op: 'logs',
  since: 'logs',
  until: 'logs',
  follow: 'logs',
  'no-proxy': 'proxy-set',
  mode: 'proxy-set',
  name: 'relay-add',
  'accept-reset': 'sync-now',
  minutes: 'perf',
}

const RANGES: Record<string, ReportRangeName> = { hour: 'hour', today: 'today', '2d': 'twoDays' }
const CLI_EXTRAS: readonly ReportExtra[] = ['titles', 'messages', 'verbose', 'dumps']

type Given = Map<OptionName, { raw: string; value: string | undefined }>

export function parseCommand(argv: readonly string[]): Command {
  // 仅 `kettu mcp connect ...` 原样透传给轻量原生桥接二进制，其余 `kettu mcp ...` 子命令交由守护进程管理。
  if (argv[0] === 'mcp' && argv[1] === 'connect') return { kind: 'mcp', args: [...argv] }
  if (argv[0] === 'agents') return { kind: 'agents', args: argv.slice(1) }
  const { tokens } = parseArgs({
    args: [...argv],
    options: OPTIONS,
    allowPositionals: true,
    strict: false,
    tokens: true,
  })
  const given: Given = new Map()
  const words: string[] = []
  for (const token of tokens) {
    if (token.kind === 'positional') {
      words.push(token.value)
    } else if (token.kind === 'option') {
      if (!Object.hasOwn(OPTIONS, token.name)) {
        return { kind: 'usage', message: `Unknown option ${quote(token.rawName)}` }
      }
      const name = token.name as OptionName
      if (OPTIONS[name].type === 'boolean' && token.value !== undefined) {
        return { kind: 'usage', message: `${quote(token.rawName)} takes no value` }
      }
      if (OPTIONS[name].type === 'string' && token.value === undefined) {
        return { kind: 'usage', message: `${quote(token.rawName)} takes a value` }
      }
      if (given.has(name)) {
        return { kind: 'usage', message: `${quote(token.rawName)} is given twice` }
      }
      given.set(name, { raw: token.rawName, value: token.value })
    }
  }
  if (given.has('help')) return words[0] === 'proxy' ? { kind: 'proxy-help' } : { kind: 'help' }
  if (given.has('version')) return { kind: 'version' }

  const yesOption = given.get('yes')
  const yes = yesOption !== undefined
  const forceOption = given.get('force')
  const force = forceOption !== undefined
  const command = parseWords(words, yes)
  if (command.kind === 'usage') return command
  for (const [name, { raw }] of given) {
    const kind = OPTION_COMMAND[name]
    if (kind && kind !== command.kind) {
      return { kind: 'usage', message: `${quote(raw)} is only for kettu ${commandName(kind)}` }
    }
  }
  if (
    yes &&
    command.kind !== 'pair' &&
    command.kind !== 'direct-port' &&
    command.kind !== 'restart' &&
    command.kind !== 'update' &&
    command.kind !== 'sync-reset'
  ) {
    return {
      kind: 'usage',
      message: `${quote(yesOption.raw)} is only for kettu pair, kettu direct port, kettu restart, kettu update and kettu sync reset`,
    }
  }
  if (force && command.kind !== 'restart' && command.kind !== 'update') {
    return {
      kind: 'usage',
      message: `${quote(forceOption.raw)} is only for kettu restart and kettu update`,
    }
  }
  const debug = given.has('debug')
  if (command.kind === 'run') return { ...command, debug }
  if (command.kind === 'restart') return { ...command, debug, force: force || yes }
  if (debug) return { kind: 'usage', message: "'--debug' is only for kettu run and kettu restart" }
  if (command.kind === 'update') {
    const channelOpt = given.get('channel')?.value
    const beta = given.has('beta')
    if (channelOpt !== undefined && channelOpt !== 'stable' && channelOpt !== 'beta') {
      return {
        kind: 'usage',
        message: `The channel is stable or beta, not ${quote(channelOpt)}`,
      }
    }
    if (beta && channelOpt === 'stable') {
      return {
        kind: 'usage',
        message: "'--beta' cannot be combined with '--channel stable'",
      }
    }
    const channel: UpdateChannel | undefined = beta
      ? 'beta'
      : (channelOpt as UpdateChannel | undefined)
    return {
      ...command,
      force: force || yes,
      ...(channel ? { channel } : {}),
    }
  }
  const noQr = given.has('no-qr')
  if (command.kind === 'pair') {
    return { ...command, noQr: noQr || given.has('link'), code: given.has('code'), yes }
  }
  if (command.kind === 'login') return { ...command, noQr }
  if (noQr) return { kind: 'usage', message: "'--no-qr' is only for kettu pair and kettu login" }
  if (command.kind === 'requests') return { ...command, watch: given.has('watch') }
  if (command.kind === 'hosts-pair') return { ...command, reverse: given.has('reverse') }
  if (command.kind === 'hosts-ssh') return hostsSshCommand(command.address, given)
  if (command.kind === 'report') return reportCommand(given)
  if (command.kind === 'logs') return logsCommand(given)
  if (command.kind === 'proxy-set') return proxySetCommand(words[2] ?? null, given)
  if (command.kind === 'relay-add') {
    const label = given.get('name')?.value
    return label !== undefined ? { ...command, name: label } : command
  }
  if (command.kind === 'sync-now') {
    return { ...command, acceptReset: given.has('accept-reset') }
  }
  if (command.kind === 'perf') {
    const rawMinutes = given.get('minutes')?.value
    if (rawMinutes !== undefined) {
      if (!command.on) {
        return { kind: 'usage', message: "'--minutes' is only for kettu perf on" }
      }
      const parsed = Number(rawMinutes)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1440) {
        return { kind: 'usage', message: '--minutes must be an integer from 1 to 1440' }
      }
      return { ...command, minutes: parsed }
    }
    return command
  }
  return command
}

function commandName(kind: Command['kind']): string {
  if (kind === 'direct-port') return 'direct port'
  if (kind === 'hosts-pair') return 'hosts pair'
  if (kind === 'hosts-ssh') return 'hosts ssh'
  if (kind === 'proxy-set') return 'proxy set'
  if (kind === 'relay-add') return 'relay add'
  if (kind === 'sync-now') return 'sync now'
  return kind
}

/** 合并 `kettu hosts ssh` 的可选 --port 与 --identity 参数并校验合法性。 */
function hostsSshCommand(base: SshAddress, given: Given): Command {
  const portText = given.get('port')?.value
  let sshPort = base.sshPort
  if (portText !== undefined) {
    if (sshPort !== undefined) {
      return {
        kind: 'usage',
        message: 'Specify the SSH port once, either in target:port or --port',
      }
    }
    const parsed = /^\d+$/.test(portText) ? parseSshPort(Number(portText)) : null
    if (parsed === null) {
      return { kind: 'usage', message: 'SSH port must be a number from 1 to 65535' }
    }
    sshPort = parsed
  }
  const identityText = given.get('identity')?.value
  let identityFile = base.identityFile
  if (identityText !== undefined) {
    const parsed = parseIdentityFile(identityText)
    if (parsed === null) {
      return { kind: 'usage', message: '--identity must be an absolute path to a key file' }
    }
    identityFile = parsed
  }
  return {
    kind: 'hosts-ssh',
    address: {
      target: base.target,
      ...(sshPort !== undefined ? { sshPort } : {}),
      ...(identityFile !== undefined ? { identityFile } : {}),
    },
  }
}

function reportCommand(given: Given): Command {
  const value = (name: OptionName): string | null => given.get(name)?.value ?? null
  const range = value('range') ?? 'hour'
  if (!Object.hasOwn(RANGES, range)) {
    return { kind: 'usage', message: `The range is hour, today or 2d, not ${quote(range)}` }
  }
  const extras: ReportExtra[] = []
  for (const item of (value('with') ?? '').split(',').map((part) => part.trim())) {
    if (item === '') continue
    if (!CLI_EXTRAS.includes(item as ReportExtra)) {
      return {
        kind: 'usage',
        message: `--with takes titles, messages, verbose and dumps, not ${quote(item)}`,
      }
    }
    if (!extras.includes(item as ReportExtra)) extras.push(item as ReportExtra)
  }
  const description = value('message')
  if (description !== null && description.trim() === '') {
    return { kind: 'usage', message: 'Say what happened in --message' }
  }
  return {
    kind: 'report',
    description,
    range: RANGES[range]!,
    extras,
    output: value('output'),
    submit: given.has('submit'),
  }
}

function logsCommand(given: Given): Command {
  const value = (name: OptionName): string | null => given.get(name)?.value ?? null
  const process = value('process')
  if (process !== null && !LOG_PROCESSES.includes(process)) {
    const names = `${LOG_PROCESSES.slice(0, -1).join(', ')} or ${LOG_PROCESSES.at(-1)}`
    return { kind: 'usage', message: `The process is ${names}, not ${quote(process)}` }
  }
  const level = value('level')
  if (level !== null && !LOG_LEVELS.includes(level as LogLevel)) {
    return {
      kind: 'usage',
      message: `The level is debug, info, warn or error, not ${quote(level)}`,
    }
  }
  const follow = given.has('follow')
  if (follow && given.has('until')) {
    return { kind: 'usage', message: "'--until' does not go with '--follow'" }
  }
  return {
    kind: 'logs',
    process,
    level: level as LogLevel | null,
    op: value('op'),
    since: value('since'),
    until: value('until'),
    follow,
  }
}

function parseWords(words: string[], yes: boolean): Command {
  const [name, ...rest] = words
  const extra = (at: number): Command | null =>
    rest.length > at ? { kind: 'usage', message: `Unexpected argument ${quote(rest[at]!)}` } : null
  switch (name) {
    case undefined:
    case 'help':
      return extra(0) ?? { kind: 'help' }
    case 'run':
      return extra(0) ?? { kind: 'run', debug: false }
    case 'restart':
      return extra(0) ?? { kind: 'restart', debug: false, force: false }
    case 'status':
      return extra(0) ?? { kind: 'status' }
    case 'update':
      return extra(0) ?? { kind: 'update', force: false }
    case 'login':
      return extra(0) ?? { kind: 'login', noQr: false }
    case 'logout':
      return extra(0) ?? { kind: 'logout' }
    case 'pair':
      return extra(0) ?? { kind: 'pair', noQr: false, code: false, yes }
    case 'ssh-setup':
      return extra(1) ?? { kind: 'ssh-setup', request: rest[0] ?? null }

    case 'bridge': {
      const check = extra(1)
      if (check) return check
      const port = parsePort(rest[0] ?? '')
      if (port === null) return { kind: 'usage', message: PORT_PROBLEM }
      return { kind: 'bridge', port }
    }
    // Their options are read once the command is known.
    case 'report':
      return (
        extra(0) ?? {
          kind: 'report',
          description: null,
          range: 'hour',
          extras: [],
          output: null,
          submit: false,
        }
      )
    case 'logs':
      return (
        extra(0) ?? {
          kind: 'logs',
          process: null,
          level: null,
          op: null,
          since: null,
          until: null,
          follow: false,
        }
      )
    case 'verbose':
      if (rest[0] !== 'on' && rest[0] !== 'off') {
        return {
          kind: 'usage',
          message:
            rest[0] === undefined ? 'Name on or off' : `Unknown verbose command ${quote(rest[0])}`,
        }
      }
      return extra(1) ?? { kind: 'verbose', on: rest[0] === 'on' }
    case 'perf':
      if (rest[0] !== 'on' && rest[0] !== 'off') {
        return {
          kind: 'usage',
          message:
            rest[0] === undefined ? 'Name on or off' : `Unknown perf command ${quote(rest[0])}`,
        }
      }
      return extra(1) ?? { kind: 'perf', on: rest[0] === 'on' }
    case 'devices':
      if (rest.length === 0) return { kind: 'devices' }
      if (rest[0] !== 'remove') {
        return { kind: 'usage', message: `Unknown devices command ${quote(rest[0]!)}` }
      }
      if (rest.length < 2) return { kind: 'usage', message: "Name the device's id to remove" }
      return extra(2) ?? { kind: 'devices-remove', id: rest[1]! }
    case 'hosts':
      return parseHosts(rest)
    case 'requests':
      if (rest.length === 0) return { kind: 'requests', watch: false }
      if (rest[0] === 'reject') return extra(1) ?? { kind: 'requests-reject' }
      if (rest[0] !== 'add') {
        return { kind: 'usage', message: `Unknown requests command ${quote(rest[0]!)}` }
      }
      return extra(2) ?? { kind: 'requests-add', name: rest[1] ?? null }
    case 'direct':
      return parseDirect(rest, yes)
    case 'web-admin':
      if (rest[0] === undefined || rest[0] === 'status') {
        return extra(rest[0] ? 1 : 0) ?? { kind: 'web-admin' }
      }
      if (rest[0] === 'on' || rest[0] === 'off') {
        return extra(1) ?? { kind: 'web-admin-set', enabled: rest[0] === 'on' }
      }
      return { kind: 'usage', message: `Unknown web-admin command ${quote(rest[0])}` }
    case 'terminal':
      if (rest[0] === undefined) return { kind: 'terminal' }
      if (rest[0] !== 'on' && rest[0] !== 'off') {
        return { kind: 'usage', message: `Unknown terminal command ${quote(rest[0])}` }
      }
      return extra(1) ?? { kind: 'terminal-set', allowed: rest[0] === 'on' }
    case 'relay':
      if (rest[0] === undefined) return { kind: 'relay' }
      if (rest[0] === 'status') return extra(1) ?? { kind: 'relay' }
      if (rest[0] === 'list') return extra(1) ?? { kind: 'relay-list' }
      if (rest[0] === 'use') {
        if (rest[1] === undefined)
          return { kind: 'usage', message: 'Name the link the relay printed' }
        return extra(2) ?? { kind: 'relay-use', link: rest[1] }
      }
      if (rest[0] === 'add') {
        if (rest[1] === undefined)
          return { kind: 'usage', message: 'Name the link the relay printed' }
        return extra(2) ?? { kind: 'relay-add', link: rest[1] }
      }
      if (rest[0] === 'remove') {
        if (rest[1] === undefined)
          return { kind: 'usage', message: 'Name the relay id or URL to remove' }
        return extra(2) ?? { kind: 'relay-remove', target: rest[1] }
      }
      if (rest[0] === 'enable' || rest[0] === 'disable') {
        if (rest[1] === undefined) {
          return {
            kind: 'usage',
            message: `Name the relay to ${rest[0]} (official, community, or a self-hosted id/URL)`,
          }
        }
        return extra(2) ?? { kind: 'relay-toggle', target: rest[1], enabled: rest[0] === 'enable' }
      }
      if (rest[0] === 'order') {
        const targets = rest.slice(1)
        if (targets.length === 0) {
          return {
            kind: 'usage',
            message:
              'Name one or more relay slots in priority order (e.g. own:home official community)',
          }
        }
        return { kind: 'relay-order', targets }
      }
      if (rest[0] === 'mode') {
        if (rest[1] === undefined) {
          return { kind: 'usage', message: 'Name the routing mode: priority or auto' }
        }
        if (!isRelayRoutingMode(rest[1])) {
          return {
            kind: 'usage',
            message: `The relay mode is priority or auto, not ${quote(rest[1])}`,
          }
        }
        return extra(2) ?? { kind: 'relay-mode', mode: rest[1] }
      }
      if (rest[0] === 'kettu') {
        if (rest[1] === undefined || rest[1] === 'on') {
          return extra(rest[1] ? 2 : 1) ?? { kind: 'relay-set', official: true }
        }
        if (rest[1] === 'off') return extra(2) ?? { kind: 'relay-set', official: false }
        return { kind: 'usage', message: `Unknown relay command ${quote(rest[1])}` }
      }
      if (rest[0] === 'own') {
        if (rest[1] === undefined || rest[1] === 'on') {
          return extra(rest[1] ? 2 : 1) ?? { kind: 'relay-set', own: true }
        }
        if (rest[1] === 'off') return extra(2) ?? { kind: 'relay-set', own: false }
        return { kind: 'usage', message: `Unknown relay command ${quote(rest[1])}` }
      }
      if (rest[0] === 'off') {
        return extra(1) ?? { kind: 'relay-set', official: false, own: false }
      }
      return { kind: 'usage', message: `Unknown relay command ${quote(rest[0])}` }
    case 'service':
      if (rest[0] === 'install') return extra(1) ?? { kind: 'service-install' }
      if (rest[0] === 'uninstall') return extra(1) ?? { kind: 'service-uninstall' }
      if (rest[0] === undefined) return { kind: 'usage', message: 'Name install or uninstall' }
      return { kind: 'usage', message: `Unknown service command ${quote(rest[0])}` }
    case 'proxy':
      return parseProxy(rest)
    case 'mcp':
      return parseMcp(rest)
    case 'sync':
      return parseSync(rest, yes)
    default:
      return { kind: 'usage', message: `Unknown command ${quote(name)}` }
  }
}

function parseProxy(rest: string[]): Command {
  const [action, arg1, extra] = rest
  if (action === undefined || action === 'status') {
    return arg1 !== undefined
      ? { kind: 'usage', message: `Unexpected argument ${quote(arg1)}` }
      : { kind: 'proxy-status' }
  }
  if (action === 'help') {
    return arg1 !== undefined
      ? { kind: 'usage', message: `Unexpected argument ${quote(arg1)}` }
      : { kind: 'proxy-help' }
  }
  if (action === 'clear') {
    return arg1 !== undefined
      ? { kind: 'usage', message: `Unexpected argument ${quote(arg1)}` }
      : { kind: 'proxy-clear' }
  }
  if (action === 'off') {
    return arg1 !== undefined
      ? { kind: 'usage', message: `Unexpected argument ${quote(arg1)}` }
      : { kind: 'proxy-off' }
  }
  if (action === 'set') {
    if (extra !== undefined) {
      return { kind: 'usage', message: `Unexpected argument ${quote(extra)}` }
    }
    // Resolved and validated in `proxySetCommand` once options (`--mode`, `--no-proxy`) are checked.
    return { kind: 'proxy-set', proxy: { mode: 'environment' } }
  }
  return { kind: 'usage', message: `Unknown proxy command ${quote(action)}` }
}

function proxySetCommand(rawUrl: string | null, given: Given): Command {
  const modeOption = given.get('mode')?.value
  const noProxyOption = given.get('no-proxy')?.value
  const mode = modeOption ?? 'custom'
  if (mode !== 'custom' && mode !== 'environment' && mode !== 'off') {
    return {
      kind: 'usage',
      message: `The proxy mode is custom, environment or off, not ${quote(mode)}`,
    }
  }
  if (mode === 'environment' || mode === 'off') {
    if (rawUrl !== null) {
      return {
        kind: 'usage',
        message: `Do not pass a proxy URL with --mode ${mode}`,
      }
    }
    if (noProxyOption !== undefined) {
      return {
        kind: 'usage',
        message: `'--no-proxy' is only for --mode custom`,
      }
    }
    return { kind: 'proxy-set', proxy: { mode } }
  }
  if (rawUrl === null) {
    return {
      kind: 'usage',
      message: 'Name a proxy URL such as http://127.0.0.1:7897 (or pass --mode environment|off)',
    }
  }
  const url = rawUrl.trim()
  if (url.length > MAX_PROXY_URL_LENGTH) {
    return {
      kind: 'usage',
      message: `Proxy URL must be at most ${MAX_PROXY_URL_LENGTH} characters`,
    }
  }
  const problem = validateDaemonCustomProxy({ mode: 'custom', url, noProxy: '' })
  if (problem !== null) {
    return {
      kind: 'usage',
      message: problem,
    }
  }
  const normalizedUrl = normalizeCustomProxyUrl(url)
  const noProxy = (noProxyOption ?? '').trim()
  if (noProxy.length > MAX_PROXY_NO_PROXY_LENGTH) {
    return {
      kind: 'usage',
      message: `--no-proxy must be at most ${MAX_PROXY_NO_PROXY_LENGTH} characters`,
    }
  }
  return {
    kind: 'proxy-set',
    proxy: {
      mode: 'custom',
      url: normalizedUrl,
      noProxy,
    },
  }
}

function parseMcp(rest: string[]): Command {
  const [action, value, extra] = rest
  if (action === undefined || action === 'status') {
    return value !== undefined
      ? { kind: 'usage', message: `Unexpected argument ${quote(value)}` }
      : { kind: 'mcp-status' }
  }
  if (action === 'on' || action === 'off') {
    return value !== undefined
      ? { kind: 'usage', message: `Unexpected argument ${quote(value)}` }
      : { kind: 'mcp-set', patch: { enabled: action === 'on' } }
  }
  if (action === 'rotate-token') {
    return value !== undefined
      ? { kind: 'usage', message: `Unexpected argument ${quote(value)}` }
      : { kind: 'mcp-rotate-token' }
  }
  if (action === 'http') {
    if (value === undefined) return { kind: 'usage', message: 'Name on or off' }
    if (extra !== undefined)
      return { kind: 'usage', message: `Unexpected argument ${quote(extra)}` }
    if (value !== 'on' && value !== 'off') {
      return { kind: 'usage', message: `Unknown mcp http command ${quote(value)}` }
    }
    return { kind: 'mcp-set', patch: { httpEnabled: value === 'on' } }
  }
  if (action === 'port') {
    if (value === undefined) {
      return {
        kind: 'usage',
        message: `Name a port (${EXTERNAL_MCP_PORT_MIN}-${EXTERNAL_MCP_PORT_MAX}) or auto`,
      }
    }
    if (extra !== undefined)
      return { kind: 'usage', message: `Unexpected argument ${quote(extra)}` }
    if (value === 'auto' || value === '0') {
      return { kind: 'mcp-set', patch: { port: 0 } }
    }
    const port = parsePort(value)
    if (port === null || port < EXTERNAL_MCP_PORT_MIN || port > EXTERNAL_MCP_PORT_MAX) {
      return {
        kind: 'usage',
        message: `Port must be auto (0) or an integer from ${EXTERNAL_MCP_PORT_MIN} to ${EXTERNAL_MCP_PORT_MAX}`,
      }
    }
    return { kind: 'mcp-set', patch: { port } }
  }
  return { kind: 'usage', message: `Unknown mcp command ${quote(action)}` }
}

const ALL_SYNC_DOMAINS: readonly ConfigSyncDomainKey[] = [
  ...CONFIG_SYNC_CORE_DOMAINS,
  ...CONFIG_SYNC_OPTIONAL_KEYS,
]

function parseSync(rest: string[], yes: boolean): Command {
  const [action, arg1, arg2, extra] = rest
  if (action === undefined || action === 'status') {
    return arg1 !== undefined
      ? { kind: 'usage', message: `Unexpected argument ${quote(arg1)}` }
      : { kind: 'sync-status' }
  }
  if (action === 'init') {
    return arg1 !== undefined
      ? { kind: 'usage', message: `Unexpected argument ${quote(arg1)}` }
      : { kind: 'sync-init' }
  }
  if (action === 'now') {
    return arg1 !== undefined
      ? { kind: 'usage', message: `Unexpected argument ${quote(arg1)}` }
      : { kind: 'sync-now', acceptReset: false }
  }
  if (action === 'on' || action === 'off') {
    return arg1 !== undefined
      ? { kind: 'usage', message: `Unexpected argument ${quote(arg1)}` }
      : { kind: 'sync-set-enabled', enabled: action === 'on' }
  }
  if (action === 'restore') {
    if (arg1 === undefined)
      return { kind: 'usage', message: 'Provide the recovery code to restore' }
    if (arg2 !== undefined) return { kind: 'usage', message: `Unexpected argument ${quote(arg2)}` }
    return { kind: 'sync-restore', recoveryCode: arg1 }
  }
  if (action === 'handoff') {
    if (arg2 !== undefined) return { kind: 'usage', message: `Unexpected argument ${quote(arg2)}` }
    return { kind: 'sync-handoff', targetHostId: arg1 ?? null }
  }
  if (action === 'backend') {
    if (arg1 === undefined) {
      return { kind: 'usage', message: 'Name a backend id (kettu-cloud, own-relay, or plugin id)' }
    }
    if (arg2 !== undefined) return { kind: 'usage', message: `Unexpected argument ${quote(arg2)}` }
    return { kind: 'sync-set-backend', backendId: arg1 }
  }
  if (action === 'domain') {
    if (arg1 === undefined) {
      return {
        kind: 'usage',
        message: `Name a sync domain (${ALL_SYNC_DOMAINS.join(', ')}) and on or off`,
      }
    }
    if (!ALL_SYNC_DOMAINS.includes(arg1 as ConfigSyncDomainKey)) {
      return {
        kind: 'usage',
        message: `Unknown sync domain ${quote(arg1)}; choose one of ${ALL_SYNC_DOMAINS.join(', ')}`,
      }
    }
    if (arg2 !== 'on' && arg2 !== 'off') {
      return { kind: 'usage', message: 'Name on or off after the sync domain' }
    }
    if (extra !== undefined)
      return { kind: 'usage', message: `Unexpected argument ${quote(extra)}` }
    return {
      kind: 'sync-set-domain',
      domain: arg1 as ConfigSyncDomainKey,
      enabled: arg2 === 'on',
    }
  }
  if (action === 'auto-trust' || action === 'gate') {
    if (arg1 !== 'on' && arg1 !== 'off') {
      return { kind: 'usage', message: 'Name on or off' }
    }
    if (arg2 !== undefined) return { kind: 'usage', message: `Unexpected argument ${quote(arg2)}` }
    return action === 'auto-trust'
      ? { kind: 'sync-set-auto-trust', enabled: arg1 === 'on' }
      : { kind: 'sync-set-gate', enabled: arg1 === 'on' }
  }
  if (action === 'reset') {
    if (arg1 !== undefined) return { kind: 'usage', message: `Unexpected argument ${quote(arg1)}` }
    return { kind: 'sync-reset', yes }
  }
  return { kind: 'usage', message: `Unknown sync command ${quote(action)}` }
}

function parseDirect(rest: string[], yes: boolean): Command {
  const [action, value, extra] = rest
  if (action === undefined) return { kind: 'direct' }
  if (action === 'listen') {
    const words = rest.slice(1)
    const parsed = parseListenWords(words)
    if (parsed) return { kind: 'direct-listen', listen: parsed.listen }
    if (words.some((word) => word.includes(','))) {
      return {
        kind: 'usage',
        message:
          'Separate interface names and IP addresses with spaces, not commas (for example, kettu direct listen lo eth0)',
      }
    }
    return { kind: 'usage', message: LISTEN_PROBLEM }
  }
  if (action !== 'port' && action !== 'add' && action !== 'remove' && action !== 'web') {
    return { kind: 'usage', message: `Unknown direct command ${quote(action)}` }
  }
  if (value === undefined) {
    return {
      kind: 'usage',
      message:
        action === 'port'
          ? 'Name the port to listen on'
          : action === 'web'
            ? 'Name on or off'
            : 'Name the address, as host:port',
    }
  }
  if (extra !== undefined) return { kind: 'usage', message: `Unexpected argument ${quote(extra)}` }
  if (action === 'web') {
    if (value !== 'on' && value !== 'off') {
      return { kind: 'usage', message: `Unknown direct web command ${quote(value)}` }
    }
    return { kind: 'direct-web', enabled: value === 'on' }
  }
  if (action === 'port') {
    const port = parsePort(value)
    return port === null
      ? { kind: 'usage', message: PORT_PROBLEM }
      : { kind: 'direct-port', port, yes }
  }
  const address = parseAddress(value)
  if (!address) return { kind: 'usage', message: ADDRESS_PROBLEM }
  return { kind: action === 'add' ? 'direct-add' : 'direct-remove', address }
}

/** 解析 `kettu hosts` 子命令：`discover`、`add`、`pair`、`ssh`、`remove`。 */
function parseHosts(rest: string[]): Command {
  const [action, value, extra] = rest
  if (action === undefined) return { kind: 'hosts' }
  if (action === 'discover') {
    return value !== undefined
      ? { kind: 'usage', message: `Unexpected argument ${quote(value)}` }
      : { kind: 'hosts-discover' }
  }
  if (action === 'add') {
    if (value === undefined) {
      return { kind: 'usage', message: 'Name the pairing link or 8-character code to add' }
    }
    if (extra !== undefined)
      return { kind: 'usage', message: `Unexpected argument ${quote(extra)}` }
    const trimmed = value.trim()
    if (parsePairingLink(trimmed)) {
      return { kind: 'hosts-add', link: trimmed }
    }
    const shortCode = normalizeShortPairingCode(trimmed)
    if (shortCode) {
      return { kind: 'hosts-add-code', code: shortCode }
    }
    return { kind: 'usage', message: 'That is not a valid Kettu pairing link or 8-character code' }
  }
  if (action === 'pair') {
    if (value === undefined) return { kind: 'usage', message: "Name the host's relay id to pair" }
    if (extra !== undefined)
      return { kind: 'usage', message: `Unexpected argument ${quote(extra)}` }
    if (!isRelayHostId(value)) {
      return { kind: 'usage', message: 'That is not a valid relay host id' }
    }
    return { kind: 'hosts-pair', relayId: value, reverse: false }
  }
  if (action === 'ssh') {
    if (value === undefined) return { kind: 'usage', message: 'Name the SSH target, as user@host' }
    if (extra !== undefined)
      return { kind: 'usage', message: `Unexpected argument ${quote(extra)}` }
    // `user@host:2222` names a port; bracketed IPv6 targets are normalized below, and ssh splits URIs.
    let rawTarget = value
    let sshPort: number | undefined
    const colon = value.lastIndexOf(':')
    const single = colon !== -1 && value.indexOf(':') === colon && !/^ssh:\/\//i.test(value)
    if (single) rawTarget = value.slice(0, colon)
    const badPort: Command = {
      kind: 'usage',
      message: 'SSH port must be a number from 1 to 65535',
    }
    if (single) {
      const portText = value.slice(colon + 1)
      if (parseSshTarget(rawTarget)) {
        const port = /^\d+$/.test(portText) ? parseSshPort(Number(portText)) : null
        if (port === null) return badPort
        sshPort = port
      }
    }
    if (sshTargetProblem(rawTarget) === 'port') return badPort
    const normalized = normalizeSshAddressTarget(rawTarget)
    if (!normalized) {
      return { kind: 'usage', message: 'That is not a valid SSH target' }
    }
    const resolvedPort = sshPort ?? normalized.sshPort
    return {
      kind: 'hosts-ssh',
      address: {
        target: normalized.target,
        ...(resolvedPort !== undefined ? { sshPort: resolvedPort } : {}),
      },
    }
  }
  if (action === 'remove') {
    if (value === undefined) return { kind: 'usage', message: "Name the host's id to remove" }
    if (extra !== undefined)
      return { kind: 'usage', message: `Unexpected argument ${quote(extra)}` }
    return { kind: 'hosts-remove', id: value }
  }
  return { kind: 'usage', message: `Unknown hosts command ${quote(action)}` }
}
