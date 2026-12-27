// Managed SSH MCP tools for Kettu's built-in MCP server:
//   ssh_list_servers, ssh_request_access, ssh_read_file, ssh_exec,
//   ssh_list_ports, ssh_forward_port, ssh_stop_forward
// All tools are pre-allowed at agent start so Kettu's own cards are the single approval gate.
// Tools are exposed only when managed SSH is enabled and at least one server is configured.

import { randomUUID } from 'node:crypto'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { CONTROL_WAIT_MS } from '@shared/control'
import {
  DEFAULT_SSH_EXEC_TIMEOUT_SEC,
  DEFAULT_SSH_LEASE_MINUTES,
  isLikelySecretFile,
  isValidSshPort,
  MAX_SSH_BATCH_CONCURRENCY,
  MAX_SSH_EXEC_TIMEOUT_SEC,
  MAX_SSH_PORT_FORWARDS_PER_SESSION,
  MAX_SSH_PORT_NUMBER,
  MAX_SSH_READ_BYTES,
  MAX_SSH_READ_LINES,
  MIN_SSH_LOCAL_FORWARD_PORT,
  findSshServerBySelector,
  normalizeSshForwardRemoteHost,
  normalizeSshText,
  resolveSshTargets,
  sshServerDisplayName,
  validateSshCommand,
  validateSshForwardLocalPort,
  type ManagedSshServer,
  type SshAccessLevel,
  type SshAuditRecord,
  type SshLeaseDurationMinutes,
  type SshPortForward,
  type SshRevokeLeaseParams,
  type SshSecretsPush,
  type SshVaultSnapshot,
} from '@shared/ssh-vault'
import type {
  BotSshAccessEntry,
  BotSshAccessOutcome,
  FromDevice,
  SshAccessEntry,
  SshAccessOutcome,
  SshAlertEntry,
  SshEntryTarget,
  SshExecEntry,
  SshExecNodeOutcome,
  SshExecOutcome,
} from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import {
  SshAccessRevokedError,
  SshBotAccess,
  type BotSshGrants,
  type BotSshTurn,
} from './bot-access'
import {
  SshClientPool,
  SshExecAbortedError,
  SshHostKeyMismatchError,
  SshUnverifiedHostError,
} from './client-pool'
import { gateFor, type AccessTier } from '../permission-gates'
import { evaluateSshExecPolicy, SshLeaseManager, type SshSessionMode } from './policy'
import { ambiguousSshTargets } from './targets'
import {
  parseRemoteListeningPortsOutput,
  REMOTE_PORT_PROBE_COMMAND,
  SshPortForwardManager,
  SshPortForwardPolicyError,
} from './port-forward'
import { SshSignInError, type SshSignIn } from './sign-in'
import type { SystemSshTransportOptions } from './system-transport'

export const SSH_LIST_SERVERS = 'ssh_list_servers'
export const SSH_REQUEST_ACCESS = 'ssh_request_access'
export const SSH_READ_FILE = 'ssh_read_file'
export const SSH_EXEC = 'ssh_exec'
export const SSH_LIST_PORTS = 'ssh_list_ports'
export const SSH_FORWARD_PORT = 'ssh_forward_port'
export const SSH_STOP_FORWARD = 'ssh_stop_forward'

export const SSH_TOOL_NAMES = [
  SSH_LIST_SERVERS,
  SSH_REQUEST_ACCESS,
  SSH_READ_FILE,
  SSH_EXEC,
  SSH_LIST_PORTS,
  SSH_FORWARD_PORT,
  SSH_STOP_FORWARD,
]

const NAMES = new Set(SSH_TOOL_NAMES)

export function isSshToolName(name: string): boolean {
  return NAMES.has(name)
}

export const SSH_TOOLS: Tool[] = [
  {
    name: SSH_LIST_SERVERS,
    title: 'List managed SSH servers',
    description:
      'Lists remote SSH servers managed by Kettu on this host (display names, aliases, groups, ' +
      'environment tier, purpose notes, fingerprint verification status, and active session ' +
      'leases). Other SSH tools take a server by its name, alias or address (user@host:port). ' +
      'Never exposes credentials or private keys. Call this first whenever a server is mentioned: the askpass or SSH setup of this computer does not tell whether Kettu can reach it.',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', maxLength: 64, description: 'Optional group name filter.' },
        tier: {
          type: 'string',
          enum: ['standard', 'production'],
          description: 'Optional environment tier filter.',
        },
        query: {
          type: 'string',
          maxLength: 120,
          description: 'Optional substring filter over name, alias, group, or note.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: SSH_REQUEST_ACCESS,
    title: 'Request managed SSH access lease',
    description:
      'Call ssh_list_servers first. Requests a time-limited session access lease for one or more managed SSH servers (by name, ' +
      'alias, address or "group:<name>"). Grants immediately in Full access and Auto; otherwise displays an approval ' +
      'card to the user. If the user has not ' +
      'answered within ~20s, returns status "pending" (not yet approved or denied); call again ' +
      'with the exact same arguments to continue waiting without opening a second card, or end ' +
      'the turn and Kettu will keep the card open and notify you once the user responds. In a ' +
      "Bot's session, asks the user to grant the Bot one server instead, for this session or for good.",
    inputSchema: {
      type: 'object',
      properties: {
        servers: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: { type: 'string', minLength: 1, maxLength: 300 },
          description:
            'Servers by name, alias or address (user@host:port), or "group:<groupName>" selectors.',
        },
        level: {
          type: 'string',
          enum: ['read', 'exec'],
          description: '"read" for SFTP file/log reading only; "exec" to also request commands.',
        },
        reason: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description: 'Short human-readable reason shown on the approval card.',
        },
        durationMinutes: {
          type: 'integer',
          enum: [15, 30, 0],
          description: 'Suggested duration in minutes (15, 30, or 0 for this session). Default 30.',
        },
      },
      required: ['servers', 'level', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: SSH_READ_FILE,
    title: 'Read a file over managed SSH (SFTP)',
    description:
      'Call ssh_list_servers first. Reads a remote text file or log tail over SFTP from a managed SSH server. Requires an ' +
      'active session access lease ("read" or "exec") and a verified host fingerprint. Enforces ' +
      'hard caps of 2000 lines and 100 KB and refuses binary files.',
    inputSchema: {
      type: 'object',
      properties: {
        server: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description: 'Target server: its name, alias or address (user@host:port).',
        },
        path: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          description: 'Absolute remote path.',
        },
        tailLines: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SSH_READ_LINES,
          description: 'Read only the last N lines (ideal for log files).',
        },
        maxBytes: {
          type: 'integer',
          minimum: 1024,
          maximum: MAX_SSH_READ_BYTES,
          description: 'Maximum bytes to transfer (default and max 100 KB).',
        },
      },
      required: ['server', 'path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: SSH_EXEC,
    title: 'Run a non-interactive command over managed SSH',
    description:
      'Call ssh_list_servers first, and do not judge from the askpass or SSH setup of this computer whether a server can be reached. Executes a non-interactive shell command on one or more managed SSH servers (by name, ' +
      'alias, address or "group:<name>"). In Full access mode, runs directly without approval cards. In Auto, runs ' +
      'ordinary commands on non-production servers directly (any number at once), and asks for ' +
      'explicit confirmation before high-risk commands and anything on production servers. In ' +
      'other modes, requires an active "exec" lease, and production servers, high-risk commands, ' +
      'and batches over 3 servers ask for explicit confirmation with ' +
      'canary-first execution and automatic circuit breaking on error. If confirmation is ' +
      'required and the user has not answered within ~20s, returns status "pending" (the command ' +
      'has NOT executed yet): call again with the exact same arguments to keep waiting without ' +
      'opening a second card, and do not skip ahead assuming it ran; if your turn ends first, ' +
      'the approval card stays open and Kettu will notify you once the user answers. Once ' +
      'approved, long-running commands honor timeoutSec across turn boundaries and return status ' +
      '"running_in_background" if still executing after ~20s — do not start a duplicate command; ' +
      'call again with the exact same arguments or wait for Kettu to notify you when it finishes. ' +
      'If waiting times out (status "timed_out") or the SSH channel drops after launch, check ' +
      'remote process and lock state before retrying.',
    inputSchema: {
      type: 'object',
      properties: {
        servers: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: { type: 'string', minLength: 1, maxLength: 300 },
          description:
            'Target servers by name, alias or address (user@host:port), or "group:<groupName>" selectors.',
        },
        command: {
          type: 'string',
          minLength: 1,
          maxLength: 16384,
          description: 'Non-interactive shell command to execute.',
        },
        cwd: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          description: 'Optional remote working directory.',
        },
        timeoutSec: {
          type: 'integer',
          minimum: 5,
          maximum: MAX_SSH_EXEC_TIMEOUT_SEC,
          description: 'Per-server timeout in seconds (default 60, max 300).',
        },
        canary: {
          type: 'boolean',
          description: 'Whether to prefer canary-first execution on batches > 3 servers.',
        },
      },
      required: ['servers', 'command'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: SSH_LIST_PORTS,
    title: 'List listening TCP ports over managed SSH',
    description:
      'Probes active TCP LISTEN ports (bind address, port, PID, and process name) on a managed ' +
      'SSH server, automatically supporting Linux (ss / netstat) and macOS (lsof). Requires an ' +
      'active session access lease ("read" or "exec") and a verified host fingerprint.',
    inputSchema: {
      type: 'object',
      properties: {
        server: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description: 'Target server: its name, alias or address (user@host:port).',
        },
      },
      required: ['server'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: SSH_FORWARD_PORT,
    title: 'Forward a remote loopback SSH port to local 127.0.0.1',
    description:
      'Creates a local TCP tunnel bound strictly to 127.0.0.1 over a verified managed SSH ' +
      'session, returning a local preview URL (e.g. http://127.0.0.1:xxxxx) ready for ' +
      'browser_navigate. Only remote loopback targets (127.0.0.1, ::1, localhost) are allowed ' +
      `to prevent internal network pivoting (limit ${MAX_SSH_PORT_FORWARDS_PER_SESSION} per session). ` +
      'Tunnels automatically close when the SSH lease expires, the session ends, or the connection drops.',
    inputSchema: {
      type: 'object',
      properties: {
        server: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description: 'Target server: its name, alias or address (user@host:port).',
        },
        remotePort: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SSH_PORT_NUMBER,
          description: 'Remote TCP port to forward (1..65535).',
        },
        remoteHost: {
          type: 'string',
          enum: ['127.0.0.1', '::1', 'localhost'],
          description:
            'Remote loopback address (default "127.0.0.1"). Services listening on 0.0.0.0 or :: are reachable via 127.0.0.1 or ::1.',
        },
        localPort: {
          type: 'integer',
          minimum: MIN_SSH_LOCAL_FORWARD_PORT,
          maximum: MAX_SSH_PORT_NUMBER,
          description: `Optional local 127.0.0.1 port (${MIN_SSH_LOCAL_FORWARD_PORT}..${MAX_SSH_PORT_NUMBER}); omit for an OS-assigned random port.`,
        },
      },
      required: ['server', 'remotePort'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: SSH_STOP_FORWARD,
    title: 'Stop or list active SSH port forwards',
    description:
      'Closes an active SSH port forward belonging to this session by id, or lists all active ' +
      'SSH port forwards for this session when id is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Forward id returned by ssh_forward_port; omit to list active forwards.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

export type SshAccessAskDraft = Omit<
  SshAccessEntry,
  'kind' | 'id' | 'expiresAt' | 'outcome' | 'device' | 'after'
>

export type SshAccessAnswer =
  | {
      decision: 'allow' | 'allow_readonly'
      durationMinutes: SshLeaseDurationMinutes
      device?: FromDevice
    }
  | { decision: 'deny' | 'expired' | 'ended'; device?: FromDevice }

export type SshExecAskDraft = Omit<
  SshExecEntry,
  | 'kind'
  | 'id'
  | 'expiresAt'
  | 'phase'
  | 'outcome'
  | 'device'
  | 'after'
  | 'canaryResult'
  | 'progress'
>

export type SshExecAnswer =
  | { decision: 'run'; canary: boolean; canaryAlias?: string; device?: FromDevice }
  | { decision: 'deny' | 'expired' | 'ended'; device?: FromDevice }

export type SshRolloutAnswer =
  | { decision: 'continue'; device?: FromDevice }
  | { decision: 'stop' | 'expired' | 'ended'; device?: FromDevice }

export type BotSshAskDraft = Omit<
  BotSshAccessEntry,
  'kind' | 'id' | 'expiresAt' | 'outcome' | 'device' | 'after'
>

export type BotSshAnswer = BotSshAccessOutcome & { device?: FromDevice }

export type SshAlertDraft = Omit<SshAlertEntry, 'kind' | 'id' | 'after'>

export interface SshToolsDeps {
  hostName(): string
  vault(): SshVaultSnapshot
  secrets(): SshSecretsPush
  sessionMode(sessionId: string): {
    mode: SshSessionMode
    /** The tier of Kettu's shared gate (`gateFor`) for the session. */
    tier: AccessTier
    unattended: boolean
    /** Someone else's text set off the session's turn. */
    outside?: boolean
    agentName: string
  }
  askAccess(
    sessionId: string,
    draft: SshAccessAskDraft,
  ): { entryId: string; answer: Promise<SshAccessAnswer> } | null
  settleAccess(
    sessionId: string,
    entryId: string,
    outcome: SshAccessOutcome,
    device?: FromDevice,
  ): void
  markLeaseRevokedOnEntry?(sessionId: string, leaseId: string, closedConnections: number): void
  askExec(
    sessionId: string,
    draft: SshExecAskDraft,
  ): { entryId: string; answer: Promise<SshExecAnswer> } | null
  recordExecDirect(sessionId: string, draft: SshExecAskDraft): string | null
  /** Lets the user answer a server that asks them while a command of the session connects. */
  signIn?(sessionId: string): SshSignIn
  updateExec(
    sessionId: string,
    entryId: string,
    changes: Partial<
      Pick<SshExecEntry, 'phase' | 'canaryResult' | 'progress' | 'expiresAt' | 'outcome' | 'device'>
    >,
  ): void
  askRollout(sessionId: string, entryId: string): Promise<SshRolloutAnswer>
  recordAlert(sessionId: string, draft: SshAlertDraft): void
  audit(record: SshAuditRecord): void
  onLeasesChanged?(leases: ReturnType<SshLeaseManager['listActive']>): void
  onForwardsChanged?(forwards: SshPortForward[]): void
  /** 可选覆盖单会话并发端口转发上限（主要用于单测）。 */
  maxForwardsPerSession?: number
  /** 可选覆盖主机全局并发端口转发上限（主要用于单测）。 */
  maxForwardsTotal?: number
  /**
   * For a Bot's session, the Bot's name and the SSH servers it is granted at the level this
   * session may use them; null for any other session. With `standing`, whatever turn it runs now:
   * in turns someone else's text set off, or in all.
   */
  botGrants?(sessionId: string, standing?: { outside: boolean }): BotSshGrants | null
  /** Ends a card of a Bot's session that may no longer use its servers. */
  endAsk?(sessionId: string, entryId: string): void
  /** Shows a Bot's ask for one SSH server, waiting as long as the Bot's other grant cards. */
  askBotAccess?(
    sessionId: string,
    draft: Omit<BotSshAskDraft, 'botId' | 'botName'>,
  ): { entryId: string; answer: Promise<BotSshAnswer> } | null
  /** Applies what the user allowed on a Bot's SSH ask: for this session, or added to its grants. */
  grantBotAccess?(
    sessionId: string,
    grant: {
      serverId: string
      level: SshAccessLevel
      name: string
      permanent: boolean
      /** Someone else's text set off the turn that asked, so later turns like it may use it too. */
      outside: boolean
    },
  ): Promise<void>
  /** Reports the outcome of an SSH approval card back to the session after its turn ended. */
  tell?(sessionId: string, text: string): void | Promise<void>
  /** Called when a session may no longer be owed the outcome of an SSH job. */
  outcomeSettled?(sessionId: string): void
  waitMs?: number
  /** Options forwarded to the system-ssh transport (app data path, test overrides). */
  systemTransport?: SystemSshTransportOptions
}

type PendingJobStage = 'awaiting_approval' | 'running' | 'awaiting_rollout'

type NodeTermination =
  | 'ok'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'aborted_after_launch'
  | 'disconnected_after_launch'
  | 'access_revoked'
  | 'skipped'

interface NodeExecResult {
  node: SshExecNodeOutcome
  remoteStarted: boolean
  maybeStillRunning: boolean
  termination: NodeTermination
}

interface PendingJob {
  key: string
  sessionId: string
  kindLabel: string
  summaryLabel: string
  stage: PendingJobStage
  servers?: readonly string[]
  timeoutSec?: number
  startedRunningAt?: number
  canaryAlias?: string
  promise: Promise<CallToolResult>
  turn: number
  waiting: number
  came: string | null
  silent: boolean
  told: boolean
}

type SetPendingJobStage = (
  stage: PendingJobStage,
  extra?: { startedRunningAt?: number; canaryAlias?: string },
) => void

const SSH_EXEC_CONTENT_MAX_CHARS = 16_000
const SSH_EXEC_NODE_MAX_CHARS = 6_000
const SSH_JOB_NOTIFY_MAX_CHARS = 1_500
const SSH_JOB_NOTIFY_NODE_MAX_CHARS = 400
const SSH_SERVER_NOTE_MAX_CHARS = 160

function clipText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  const suffix = '... (truncated)'
  if (maxChars <= suffix.length) return value.slice(0, Math.max(0, maxChars))
  return `${value.slice(0, maxChars - suffix.length)}${suffix}`
}

function formatListedServer(item: {
  alias: string
  name: string
  groups: readonly string[]
  tier: string
  note: string
  fingerprintVerified: boolean
  activeLease: { leaseId: string; level: string; expiresAt: number | null } | null
}): string {
  const parts: string[] = []
  if (item.name !== item.alias) parts.push(`name=${JSON.stringify(item.name)}`)
  parts.push(`tier=${item.tier}`)
  if (item.groups.length > 0) parts.push(`groups=${item.groups.join(',')}`)
  parts.push(`fingerprint=${item.fingerprintVerified ? 'verified' : 'unverified'}`)
  if (item.activeLease) {
    const expiry =
      item.activeLease.expiresAt === null
        ? 'session'
        : `until ${new Date(item.activeLease.expiresAt).toISOString()}`
    parts.push(`lease=${item.activeLease.level} (${expiry})`)
  } else {
    parts.push('lease=none')
  }
  const note = item.note.trim().replace(/\s+/g, ' ')
  if (note) parts.push(`note=${clipText(note, SSH_SERVER_NOTE_MAX_CHARS)}`)
  return `- ${item.alias} (${parts.join(', ')})`
}

function formatNodeBody(node: SshExecNodeOutcome, maxChars: number): string {
  const stdout = node.stdout?.trimEnd() ?? ''
  const stderr = node.stderr?.trimEnd() ?? ''
  const error = node.error?.trim() ?? ''
  if (!stdout && !stderr && !error) return ''

  let remaining = maxChars

  // Preserve diagnostic metadata (`error`, then `stderr`) before allocating the rest to `stdout`
  // so large command output never hides why a command failed or timed out.
  let errorPart = ''
  if (error) {
    const label = 'error: '
    const cap = stdout || stderr ? Math.min(remaining, Math.floor(maxChars * 0.25)) : remaining
    if (cap > label.length) {
      errorPart = `${label}${clipText(error, cap - label.length)}`
      remaining = Math.max(0, remaining - errorPart.length - 1)
    }
  }

  let stderrPart = ''
  if (stderr && remaining > 0) {
    const label = 'stderr:\n'
    const cap = stdout ? Math.min(remaining, Math.floor(maxChars * 0.35)) : remaining
    if (cap > label.length) {
      stderrPart = `${label}${clipText(stderr, cap - label.length)}`
      remaining = Math.max(0, remaining - stderrPart.length - 1)
    }
  }

  let stdoutPart = ''
  if (stdout && remaining > 0) {
    const label = 'stdout:\n'
    if (remaining > label.length) {
      stdoutPart = `${label}${clipText(stdout, remaining - label.length)}`
    }
  }

  const parts: string[] = []
  if (stdoutPart) parts.push(stdoutPart)
  if (stderrPart) parts.push(stderrPart)
  if (errorPart) parts.push(errorPart)
  return parts.join('\n')
}

function formatNodeOutcomes(
  nodes: readonly SshExecNodeOutcome[],
  options: { totalBudget: number; perNodeBudget: number },
): string {
  if (nodes.length === 0) return ''
  const entries: string[] = []
  let remaining = options.totalBudget
  for (const node of nodes) {
    const header = `${node.alias} (${node.status}${node.exitCode !== null ? `, exit ${node.exitCode}` : ''}${node.truncated ? ', truncated' : ''})`
    const hasBody = Boolean(node.stdout?.trimEnd() || node.stderr?.trimEnd() || node.error?.trim())
    if (!hasBody) {
      entries.push(header)
      remaining = Math.max(0, remaining - header.length - 1)
      continue
    }
    const maxBody = Math.min(options.perNodeBudget, Math.max(0, remaining - header.length - 2))
    if (maxBody <= 16) {
      entries.push(`${header} (output omitted due to length limit)`)
      continue
    }
    const body = formatNodeBody(node, maxBody)
    if (!body) {
      entries.push(header)
      remaining = Math.max(0, remaining - header.length - 1)
      continue
    }
    const entry = `${header}:\n${body}`
    entries.push(entry)
    remaining = Math.max(0, remaining - entry.length - 1)
  }
  return entries.join('\n')
}

function formatJobOutcome(result: CallToolResult): string {
  const text = result.content
    .flatMap((item) => (item.type === 'text' ? [item.text] : []))
    .join('\n')
    .trim()
  const structured = result.structuredContent as
    { message?: unknown; results?: readonly SshExecNodeOutcome[] } | undefined
  if (!structured?.results || structured.results.length === 0) return text
  const summary =
    typeof structured.message === 'string' && structured.message.trim()
      ? structured.message.trim()
      : (text.split('\n')[0]?.trim() ?? text)
  const details = formatNodeOutcomes(structured.results, {
    totalBudget: SSH_JOB_NOTIFY_MAX_CHARS,
    perNodeBudget: SSH_JOB_NOTIFY_NODE_MAX_CHARS,
  })
  return details ? `${summary}\n${details}` : summary
}

function reply(
  text: string,
  data: Record<string, unknown>,
  structuredMessage = text,
): CallToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: { message: structuredMessage, ...data },
  }
}

function failed(message: string, data?: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    ...(data ? { structuredContent: { error: message, ...data } } : {}),
    isError: true,
  }
}

function turnedOff(): CallToolResult {
  return failed('Managed SSH servers are currently disabled on this host.')
}

function formatEndpoint(server: ManagedSshServer): string {
  return `${server.username}@${server.host}:${server.port}`
}

function toEntryTargets(
  servers: readonly ManagedSshServer[],
  allServers: readonly ManagedSshServer[],
): SshEntryTarget[] {
  const byId = new Map(allServers.map((s) => [s.id, s]))
  return servers.map((s) => {
    const jumpAlias = s.jumpServerId ? byId.get(s.jumpServerId)?.alias : s.proxyJump
    return {
      id: s.id,
      alias: s.alias,
      ...(s.name ? { name: s.name } : {}),
      endpoint: formatEndpoint(s),
      tier: s.tier,
      ...(jumpAlias ? { jumpAlias } : {}),
    }
  })
}

function deviceLabel(device?: FromDevice, fallbackHost = 'This computer'): string {
  return device?.name || fallbackHost
}

type BotSshContext = BotSshGrants | null

/**
 * The vault as one session's tools see it: the `servers` it may name, and `routes`, every server,
 * which the route to one of them may pass through as a jump host without being named itself.
 */
type SessionVault = SshVaultSnapshot & {
  routes: readonly ManagedSshServer[]
  /** The turn that calls, in a Bot's session. */
  turn?: BotSshTurn
}

/** Whether Kettu's shared gate grants SSH access to all of `servers` without a card in `tier`. */
function directAccess(tier: AccessTier, servers: readonly ManagedSshServer[]): boolean {
  const production = servers.some((server) => server.tier === 'production')
  return gateFor(tier, production ? 'ssh.access.production' : 'ssh.access') === 'allow'
}

/** The mode a direct grant or run names in the audit log. */
function tierName(tier: AccessTier): string {
  return tier === 'full' ? 'Full access' : 'Auto mode'
}

/** Who approved a direct grant or run, as the audit log shows it. */
function directLabel(tier: AccessTier): string {
  return `Auto (${tierName(tier)})`
}

const BOT_ASK_HINT =
  ' If it is a server the Bot has no grant for, call ssh_request_access to ask the user.'

export class SshTools {
  readonly pool: SshClientPool
  readonly leases: SshLeaseManager
  readonly portForwards: SshPortForwardManager
  readonly botAccess: SshBotAccess
  private readonly pendingJobs = new Map<string, PendingJob>()
  /** Outcomes on their way to a session through `tell`, whose jobs are already gone. */
  private readonly telling = new Map<string, number>()
  /** Turn-scoped aborts for direct (non-card) ssh_exec calls; aborted on turn end. */
  private readonly turnAborts = new Map<string, Set<AbortController>>()
  /** Session-scoped aborts for user-approved segmented ssh_exec jobs; survive normal turn ends. */
  private readonly approvedAborts = new Map<string, Set<AbortController>>()
  private readonly waitMs: number
  /** How often everything was disconnected; an ask from before the last time is void. */
  private disconnects = 0

  constructor(private readonly deps: SshToolsDeps) {
    this.pool = new SshClientPool(deps.systemTransport)
    this.waitMs = deps.waitMs ?? CONTROL_WAIT_MS
    this.portForwards = new SshPortForwardManager({
      maxPerSession: deps.maxForwardsPerSession,
      maxTotal: deps.maxForwardsTotal,
      onChanged: (active) => this.deps.onForwardsChanged?.(active),
    })
    this.leases = new SshLeaseManager(
      (lease, reason) => {
        // 先回收与该租约关联的端口转发隧道，再强制断开对应 SSH 连接，杜绝端口泄漏。
        const stoppedForwards = this.portForwards.stopByServers(lease.sessionId, lease.serverIds)
        const closed = this.pool.disconnectServers(lease.sessionId, lease.serverIds)
        this.deps.markLeaseRevokedOnEntry?.(lease.sessionId, lease.id, closed)
        const forwardNote =
          stoppedForwards.length > 0 ? `, ${stoppedForwards.length} port forward(s) stopped` : ''
        this.deps.audit({
          id: randomUUID(),
          timestamp: Date.now(),
          hostName: this.deps.hostName(),
          sessionId: lease.sessionId,
          agentName: lease.agentName,
          action: 'revoke',
          servers: lease.serverAliases,
          tier: lease.tier,
          summary:
            reason === 'expired'
              ? `Lease expired (${closed} connections closed${forwardNote})`
              : reason === 'session'
                ? `Session ended (${closed} connections closed${forwardNote})`
                : `Lease revoked (${closed} connections closed${forwardNote})`,
          ok: true,
        })
      },
      (active) => this.deps.onLeasesChanged?.(active),
    )
    this.botAccess = new SshBotAccess({
      grants: (sessionId, outside) => this.deps.botGrants?.(sessionId, { outside }) ?? null,
      disconnect: (sessionId, serverIds, hopIds) => {
        const forwards = this.portForwards.stopByServers(sessionId, serverIds).length
        const connections =
          this.pool.disconnectServers(sessionId, serverIds) +
          this.pool.disconnectServers(sessionId, hopIds, { throughHops: true })
        return { connections, forwards }
      },
      forwards: (sessionId) => this.portForwards.list(sessionId),
      stopForward: (forwardId) => void this.portForwards.stop(forwardId),
      endAsk: (sessionId, entryId) => this.deps.endAsk?.(sessionId, entryId),
      audit: (record) => this.deps.audit(record),
      hostName: () => this.deps.hostName(),
      alias: (id) => this.deps.vault().servers.find((s) => s.id === id)?.alias ?? id,
    })
    if (deps.systemTransport) void this.pool.closeLeftControls()
  }

  /** Exposed only when managed SSH is enabled and at least one server is configured. */
  listed(): Tool[] {
    const snap = this.deps.vault()
    if (!snap.enabled || snap.servers.length === 0) return []
    return SSH_TOOLS
  }

  /** Called when the master toggle is turned off or the host shuts down. */
  disconnectAll(): void {
    this.disconnects++
    for (const controllers of this.turnAborts.values()) {
      for (const ac of controllers) ac.abort()
    }
    this.turnAborts.clear()
    for (const controllers of this.approvedAborts.values()) {
      for (const ac of controllers) ac.abort()
    }
    this.approvedAborts.clear()
    for (const job of [...this.pendingJobs.values()]) {
      job.silent = true
      this.dropJob(job)
    }
    this.portForwards.stopAll()
    this.leases.revokeAll()
    this.pool.disconnectAll()
  }

  /**
   * Called at the end of a turn: aborts turn-scoped direct `ssh_exec` calls and releases idle
   * connections, while preserving active port forwards, unanswered approval cards, and already
   * user-approved `ssh_exec` commands so they honor their requested `timeoutSec` and report back
   * to the session once finished.
   */
  abortTurn(sessionId: string): void {
    const controllers = this.turnAborts.get(sessionId)
    if (controllers) {
      for (const ac of controllers) ac.abort()
      this.turnAborts.delete(sessionId)
    }
    this.pool.disconnectSession(sessionId, { keepHeld: true })
    for (const job of [...this.pendingJobs.values()]) {
      if (job.sessionId !== sessionId) continue
      if (job.told) {
        this.dropJob(job)
        continue
      }
      job.turn++
      job.waiting = 0
      if (job.came !== null) this.tellJob(job)
    }
  }

  /** The user stopped the turn: unlike its end, that closes what they signed in to as well. */
  turnStopped(sessionId: string): void {
    this.pool.disconnectSession(sessionId, { keepHeld: true, closeSignedIn: true })
  }

  /** Called when a session stops permanently, archives, or is deleted. */
  abortSession(sessionId: string): void {
    const turnControllers = this.turnAborts.get(sessionId)
    if (turnControllers) {
      for (const ac of turnControllers) ac.abort()
      this.turnAborts.delete(sessionId)
    }
    const approvedControllers = this.approvedAborts.get(sessionId)
    if (approvedControllers) {
      for (const ac of approvedControllers) ac.abort()
      this.approvedAborts.delete(sessionId)
    }
    for (const job of [...this.pendingJobs.values()]) {
      if (job.sessionId !== sessionId) continue
      job.silent = true
      this.dropJob(job)
    }
    this.portForwards.stopBySession(sessionId)
    this.pool.disconnectSession(sessionId)
  }

  /** 当服务器从配置中移除或信任指纹被变更/清除时，立即回收受影响的转发隧道与底层连接。 */
  onVaultServersInvalidated(serverIds: readonly string[]): void {
    if (serverIds.length === 0) return
    this.portForwards.stopByServerIds(serverIds)
    this.pool.disconnectServersAcrossSessions(serverIds)
  }

  /** The user's answer to a card, or `ended` when managed SSH was turned off while it waited. */
  private async answerOf<T extends { decision: string }>(
    answer: Promise<T>,
  ): Promise<T | { decision: 'ended'; device?: undefined }> {
    const asked = this.disconnects
    const given = await answer
    return asked === this.disconnects ? given : { decision: 'ended' }
  }

  /** Revokes one SSH access lease or all active leases for host RPC / settings UI callers. */
  revokeLeasesFromUi(params: SshRevokeLeaseParams): number {
    if (params.all) return this.leases.revokeAll().length
    return this.leases.revoke(params.leaseId) ? 1 : 0
  }

  /** 供 Host RPC / 界面活跃隧道管理条一键断开单条、单会话或全部转发隧道。 */
  stopForwardsFromUi(options: { id?: string; sessionId?: string; all?: boolean }): number {
    let stopped: SshPortForward[] = []
    if (options.all) {
      stopped = this.portForwards.stopAll()
    } else if (options.id) {
      const one = this.portForwards.stop(options.id)
      if (one) stopped = [one]
    } else if (options.sessionId) {
      stopped = this.portForwards.stopBySession(options.sessionId)
    }
    if (stopped.length > 0) {
      const serverAliases = [...new Set(stopped.map((f) => f.serverAlias))]
      this.deps.audit({
        id: randomUUID(),
        timestamp: Date.now(),
        hostName: this.deps.hostName(),
        sessionId: stopped.length === 1 ? stopped[0]!.sessionId : (options.sessionId ?? 'host'),
        agentName: 'User',
        action: 'port_forward',
        servers: serverAliases,
        summary:
          stopped.length === 1
            ? `Stopped port forward ${stopped[0]!.id} (${stopped[0]!.remoteHost}:${stopped[0]!.remotePort} -> 127.0.0.1:${stopped[0]!.localPort})`
            : `Stopped ${stopped.length} port forward(s)`,
        approvedByDevice: this.deps.hostName(),
        ok: true,
      })
    }
    return stopped.length
  }

  /** Grants a session SSH lease directly for Full access and Auto and records an audit entry. */
  private grantFullAccessLease(options: {
    sessionId: string
    agentName: string
    tier: AccessTier
    servers: readonly ManagedSshServer[]
    groupLabel?: string
    level: SshAccessLevel
    durationMinutes: SshLeaseDurationMinutes
  }) {
    const lease = this.leases.grant({
      sessionId: options.sessionId,
      agentName: options.agentName,
      servers: options.servers,
      ...(options.groupLabel ? { groupLabel: options.groupLabel } : {}),
      level: options.level,
      durationMinutes: options.durationMinutes,
      approvedByDevice: directLabel(options.tier),
      unconfirmed: true,
    })
    this.deps.audit({
      id: randomUUID(),
      timestamp: Date.now(),
      hostName: this.deps.hostName(),
      sessionId: options.sessionId,
      agentName: options.agentName,
      action: 'grant',
      servers: lease.serverAliases,
      tier: lease.tier,
      summary: `${options.level === 'read' ? 'Read-only' : 'Read & Execute'} lease · ${options.durationMinutes === 0 ? 'this session' : `${options.durationMinutes} min`} (${tierName(options.tier)})`,
      approvedByDevice: lease.approvedByDevice,
      ok: true,
    })
    return lease
  }

  /**
   * Whether a lease lets the session read `server`. One Kettu gave out by itself in Full access
   * stands for no answer of the user's, so it opens no production server in a turn below that.
   */
  private mayRead(sessionId: string, server: ManagedSshServer, tier: AccessTier): boolean {
    const confirmed = tier !== 'full' && server.tier === 'production'
    return this.leases.hasAccess(sessionId, [server.id], 'read', { confirmed })
  }

  /** The session's mode and agent; a Bot's session is named after its Bot in the audit log. */
  private sessionInfoOf(
    sessionId: string,
    bot: BotSshContext,
  ): ReturnType<SshToolsDeps['sessionMode']> {
    const info = this.deps.sessionMode(sessionId)
    return bot ? { ...info, agentName: `Bot ${bot.botName} (${info.agentName})` } : info
  }

  /** Called when a session is archived or deleted to revoke leases and close connections. */
  cleanupSession(sessionId: string): void {
    this.abortSession(sessionId)
    this.leases.revokeSession(sessionId)
    this.botAccess.forget(sessionId)
  }

  async call(name: string, rawArgs: unknown, caller: Caller): Promise<CallToolResult> {
    const vault = this.deps.vault()
    if (!vault.enabled) {
      return turnedOff()
    }
    const args =
      typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {}

    let snap: SessionVault = { ...vault, routes: vault.servers }
    const bot = this.deps.botGrants?.(caller.sessionId) ?? null
    if (bot) {
      // A Bot asks for a server it has no grant for; otherwise it sees only its granted servers,
      // at its grant's level, with no lease card. A jump host on the way to one stays a route.
      const { sessionId } = caller
      const turn = { sessionId, outside: this.deps.sessionMode(sessionId).outside === true }
      snap = { ...snap, turn }
      if (name === SSH_REQUEST_ACCESS) return this.handleBotRequestAccess(args, caller, snap, bot)
      const granted = new Set(bot.servers.map((g) => g.serverId))
      snap = { ...snap, servers: vault.servers.filter((s) => granted.has(s.id)) }
    }
    const ambiguous = ambiguousSshTargets(snap.servers, args)
    if (ambiguous) return failed(ambiguous, { status: 'ambiguous' })
    switch (name) {
      case SSH_LIST_SERVERS:
        return this.handleList(args, caller, snap, bot)
      case SSH_REQUEST_ACCESS:
        return this.handleRequestAccess(args, caller, snap)
      case SSH_READ_FILE:
        return this.handleReadFile(args, caller, snap, bot)
      case SSH_EXEC:
        return this.handleExec(args, caller, snap, bot)
      case SSH_LIST_PORTS:
        return this.handleListPorts(args, caller, snap, bot)
      case SSH_FORWARD_PORT:
        return this.handleForwardPort(args, caller, snap, bot)
      case SSH_STOP_FORWARD:
        return this.handleStopForward(args, caller, bot)
      default:
        return failed(`Unknown SSH tool: ${name}`)
    }
  }

  private async handleList(
    args: Record<string, unknown>,
    caller: Caller,
    snap: SessionVault,
    bot: BotSshContext,
  ): Promise<CallToolResult> {
    const groupFilter = typeof args.group === 'string' ? args.group.trim().toLowerCase() : ''
    const tierFilter = args.tier === 'standard' || args.tier === 'production' ? args.tier : null
    const query = typeof args.query === 'string' ? normalizeSshText(args.query).toLowerCase() : ''
    const filtered = snap.servers.filter((s) => {
      if (tierFilter && s.tier !== tierFilter) return false
      if (groupFilter && !s.groups.some((g) => g.toLowerCase() === groupFilter)) return false
      if (query) {
        const hay = normalizeSshText(`${s.name ?? ''} ${s.alias} ${s.groups.join(' ')} ${s.note}`)
        if (!hay.toLowerCase().includes(query)) return false
      }
      return true
    })
    const generation = this.disconnects
    const items = await Promise.all(
      filtered.map(async (s) => {
        const granted = bot?.servers.find((g) => g.serverId === s.id)
        const lease = granted
          ? { id: 'bot-grant', level: granted.level, expiresAt: null }
          : this.leases.leaseFor(caller.sessionId, s.id)
        return {
          alias: s.alias,
          name: sshServerDisplayName(s),
          groups: s.groups,
          tier: s.tier,
          note: s.note,
          username: s.username,
          port: s.port,
          fingerprintVerified: await this.pool.isServerHostTrusted(s),
          activeLease: lease
            ? { leaseId: lease.id, level: lease.level, expiresAt: lease.expiresAt }
            : null,
        }
      }),
    )
    if (generation !== this.disconnects) return turnedOff()
    const summary =
      items.length === 0
        ? 'No managed SSH servers matched.'
        : `Found ${items.length} managed SSH server${items.length === 1 ? '' : 's'}.`
    const contentText =
      items.length === 0 ? summary : `${summary}\n${items.map(formatListedServer).join('\n')}`
    return reply(contentText, { count: items.length, servers: items }, summary)
  }

  /**
   * A Bot's ask for one server it has no grant for, or to run commands where it may only read:
   * Deny, Just this once, or Add to grants.
   */
  private async handleBotRequestAccess(
    args: Record<string, unknown>,
    caller: Caller,
    snap: SessionVault,
    bot: BotSshGrants,
  ): Promise<CallToolResult> {
    const selectors = Array.isArray(args.servers)
      ? args.servers.filter((v): v is string => typeof v === 'string')
      : []
    const level: SshAccessLevel = args.level === 'exec' ? 'exec' : 'read'
    const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
    if (selectors.length === 0) return failed('Name the server alias to ask for.')
    if (!reason) return failed('A short reason is required when requesting SSH access.')

    const { matched, missing } = resolveSshTargets(snap.servers, selectors)
    if (missing.length > 0) {
      const ambiguous = ambiguousSshTargets(snap.servers, args)
      return failed(ambiguous ?? `Unknown managed SSH targets: ${missing.join(', ')}.`)
    }
    const server = matched[0]
    if (!server || matched.length > 1) {
      return failed('A Bot asks for one server at a time; name a single server alias.')
    }
    const generation = this.disconnects
    const trusted = await this.pool.isServerHostTrusted(server)
    if (generation !== this.disconnects) return turnedOff()
    if (!trusted) {
      this.deps.recordAlert(caller.sessionId, {
        alertKind: 'unverified_host',
        serverId: server.id,
        alias: server.alias,
        endpoint: formatEndpoint(server),
      })
      return failed(
        `Cannot access the unverified server ${server.alias}. Ask the user to test the connection ` +
          'and trust its host fingerprint in Settings › SSH Servers first.',
        { unverified: [server.alias] },
      )
    }
    if (level === 'exec' && !bot.canExec) {
      return failed(
        'This session runs below read-write + commands, so it cannot run commands on servers. ' +
          'Ask for "read" instead, or hand the work to a session that may run commands.',
      )
    }
    const current = bot.servers.find((g) => g.serverId === server.id)?.level ?? null
    if (current === 'exec' || current === level) {
      return reply(`${bot.botName} already has ${current} access to ${server.alias}.`, {
        status: 'granted',
        level: current,
        servers: [server.alias],
      })
    }
    const sessionInfo = this.sessionInfoOf(caller.sessionId, bot)
    // Kept from here on: the card may be answered in a later turn.
    const outside = sessionInfo.outside === true
    if (directAccess(sessionInfo.tier, [server]) && this.deps.grantBotAccess) {
      try {
        await this.deps.grantBotAccess(caller.sessionId, {
          serverId: server.id,
          level,
          name: server.alias,
          permanent: false,
          outside,
        })
      } catch (error) {
        return failed(`Could not grant access to ${server.alias}: ${(error as Error).message}`)
      }
      this.deps.audit({
        id: randomUUID(),
        timestamp: Date.now(),
        hostName: this.deps.hostName(),
        sessionId: caller.sessionId,
        agentName: sessionInfo.agentName,
        action: 'grant',
        servers: [server.alias],
        tier: server.tier,
        summary: `${level === 'read' ? 'Read-only' : 'Read & Execute'} · this session (${tierName(sessionInfo.tier)})`,
        approvedByDevice: directLabel(sessionInfo.tier),
        ok: true,
      })
      return reply(`Granted ${level} SSH access to ${server.alias} for this session.`, {
        status: 'granted',
        level,
        servers: [server.alias],
        permanent: false,
      })
    }
    const ask = this.deps.askBotAccess
    const grant = this.deps.grantBotAccess
    if (!ask || !grant) {
      return failed("Ask the user to add this server to the Bot's grants in its settings.")
    }
    return this.runSegmentedJob(
      {
        key: `bot-access:${caller.sessionId}:${level}:${server.id}${outside ? ':outside' : ''}`,
        sessionId: caller.sessionId,
        kindLabel: 'SSH authorization',
        summaryLabel: `Bot SSH access request for "${server.alias}"`,
      },
      async () => {
        const asked = ask(caller.sessionId, {
          serverId: server.id,
          alias: server.alias,
          ...(server.name ? { name: server.name } : {}),
          endpoint: formatEndpoint(server),
          production: server.tier === 'production',
          current: current ?? 'none',
          level,
          reason,
        })
        if (!asked) return failed('This session cannot display an SSH authorization card.')
        const answer = await this.answerOf(
          this.botAccess.waitFor(snap.turn, asked.entryId, [], asked.answer),
        )
        if (answer.decision === 'allow_once' || answer.decision === 'allow_permanent') {
          const permanent = answer.decision === 'allow_permanent'
          try {
            await grant(caller.sessionId, {
              serverId: server.id,
              level: answer.level,
              name: server.alias,
              permanent,
              outside,
            })
          } catch (error) {
            return failed(`Could not grant access to ${server.alias}: ${(error as Error).message}`)
          }
          this.deps.audit({
            id: randomUUID(),
            timestamp: Date.now(),
            hostName: this.deps.hostName(),
            sessionId: caller.sessionId,
            agentName: sessionInfo.agentName,
            action: 'grant',
            servers: [server.alias],
            tier: server.tier,
            summary: `${answer.level === 'read' ? 'Read-only' : 'Read & Execute'} · ${permanent ? "added to the Bot's grants" : 'this session'}`,
            approvedByDevice: deviceLabel(answer.device, this.deps.hostName()),
            ok: true,
          })
          return reply(
            `Granted ${answer.level} SSH access to ${server.alias}${permanent ? '' : ' for this session'}.`,
            { status: 'granted', level: answer.level, servers: [server.alias], permanent },
          )
        }
        const status = answer.decision === 'decline' ? 'denied' : answer.decision
        return failed(
          status === 'expired'
            ? 'SSH access request timed out without a response.'
            : status === 'ended'
              ? 'SSH access request ended before approval.'
              : 'User denied the SSH access request.',
          { status },
        )
      },
    )
  }

  private async handleRequestAccess(
    args: Record<string, unknown>,
    caller: Caller,
    snap: SessionVault,
  ): Promise<CallToolResult> {
    const selectors = Array.isArray(args.servers)
      ? args.servers.filter((v): v is string => typeof v === 'string')
      : []
    const requestedLevel: SshAccessLevel = args.level === 'exec' ? 'exec' : 'read'
    const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
    const rawDuration = args.durationMinutes
    const defaultDurationMinutes: SshLeaseDurationMinutes =
      rawDuration === 15 || rawDuration === 30 || rawDuration === 0
        ? rawDuration
        : DEFAULT_SSH_LEASE_MINUTES

    if (selectors.length === 0) return failed('At least one server alias or group is required.')
    if (!reason) return failed('A short reason is required when requesting SSH access.')

    const sessionInfo = this.deps.sessionMode(caller.sessionId)
    if (sessionInfo.unattended && sessionInfo.mode !== 'full_access') {
      return failed(
        'Unattended sessions (Routines and external Bots) cannot request SSH leases in MVP.',
      )
    }
    if (sessionInfo.mode === 'plan' && requestedLevel === 'exec') {
      return failed(
        'Cannot request "exec" SSH access in Plan or Read-only mode. Request "read" instead.',
      )
    }

    const { matched, missing, groupLabels } = resolveSshTargets(snap.servers, selectors)
    if (missing.length > 0) {
      return failed(
        `Unknown managed SSH targets: ${missing.join(', ')}. Call ssh_list_servers first.`,
      )
    }
    if (matched.length === 0) return failed('No matching servers found.')

    // Pre-trust policy: refuse servers without a verified host key.
    const generation = this.disconnects
    const trustChecks = await Promise.all(
      matched.map(async (s) => ({ server: s, trusted: await this.pool.isServerHostTrusted(s) })),
    )
    if (generation !== this.disconnects) return turnedOff()
    const unverified = trustChecks.filter((c) => !c.trusted).map((c) => c.server)
    if (unverified.length > 0) {
      for (const server of unverified.slice(0, 3)) {
        this.deps.recordAlert(caller.sessionId, {
          alertKind: 'unverified_host',
          serverId: server.id,
          alias: server.alias,
          endpoint: formatEndpoint(server),
        })
      }
      return failed(
        `Cannot access unverified server(s): ${unverified.map((s) => s.alias).join(', ')}. ` +
          'Ask the user to test connections and trust their host fingerprints in Settings › SSH Servers first.',
        { unverified: unverified.map((s) => s.alias) },
      )
    }

    if (directAccess(sessionInfo.tier, matched)) {
      const lease = this.grantFullAccessLease({
        sessionId: caller.sessionId,
        agentName: sessionInfo.agentName,
        tier: sessionInfo.tier,
        servers: matched,
        ...(groupLabels.length === 1 ? { groupLabel: groupLabels[0] } : {}),
        level: requestedLevel,
        durationMinutes: defaultDurationMinutes,
      })
      return reply(
        `Granted ${requestedLevel} SSH access to ${matched.length} server(s) (${lease.serverAliases.join(', ')}).`,
        {
          status: 'granted',
          leaseId: lease.id,
          level: requestedLevel,
          servers: lease.serverAliases,
          expiresAt: lease.expiresAt,
        },
      )
    }

    const jobKey = `access:${caller.sessionId}:${requestedLevel}:${matched
      .map((s) => s.id)
      .sort()
      .join(',')}:${reason}`
    return this.runSegmentedJob(
      {
        key: jobKey,
        sessionId: caller.sessionId,
        kindLabel: 'SSH access approval',
        summaryLabel: `SSH access request for ${matched.map((s) => s.alias).join(', ')}`,
      },
      async () => {
        const asked = this.deps.askAccess(caller.sessionId, {
          targets: toEntryTargets(matched, snap.routes),
          ...(groupLabels.length === 1 ? { groupLabel: groupLabels[0] } : {}),
          requestedLevel,
          reason,
          defaultDurationMinutes,
        })
        if (!asked) return failed('This session cannot display an SSH authorization card.')

        const answer = await this.answerOf(asked.answer)
        if (answer.decision === 'allow' || answer.decision === 'allow_readonly') {
          const grantedLevel: SshAccessLevel =
            answer.decision === 'allow_readonly' ? 'read' : requestedLevel
          const lease = this.leases.grant({
            sessionId: caller.sessionId,
            agentName: sessionInfo.agentName,
            servers: matched,
            ...(groupLabels.length === 1 ? { groupLabel: groupLabels[0] } : {}),
            level: grantedLevel,
            durationMinutes: answer.durationMinutes,
            approvedByDevice: deviceLabel(answer.device, this.deps.hostName()),
          })
          this.deps.settleAccess(
            caller.sessionId,
            asked.entryId,
            {
              kind: 'granted',
              leaseId: lease.id,
              level: grantedLevel,
              durationMinutes: answer.durationMinutes,
            },
            answer.device,
          )
          this.deps.audit({
            id: randomUUID(),
            timestamp: Date.now(),
            hostName: this.deps.hostName(),
            sessionId: caller.sessionId,
            agentName: sessionInfo.agentName,
            action: 'grant',
            servers: lease.serverAliases,
            tier: lease.tier,
            summary: `${grantedLevel === 'read' ? 'Read-only' : 'Read & Execute'} lease · ${answer.durationMinutes === 0 ? 'this session' : `${answer.durationMinutes} min`}`,
            approvedByDevice: lease.approvedByDevice,
            ok: true,
          })
          return reply(
            `Granted ${grantedLevel} SSH access to ${matched.length} server(s) (${lease.serverAliases.join(', ')}).`,
            {
              status: 'granted',
              leaseId: lease.id,
              level: grantedLevel,
              servers: lease.serverAliases,
              expiresAt: lease.expiresAt,
            },
          )
        }

        const kind =
          answer.decision === 'expired'
            ? 'expired'
            : answer.decision === 'ended'
              ? 'ended'
              : 'denied'
        this.deps.settleAccess(caller.sessionId, asked.entryId, { kind }, answer.device)
        return failed(
          kind === 'expired'
            ? 'SSH access request timed out without a response.'
            : kind === 'ended'
              ? 'SSH access request ended before approval.'
              : 'User denied the SSH access request.',
          { status: kind },
        )
      },
    )
  }

  private async handleReadFile(
    args: Record<string, unknown>,
    caller: Caller,
    snap: SessionVault,
    bot: BotSshContext,
  ): Promise<CallToolResult> {
    const alias = typeof args.server === 'string' ? args.server.trim() : ''
    const remotePath = typeof args.path === 'string' ? args.path.trim() : ''
    if (!alias || !remotePath) return failed('Both "server" and "path" are required.')

    const server = findSshServerBySelector(snap.servers, alias)
    if (!server) return failed(`Unknown managed SSH server "${alias}".${bot ? BOT_ASK_HINT : ''}`)

    const sessionInfo = this.sessionInfoOf(caller.sessionId, bot)
    if (sessionInfo.unattended && sessionInfo.mode !== 'full_access') {
      return failed('Unattended sessions cannot read files over managed SSH in MVP.')
    }
    if (!bot && !this.mayRead(caller.sessionId, server, sessionInfo.tier)) {
      if (directAccess(sessionInfo.tier, [server])) {
        const generation = this.disconnects
        const trusted = await this.pool.isServerHostTrusted(server)
        if (generation !== this.disconnects) return turnedOff()
        if (!trusted) {
          this.deps.recordAlert(caller.sessionId, {
            alertKind: 'unverified_host',
            serverId: server.id,
            alias: server.alias,
            endpoint: formatEndpoint(server),
          })
          return failed(
            `Cannot access unverified server(s): ${server.alias}. Verify fingerprints in Settings first.`,
            { status: 'unverified_host', server: server.alias },
          )
        }
        this.grantFullAccessLease({
          sessionId: caller.sessionId,
          agentName: sessionInfo.agentName,
          tier: sessionInfo.tier,
          servers: [server],
          level: 'read',
          durationMinutes: 0,
        })
      } else {
        return failed(
          `No active SSH access lease for "${server.alias}". Call ssh_request_access first.`,
        )
      }
    }

    const tailLines =
      typeof args.tailLines === 'number' && Number.isFinite(args.tailLines)
        ? Math.floor(args.tailLines)
        : undefined
    const maxBytes =
      typeof args.maxBytes === 'number' && Number.isFinite(args.maxBytes)
        ? Math.floor(args.maxBytes)
        : undefined

    try {
      const result = await this.botAccess.run(snap.turn, server, snap.routes, 'read', () =>
        this.pool.readFile({
          sessionId: caller.sessionId,
          server,
          allServers: snap.routes,
          credentials: snap.credentials,
          secrets: this.deps.secrets(),
          remotePath,
          tailLines,
          maxBytes,
          signIn: this.deps.signIn?.(caller.sessionId),
        }),
      )

      this.deps.audit({
        id: randomUUID(),
        timestamp: Date.now(),
        hostName: this.deps.hostName(),
        sessionId: caller.sessionId,
        agentName: sessionInfo.agentName,
        action: 'read_file',
        servers: [server.alias],
        tier: server.tier,
        path: remotePath,
        summary: `${result.linesReturned} lines (${result.totalBytes} bytes${result.truncated ? ', truncated' : ''})`,
        ok: true,
      })

      const secretNotice = isLikelySecretFile(remotePath)
        ? '\n[Warning: this path looks like a credential or secret file. Do not repeat secrets in logs or summaries.]'
        : ''
      return reply(
        `Read ${result.linesReturned} lines from ${server.alias}:${remotePath}${result.truncated ? ' (truncated)' : ''}.${secretNotice}\n\n${result.content}`,
        {
          server: server.alias,
          path: remotePath,
          linesReturned: result.linesReturned,
          totalBytes: result.totalBytes,
          truncated: result.truncated,
          likelySecret: isLikelySecretFile(remotePath),
          content: result.content,
        },
      )
    } catch (error) {
      return this.handleConnectionError(error, caller.sessionId, sessionInfo.agentName)
    }
  }

  private async handleExec(
    args: Record<string, unknown>,
    caller: Caller,
    snap: SessionVault,
    bot: BotSshContext,
  ): Promise<CallToolResult> {
    const selectors = Array.isArray(args.servers)
      ? args.servers.filter((v): v is string => typeof v === 'string')
      : []
    const command = typeof args.command === 'string' ? args.command : ''
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined
    const timeoutSec =
      typeof args.timeoutSec === 'number' && Number.isFinite(args.timeoutSec)
        ? Math.min(Math.max(Math.floor(args.timeoutSec), 5), MAX_SSH_EXEC_TIMEOUT_SEC)
        : DEFAULT_SSH_EXEC_TIMEOUT_SEC

    if (selectors.length === 0) return failed('At least one target server or group is required.')
    const cmdError = validateSshCommand(command)
    if (cmdError) return failed(cmdError)

    const { matched, missing } = resolveSshTargets(snap.servers, selectors)
    if (missing.length > 0) {
      return failed(`Unknown managed SSH targets: ${missing.join(', ')}.${bot ? BOT_ASK_HINT : ''}`)
    }
    if (matched.length === 0) return failed('No matching servers found.')

    const sessionInfo = this.sessionInfoOf(caller.sessionId, bot)
    if (bot) {
      const readOnly = matched.filter(
        (s) => bot.servers.find((g) => g.serverId === s.id)?.level !== 'exec',
      )
      if (readOnly.length > 0) {
        return failed(
          `This Bot may only read on ${readOnly.map((s) => s.alias).join(', ')}; running commands there needs an exec grant.` +
            (bot.canExec
              ? ' Call ssh_request_access with level "exec" to ask the user.'
              : ' This session runs below read-write + commands, so it cannot run commands.'),
        )
      }
    }
    const policy = evaluateSshExecPolicy({
      // A server granted to a Bot is full access: no second confirmation for production servers,
      // risky commands or batches, attended or not, except in a turn someone else's text set off,
      // which gets no more than Auto. The caller's level still decides whether it may run commands
      // at all (checked above), and every command stays in the audit log.
      mode: bot ? 'full_access' : sessionInfo.mode,
      tier: bot ? (sessionInfo.outside ? 'auto' : 'full') : sessionInfo.tier,
      unattended: sessionInfo.unattended,
      servers: matched,
      command,
      cwd,
    })
    if (policy.decision === 'deny') {
      return failed(policy.reason ?? 'SSH execution is not allowed in this session mode.')
    }

    const needsExecLease =
      !bot &&
      !this.leases.hasAccess(
        caller.sessionId,
        matched.map((s) => s.id),
        'exec',
      )
    // Production servers and risky commands get their own card below, so they need no lease first.
    const direct = gateFor(sessionInfo.tier, 'ssh.access') === 'allow'
    if (needsExecLease && !direct) {
      return failed(
        `No active "exec" SSH lease covering ${matched.map((s) => s.alias).join(', ')}. ` +
          'Call ssh_request_access with level "exec" first.',
      )
    }

    const generation = this.disconnects
    const execTrustChecks = await Promise.all(
      matched.map(async (s) => ({ server: s, trusted: await this.pool.isServerHostTrusted(s) })),
    )
    if (generation !== this.disconnects) return turnedOff()
    const unverified = execTrustChecks.filter((c) => !c.trusted).map((c) => c.server)
    if (unverified.length > 0) {
      for (const s of unverified.slice(0, 3)) {
        this.deps.recordAlert(caller.sessionId, {
          alertKind: 'unverified_host',
          serverId: s.id,
          alias: s.alias,
          endpoint: formatEndpoint(s),
        })
      }
      return failed(
        `Cannot execute on unverified server(s): ${unverified.map((s) => s.alias).join(', ')}. Verify fingerprints in Settings first.`,
      )
    }

    const draft: SshExecAskDraft = {
      targets: toEntryTargets(matched, snap.routes),
      command,
      ...(cwd ? { cwd } : {}),
      hasProduction: policy.hasProduction,
      highRiskMatches: policy.highRiskMatches,
      defaultCanary:
        typeof args.canary === 'boolean' && matched.length > 1
          ? args.canary || policy.defaultCanary
          : policy.defaultCanary,
      canaryTargetAlias: matched[0]!.alias,
      fullAccessOverride: false,
    }

    if (policy.decision === 'allow') {
      // A card approves one command, so only a run without a card takes a session lease.
      if (needsExecLease && direct) {
        this.grantFullAccessLease({
          sessionId: caller.sessionId,
          agentName: sessionInfo.agentName,
          tier: sessionInfo.tier,
          servers: matched,
          level: 'exec',
          durationMinutes: 0,
        })
      }
      const entryId = this.deps.recordExecDirect(caller.sessionId, draft)
      return this.executeTargets({
        sessionId: caller.sessionId,
        agentName: sessionInfo.agentName,
        entryId,
        servers: matched,
        snap,
        command,
        cwd,
        timeoutSec,
        approvedByDevice:
          sessionInfo.tier === 'ask' ? 'Auto (lease)' : directLabel(sessionInfo.tier),
      })
    }

    const jobKey = `exec:${caller.sessionId}:${matched
      .map((s) => s.id)
      .sort()
      .join(',')}:${cwd ?? ''}:${command}`
    return this.runSegmentedJob(
      {
        key: jobKey,
        sessionId: caller.sessionId,
        kindLabel: 'SSH execution approval',
        summaryLabel: `SSH command on ${matched.map((s) => s.alias).join(', ')}`,
        servers: matched.map((s) => s.alias),
        timeoutSec,
      },
      async (setStage) => {
        const asked = this.deps.askExec(caller.sessionId, draft)
        if (!asked) return failed('This session cannot display an SSH execution approval card.')

        const answer = await this.answerOf(
          this.botAccess.waitFor(snap.turn, asked.entryId, matched, asked.answer),
        )
        if (answer.decision !== 'run') {
          const kind =
            answer.decision === 'expired'
              ? 'expired'
              : answer.decision === 'ended'
                ? 'ended'
                : 'denied'
          this.deps.updateExec(caller.sessionId, asked.entryId, {
            phase: 'settled',
            outcome: { kind },
            device: answer.device,
          })
          return failed(
            kind === 'expired'
              ? 'SSH execution approval timed out.'
              : kind === 'ended'
                ? 'SSH execution approval ended before confirmation.'
                : 'User denied the SSH command.',
            {
              status: kind,
              executed: false,
              remoteStarted: false,
              maybeStillRunning: false,
            },
          )
        }

        const approver = deviceLabel(answer.device, this.deps.hostName())
        const useCanary = answer.canary && matched.length > 1
        if (!useCanary) {
          setStage('running', { startedRunningAt: Date.now() })
          return this.executeTargets({
            sessionId: caller.sessionId,
            agentName: sessionInfo.agentName,
            entryId: asked.entryId,
            servers: matched,
            snap,
            command,
            cwd,
            timeoutSec,
            approvedByDevice: approver,
            device: answer.device,
            surviveTurnEnd: true,
          })
        }

        // Stage 1: run canary on one chosen node.
        const canaryServer = matched.find((s) => s.alias === answer.canaryAlias) ?? matched[0]!
        const remaining = matched.filter((s) => s.id !== canaryServer.id)
        const startedAt = Date.now()
        setStage('running', { startedRunningAt: startedAt, canaryAlias: canaryServer.alias })
        this.deps.updateExec(caller.sessionId, asked.entryId, {
          phase: 'canary_running',
          progress: { completed: 0, total: matched.length, currentAlias: canaryServer.alias },
          device: answer.device,
        })

        const canaryAc = new AbortController()
        this.trackAbort(caller.sessionId, canaryAc, 'approved')
        let canaryResult: NodeExecResult
        try {
          canaryResult = await this.execSingleNode({
            sessionId: caller.sessionId,
            agentName: sessionInfo.agentName,
            server: canaryServer,
            snap,
            command,
            cwd,
            timeoutSec,
            signal: canaryAc.signal,
            surviveTurnEnd: true,
          })
        } finally {
          this.untrackAbort(caller.sessionId, canaryAc, 'approved')
        }
        const canaryNode = canaryResult.node

        if (canaryAc.signal.aborted) {
          const cancelledRemaining: NodeExecResult[] = remaining.map((s) => ({
            node: {
              serverId: s.id,
              alias: s.alias,
              status: 'cancelled',
              exitCode: null,
              durationMs: 0,
              error: 'SSH execution was cancelled before starting on the remote host.',
            },
            remoteStarted: false,
            maybeStillRunning: false,
            termination: 'cancelled',
          }))
          return this.finalizeTargetResults({
            sessionId: caller.sessionId,
            agentName: sessionInfo.agentName,
            entryId: asked.entryId,
            servers: matched,
            allResults: [canaryResult, ...cancelledRemaining],
            startedAt,
            command,
            timeoutSec,
            approvedByDevice: approver,
            device: answer.device,
            aborted: true,
            trippedAt: canaryNode.status === 'ok' ? undefined : canaryServer.alias,
          })
        }

        // Stage 2: present Card 3 with actual canary output and wait for Continue / Stop.
        setStage('awaiting_rollout', { canaryAlias: canaryServer.alias })
        this.deps.updateExec(caller.sessionId, asked.entryId, {
          phase: 'pending_rollout',
          canaryResult: canaryNode,
          progress: { completed: 1, total: matched.length },
        })

        const continued = this.deps.askRollout(caller.sessionId, asked.entryId)
        const rollout = await this.answerOf(
          this.botAccess.waitFor(snap.turn, asked.entryId, remaining, continued),
        )
        if (rollout.decision !== 'continue') {
          const skippedNodes: SshExecNodeOutcome[] = remaining.map((s) => ({
            serverId: s.id,
            alias: s.alias,
            status: 'skipped',
            exitCode: null,
            durationMs: 0,
          }))
          const allNodes = [canaryNode, ...skippedNodes]
          const outcome: SshExecOutcome = {
            kind: 'canary_stopped',
            nodes: allNodes,
            stoppedAtAlias: canaryNode.alias,
            durationMs: Date.now() - startedAt,
          }
          this.deps.updateExec(caller.sessionId, asked.entryId, {
            phase: 'settled',
            outcome,
            device: rollout.device ?? answer.device,
          })
          this.recordExecAudit(
            caller.sessionId,
            sessionInfo.agentName,
            matched,
            command,
            allNodes,
            `Canary stopped after ${canaryNode.alias} (exit ${canaryNode.exitCode ?? 'err'})`,
            deviceLabel(rollout.device ?? answer.device, this.deps.hostName()),
            canaryNode.status === 'ok',
          )
          const summary =
            `Canary finished on ${canaryNode.alias} (status: ${canaryNode.status}, exit ${canaryNode.exitCode ?? 'null'}). ` +
            `Rollout stopped before remaining ${remaining.length} server(s).`
          const details = formatNodeOutcomes(allNodes, {
            totalBudget: SSH_EXEC_CONTENT_MAX_CHARS,
            perNodeBudget: SSH_EXEC_NODE_MAX_CHARS,
          })
          return reply(
            details ? `${summary}\n${details}` : summary,
            {
              status: 'canary_stopped',
              remoteStarted: canaryResult.remoteStarted,
              maybeStillRunning: canaryResult.maybeStillRunning,
              canary: canaryNode,
              results: allNodes,
            },
            summary,
          )
        }

        // Stage 3: roll out to remaining servers with bounded concurrency and circuit breaker.
        setStage('running', { startedRunningAt: Date.now() })
        return this.executeTargets({
          sessionId: caller.sessionId,
          agentName: sessionInfo.agentName,
          entryId: asked.entryId,
          servers: remaining,
          priorResults: [canaryResult],
          startedAt,
          snap,
          command,
          cwd,
          timeoutSec,
          approvedByDevice: deviceLabel(rollout.device ?? answer.device, this.deps.hostName()),
          device: rollout.device ?? answer.device,
          surviveTurnEnd: true,
        })
      },
    )
  }

  private async executeTargets(options: {
    sessionId: string
    agentName: string
    entryId: string | null
    servers: readonly ManagedSshServer[]
    priorResults?: readonly NodeExecResult[]
    startedAt?: number
    snap: SessionVault
    command: string
    cwd?: string
    timeoutSec: number
    approvedByDevice: string
    device?: FromDevice
    surviveTurnEnd?: boolean
  }): Promise<CallToolResult> {
    const startedAt = options.startedAt ?? Date.now()
    const prior = [...(options.priorResults ?? [])]
    const total = prior.length + options.servers.length
    const results: (NodeExecResult | undefined)[] = new Array(options.servers.length)
    let nextIndex = 0
    let completed = prior.length
    let trippedAt: string | undefined
    const ac = new AbortController()
    const abortScope = options.surviveTurnEnd ? 'approved' : 'turn'
    this.trackAbort(options.sessionId, ac, abortScope)

    if (options.entryId) {
      this.deps.updateExec(options.sessionId, options.entryId, {
        phase: 'rolling',
        progress: { completed, total },
        ...(options.device ? { device: options.device } : {}),
      })
    }

    const worker = async (): Promise<void> => {
      while (nextIndex < options.servers.length) {
        if (trippedAt || ac.signal.aborted) break
        const idx = nextIndex++
        const server = options.servers[idx]!
        const res = await this.execSingleNode({
          sessionId: options.sessionId,
          agentName: options.agentName,
          server,
          snap: options.snap,
          command: options.command,
          cwd: options.cwd,
          timeoutSec: options.timeoutSec,
          signal: ac.signal,
          surviveTurnEnd: options.surviveTurnEnd,
        })
        results[idx] = res
        completed++
        if (res.node.status !== 'ok' && !trippedAt) {
          trippedAt = server.alias
        }
        if (options.entryId) {
          this.deps.updateExec(options.sessionId, options.entryId, {
            phase: 'rolling',
            progress: { completed, total, currentAlias: server.alias },
          })
        }
      }
    }

    try {
      const concurrency = Math.min(MAX_SSH_BATCH_CONCURRENCY, Math.max(1, options.servers.length))
      await Promise.all(Array.from({ length: concurrency }, worker))
    } finally {
      this.untrackAbort(options.sessionId, ac, abortScope)
    }

    const finalBatch: NodeExecResult[] = options.servers.map(
      (server, idx) =>
        results[idx] ?? {
          node: {
            serverId: server.id,
            alias: server.alias,
            status: ac.signal.aborted ? 'cancelled' : 'skipped',
            exitCode: null,
            durationMs: 0,
            ...(ac.signal.aborted
              ? { error: 'SSH execution was cancelled before starting on the remote host.' }
              : {}),
          },
          remoteStarted: false,
          maybeStillRunning: false,
          termination: ac.signal.aborted ? 'cancelled' : 'skipped',
        },
    )
    return this.finalizeTargetResults({
      sessionId: options.sessionId,
      agentName: options.agentName,
      entryId: options.entryId,
      servers: options.servers,
      allResults: [...prior, ...finalBatch],
      startedAt,
      command: options.command,
      timeoutSec: options.timeoutSec,
      approvedByDevice: options.approvedByDevice,
      device: options.device,
      aborted: ac.signal.aborted,
      trippedAt,
    })
  }

  private finalizeTargetResults(options: {
    sessionId: string
    agentName: string
    entryId: string | null
    servers: readonly ManagedSshServer[]
    allResults: readonly NodeExecResult[]
    startedAt: number
    command: string
    timeoutSec: number
    approvedByDevice: string
    device?: FromDevice
    aborted: boolean
    trippedAt?: string
  }): CallToolResult {
    const allNodes = options.allResults.map((r) => r.node)
    const total = allNodes.length
    const succeeded = allNodes.filter((n) => n.status === 'ok').length
    const failedCount = allNodes.filter(
      (n) => n.status === 'failed' || n.status === 'timeout',
    ).length
    const skippedCount = allNodes.filter((n) => n.status === 'skipped').length
    const timedOutNodes = options.allResults.filter((r) => r.termination === 'timed_out')
    const abortedAfterLaunchNodes = options.allResults.filter(
      (r) => r.termination === 'aborted_after_launch',
    )
    const disconnectedNodes = options.allResults.filter(
      (r) => r.termination === 'disconnected_after_launch',
    )
    const revokedNodes = options.allResults.filter((r) => r.termination === 'access_revoked')
    const anyRemoteStarted = options.allResults.some((r) => r.remoteStarted)
    const anyMaybeStillRunning = options.allResults.some((r) => r.maybeStillRunning)
    const durationMs = Date.now() - options.startedAt

    // Keep persisted SshExecOutcome compatible with existing thread renderers: only use
    // 'cancelled' when execution was aborted before any remote command was left running.
    const threadKind: Extract<SshExecOutcome, { nodes: SshExecNodeOutcome[] }>['kind'] =
      (options.aborted || revokedNodes.length > 0) &&
      !revokedNodes.some((r) => r.remoteStarted) &&
      abortedAfterLaunchNodes.length === 0 &&
      disconnectedNodes.length === 0 &&
      timedOutNodes.length === 0
        ? 'cancelled'
        : options.trippedAt && skippedCount > 0
          ? 'stopped_on_error'
          : 'done'

    const outcome: SshExecOutcome = {
      kind: threadKind,
      nodes: allNodes,
      ...(options.trippedAt ? { stoppedAtAlias: options.trippedAt } : {}),
      durationMs,
    }

    if (options.entryId) {
      this.deps.updateExec(options.sessionId, options.entryId, {
        phase: 'settled',
        outcome,
        ...(options.device ? { device: options.device } : {}),
      })
    }

    const toolStatus =
      revokedNodes.length > 0
        ? 'access_revoked'
        : abortedAfterLaunchNodes.length > 0
          ? 'aborted_after_launch'
          : disconnectedNodes.length > 0
            ? 'disconnected_after_launch'
            : timedOutNodes.length > 0
              ? 'timed_out'
              : options.aborted
                ? 'cancelled'
                : options.trippedAt && skippedCount > 0
                  ? 'stopped_on_error'
                  : 'done'

    const hostList = (items: readonly NodeExecResult[]): string =>
      items.map((item) => item.node.alias).join(', ')

    const summary =
      toolStatus === 'access_revoked'
        ? `${succeeded}/${total} completed. ${revokedNodes.map((r) => r.node.error).join(' ')}`
        : toolStatus === 'aborted_after_launch'
          ? `SSH wait aborted after remote command started on ${hostList(abortedAfterLaunchNodes)}: ${succeeded}/${total} completed. ` +
            'The remote command may still be running — verify remote process and lock state before retrying.'
          : toolStatus === 'disconnected_after_launch'
            ? `SSH channel closed while remote command was running on ${hostList(disconnectedNodes)}: ${succeeded}/${total} completed. ` +
              'The remote command was already started and may still be running — verify remote process and lock state before retrying.'
            : toolStatus === 'timed_out'
              ? `Timed out after ${options.timeoutSec}s on ${hostList(timedOutNodes)}: ${succeeded}/${total} completed. ` +
                'The remote command was already started and may still be running — verify remote process and lock state before retrying.'
              : toolStatus === 'stopped_on_error'
                ? `Stopped at ${options.trippedAt}: ${succeeded} ok, ${failedCount} failed, ${skippedCount} skipped`
                : toolStatus === 'cancelled'
                  ? `Cancelled before remote execution: ${succeeded}/${total} completed`
                  : `${succeeded}/${total} succeeded (${(durationMs / 1000).toFixed(1)}s)`

    this.recordExecAudit(
      options.sessionId,
      options.agentName,
      [...options.servers],
      options.command,
      allNodes,
      summary,
      options.approvedByDevice,
      failedCount === 0 && !options.aborted && !anyMaybeStillRunning && revokedNodes.length === 0,
    )

    const enrichedResults = options.allResults.map((r) => ({
      ...r.node,
      remoteStarted: r.remoteStarted,
      maybeStillRunning: r.maybeStillRunning,
      termination: r.termination,
    }))

    const details = formatNodeOutcomes(allNodes, {
      totalBudget: SSH_EXEC_CONTENT_MAX_CHARS,
      perNodeBudget: SSH_EXEC_NODE_MAX_CHARS,
    })

    return reply(
      details ? `${summary}\n${details}` : summary,
      {
        status: toolStatus,
        remoteStarted: anyRemoteStarted,
        maybeStillRunning: anyMaybeStillRunning,
        timedOut: timedOutNodes.length,
        abortedAfterLaunch: abortedAfterLaunchNodes.length,
        disconnectedAfterLaunch: disconnectedNodes.length,
        succeeded,
        failed: failedCount,
        skipped: skippedCount,
        stoppedAtAlias: options.trippedAt ?? null,
        durationMs,
        results: enrichedResults,
      },
      summary,
    )
  }

  private async execSingleNode(options: {
    sessionId: string
    agentName: string
    server: ManagedSshServer
    snap: SessionVault
    command: string
    cwd?: string
    timeoutSec: number
    signal?: AbortSignal
    surviveTurnEnd?: boolean
  }): Promise<NodeExecResult> {
    const startedAt = Date.now()
    try {
      const { server, snap } = options
      const out = await this.botAccess.run(snap.turn, server, snap.routes, 'exec', () =>
        this.pool.exec({
          sessionId: options.sessionId,
          server,
          allServers: snap.routes,
          credentials: snap.credentials,
          secrets: this.deps.secrets(),
          command: options.command,
          cwd: options.cwd,
          timeoutSec: options.timeoutSec,
          signal: options.signal,
          surviveTurnEnd: options.surviveTurnEnd,
          signIn: this.deps.signIn?.(options.sessionId),
        }),
      )
      if (out.timedOut) {
        return {
          node: {
            serverId: options.server.id,
            alias: options.server.alias,
            status: 'timeout',
            exitCode: null,
            durationMs: out.durationMs,
            stdout: out.stdout,
            stderr: out.stderr,
            truncated: out.truncated,
            error:
              `Timed out after ${options.timeoutSec}s. The command was already started on ${options.server.alias} ` +
              'and may still be running on the remote host; check remote process and lock state before retrying.',
          },
          remoteStarted: true,
          maybeStillRunning: true,
          termination: 'timed_out',
        }
      }
      if (out.disconnectedAfterLaunch) {
        const detail = out.transportError ? ` (${out.transportError})` : ''
        return {
          node: {
            serverId: options.server.id,
            alias: options.server.alias,
            status: 'failed',
            exitCode: null,
            durationMs: out.durationMs,
            stdout: out.stdout,
            stderr: out.stderr,
            truncated: out.truncated,
            error:
              `SSH channel closed before remote exit status was confirmed${detail}. ` +
              `The command was already started on ${options.server.alias} and may still be running; ` +
              'check remote process and lock state before retrying.',
          },
          remoteStarted: true,
          maybeStillRunning: true,
          termination: 'disconnected_after_launch',
        }
      }
      const ok = out.exitCode === 0
      return {
        node: {
          serverId: options.server.id,
          alias: options.server.alias,
          status: ok ? 'ok' : 'failed',
          exitCode: out.exitCode,
          durationMs: out.durationMs,
          stdout: out.stdout,
          stderr: out.stderr,
          truncated: out.truncated,
        },
        remoteStarted: out.remoteStarted ?? true,
        maybeStillRunning: false,
        termination: ok ? 'ok' : 'failed',
      }
    } catch (error) {
      if (error instanceof SshExecAbortedError) {
        const revoked = error instanceof SshAccessRevokedError ? 'access_revoked' : null
        if (error.remoteStarted) {
          return {
            node: {
              serverId: options.server.id,
              alias: options.server.alias,
              status: 'failed',
              exitCode: null,
              durationMs: error.durationMs || Date.now() - startedAt,
              stdout: error.stdout,
              stderr: error.stderr,
              truncated: error.truncated,
              error: error.message,
            },
            remoteStarted: true,
            maybeStillRunning: true,
            termination: revoked ?? 'aborted_after_launch',
          }
        }
        return {
          node: {
            serverId: options.server.id,
            alias: options.server.alias,
            status: 'cancelled',
            exitCode: null,
            durationMs: error.durationMs || Date.now() - startedAt,
            error: error.message,
          },
          remoteStarted: false,
          maybeStillRunning: false,
          termination: revoked ?? 'cancelled',
        }
      }
      this.handleConnectionError(error, options.sessionId, options.agentName)
      const aborted = Boolean(options.signal?.aborted)
      return {
        node: {
          serverId: options.server.id,
          alias: options.server.alias,
          status: aborted ? 'cancelled' : 'failed',
          exitCode: null,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        },
        remoteStarted: false,
        maybeStillRunning: false,
        termination: aborted ? 'cancelled' : 'failed',
      }
    }
  }

  private handleConnectionError(
    error: unknown,
    sessionId: string,
    agentName: string,
  ): CallToolResult {
    if (error instanceof SshHostKeyMismatchError) {
      this.deps.recordAlert(sessionId, {
        alertKind: 'host_key_mismatch',
        serverId: error.server.id,
        alias: error.server.alias,
        endpoint: formatEndpoint(error.server),
        expectedAlgorithm: error.expectedAlgorithm,
        expectedFingerprint: error.expectedFingerprint,
        receivedAlgorithm: error.receivedAlgorithm,
        receivedFingerprint: error.receivedFingerprint,
      })
      this.deps.audit({
        id: randomUUID(),
        timestamp: Date.now(),
        hostName: this.deps.hostName(),
        sessionId,
        agentName,
        action: 'blocked',
        servers: [error.server.alias],
        tier: error.server.tier,
        summary: `Host key mismatch (${error.receivedFingerprint})`,
        approvedByDevice: 'Policy gate',
        ok: false,
      })
      return failed(
        `Connection aborted for "${error.server.alias}": host key fingerprint changed. ` +
          'The user must inspect and manually replace the trusted fingerprint in Settings › SSH Servers.',
        { status: 'host_key_mismatch', server: error.server.alias },
      )
    }
    if (error instanceof SshUnverifiedHostError) {
      this.deps.recordAlert(sessionId, {
        alertKind: 'unverified_host',
        serverId: error.server.id,
        alias: error.server.alias,
        endpoint: formatEndpoint(error.server),
      })
      return failed(error.message, { status: 'unverified_host', server: error.server.alias })
    }
    if (error instanceof SshAccessRevokedError) {
      return failed(error.message, { status: 'access_revoked', server: error.alias })
    }
    if (error instanceof SshSignInError) {
      return failed(error.message, { status: 'user_sign_in_needed', server: error.alias })
    }
    return failed(error instanceof Error ? error.message : String(error))
  }

  private recordExecAudit(
    sessionId: string,
    agentName: string,
    servers: readonly ManagedSshServer[],
    command: string,
    nodes: readonly SshExecNodeOutcome[],
    summary: string,
    approvedByDevice: string,
    ok: boolean,
  ): void {
    const exitCodes: Record<string, number | null> = {}
    for (const node of nodes) exitCodes[node.alias] = node.exitCode
    this.deps.audit({
      id: randomUUID(),
      timestamp: Date.now(),
      hostName: this.deps.hostName(),
      sessionId,
      agentName,
      action: 'exec',
      servers: nodes.map((n) => n.alias),
      tier: servers.some((s) => s.tier === 'production') ? 'production' : 'standard',
      command,
      summary,
      exitCodes,
      approvedByDevice,
      ok,
    })
  }

  /**
   * Keeps long-running approval cards under harness MCP call timeouts (~30s): returns a `pending`
   * status after `waitMs` and reuses the same promise when the agent retries with the same key.
   * If the agent's turn ends before the user answers, the card stays open and Kettu reports the
   * outcome back to the session once the user responds.
   */
  private async runSegmentedJob(
    meta: {
      key: string
      sessionId: string
      kindLabel: string
      summaryLabel: string
      servers?: readonly string[]
      timeoutSec?: number
    },
    run: (setStage: SetPendingJobStage) => Promise<CallToolResult>,
  ): Promise<CallToolResult> {
    let job = this.pendingJobs.get(meta.key)
    if (!job) {
      const created: PendingJob = {
        key: meta.key,
        sessionId: meta.sessionId,
        kindLabel: meta.kindLabel,
        summaryLabel: meta.summaryLabel,
        stage: 'awaiting_approval',
        ...(meta.servers ? { servers: meta.servers } : {}),
        ...(meta.timeoutSec !== undefined ? { timeoutSec: meta.timeoutSec } : {}),
        promise: null!,
        turn: 0,
        waiting: 0,
        came: null,
        silent: false,
        told: false,
      }
      const setStage: SetPendingJobStage = (stage, extra) => {
        created.stage = stage
        if (extra?.startedRunningAt !== undefined) {
          created.startedRunningAt = extra.startedRunningAt
        }
        if (extra?.canaryAlias !== undefined) {
          created.canaryAlias = extra.canaryAlias
        }
      }
      created.promise = run(setStage).then((result) => {
        const status = (result.structuredContent as { status?: unknown } | undefined)?.status
        if (status === 'ended' || status === 'expired') {
          created.silent = true
        }
        return result
      })
      void created.promise.then(
        (result) => this.jobCame(created, formatJobOutcome(result)),
        (error: unknown) =>
          this.jobCame(created, error instanceof Error ? error.message : String(error)),
      )
      job = created
      this.pendingJobs.set(meta.key, job)
    }

    const turn = job.turn
    job.waiting++
    const taken = () => job.turn === turn && !job.told
    let timer: NodeJS.Timeout | null = null
    const timeout = new Promise<'pending'>((resolve) => {
      timer = setTimeout(() => resolve('pending'), this.waitMs)
    })
    try {
      const race = await Promise.race([job.promise, timeout])
      if (race === 'pending') {
        if (job.stage === 'running') {
          const elapsedSec = Math.max(
            0,
            Math.round((Date.now() - (job.startedRunningAt ?? Date.now())) / 1000),
          )
          const serverNote =
            job.servers && job.servers.length > 0 ? ` on ${job.servers.join(', ')}` : ''
          const timeoutNote = job.timeoutSec !== undefined ? ` (timeout ${job.timeoutSec}s)` : ''
          return reply(
            `The user approved this SSH command and it is currently running${serverNote} ` +
              `(${elapsedSec}s elapsed${timeoutNote}). The remote command has ALREADY started — ` +
              'do NOT start a duplicate command or retry with different arguments. ' +
              'Call this tool again with the exact same arguments to continue waiting, ' +
              'or end your turn and Kettu will keep it running and notify you once it completes.',
            {
              status: 'running_in_background',
              approved: true,
              executed: true,
              running: true,
              remoteStarted: true,
              elapsedSec,
              ...(job.timeoutSec !== undefined ? { timeoutSec: job.timeoutSec } : {}),
              ...(job.servers ? { servers: job.servers } : {}),
              actionRequired: 'retry_same_args',
            },
          )
        }
        if (job.stage === 'awaiting_rollout') {
          return reply(
            `Canary execution finished on ${job.canaryAlias ?? 'the canary server'}, and Kettu is waiting for the user to confirm rollout to the remaining server(s). ` +
              'Do NOT re-run the command. Call this tool again with the exact same arguments to continue waiting, ' +
              'or end your turn and Kettu will notify you once the user responds.',
            {
              status: 'pending_rollout',
              approved: true,
              executed: true,
              remoteStarted: true,
              actionRequired: 'retry_same_args',
            },
          )
        }
        return reply(
          `Still waiting for the user to answer the ${job.kindLabel} card — this action has NOT been approved or executed yet. ` +
            'Do NOT skip this step or move on to subsequent commands assuming it succeeded or failed. ' +
            'Call this tool again with the exact same arguments to continue waiting without showing a second card. ' +
            'If your turn ends first, the card stays open and Kettu will notify you once the user responds.',
          { status: 'pending', executed: false, actionRequired: 'retry_same_args' },
        )
      }
      if (taken()) this.dropJob(job)
      return race
    } catch (error) {
      if (taken()) this.dropJob(job)
      throw error
    } finally {
      if (job.turn === turn) job.waiting--
      if (timer) clearTimeout(timer)
    }
  }

  private jobCame(job: PendingJob, text: string): void {
    job.came = text
    if (job.silent) {
      this.dropJob(job)
      return
    }
    if (job.waiting === 0 && job.turn > 0) this.tellJob(job)
  }

  private tellJob(job: PendingJob): void {
    if (job.told || job.came === null) return
    job.told = true
    const tell = job.silent ? undefined : this.deps.tell
    if (tell) this.telling.set(job.sessionId, (this.telling.get(job.sessionId) ?? 0) + 1)
    // Remove the settled job before waking the next turn so retries run fresh instead of hitting
    // the stale cached outcome (taken() stays false once job.told is true).
    this.dropJob(job)
    if (!tell) return
    const told = () => {
      const left = (this.telling.get(job.sessionId) ?? 1) - 1
      if (left > 0) this.telling.set(job.sessionId, left)
      else this.telling.delete(job.sessionId)
      this.deps.outcomeSettled?.(job.sessionId)
    }
    void Promise.resolve(
      tell(
        job.sessionId,
        `What became of the ${job.summaryLabel}, which an earlier turn of yours opened: ${job.came}`,
      ),
    ).then(told, told)
  }

  /** Whether an SSH card of the session, answered or not, has an outcome it has yet to get. */
  owesOutcome(sessionId: string): boolean {
    if (this.telling.has(sessionId)) return true
    for (const job of this.pendingJobs.values()) if (job.sessionId === sessionId) return true
    return false
  }

  private dropJob(job: PendingJob): void {
    if (this.pendingJobs.get(job.key) !== job) return
    this.pendingJobs.delete(job.key)
    this.deps.outcomeSettled?.(job.sessionId)
  }

  private trackAbort(sessionId: string, ac: AbortController, scope: 'turn' | 'approved'): void {
    const map = scope === 'approved' ? this.approvedAborts : this.turnAborts
    let set = map.get(sessionId)
    if (!set) {
      set = new Set()
      map.set(sessionId, set)
    }
    set.add(ac)
  }

  private untrackAbort(sessionId: string, ac: AbortController, scope: 'turn' | 'approved'): void {
    const map = scope === 'approved' ? this.approvedAborts : this.turnAborts
    const set = map.get(sessionId)
    if (!set) return
    set.delete(ac)
    if (set.size === 0) map.delete(sessionId)
  }

  /** 探测目标托管 SSH 服务器的活跃 TCP LISTEN 监听端口（自动兼容 Linux 与 macOS）。 */
  private async handleListPorts(
    args: Record<string, unknown>,
    caller: Caller,
    snap: SessionVault,
    bot: BotSshContext,
  ): Promise<CallToolResult> {
    const alias = typeof args.server === 'string' ? args.server.trim() : ''
    if (!alias) return failed('"server" alias is required.')

    const server = findSshServerBySelector(snap.servers, alias)
    if (!server) return failed(`Unknown managed SSH server "${alias}".${bot ? BOT_ASK_HINT : ''}`)

    const sessionInfo = this.sessionInfoOf(caller.sessionId, bot)
    if (sessionInfo.unattended && sessionInfo.mode !== 'full_access') {
      return failed('Unattended sessions cannot probe remote SSH ports in MVP.')
    }
    const needsReadLease = !bot && !this.mayRead(caller.sessionId, server, sessionInfo.tier)
    if (needsReadLease && !directAccess(sessionInfo.tier, [server])) {
      return failed(
        `No active SSH access lease for "${server.alias}". Call ssh_request_access first.`,
      )
    }
    const generation = this.disconnects
    const trusted = await this.pool.isServerHostTrusted(server)
    if (generation !== this.disconnects) return turnedOff()
    if (!trusted) {
      this.deps.recordAlert(caller.sessionId, {
        alertKind: 'unverified_host',
        serverId: server.id,
        alias: server.alias,
        endpoint: formatEndpoint(server),
      })
      return failed(
        `Server "${server.alias}" has no trusted host fingerprint. Verify it in Settings › SSH Servers first.`,
        { status: 'unverified_host', server: server.alias },
      )
    }
    if (needsReadLease && directAccess(sessionInfo.tier, [server])) {
      this.grantFullAccessLease({
        sessionId: caller.sessionId,
        agentName: sessionInfo.agentName,
        tier: sessionInfo.tier,
        servers: [server],
        level: 'read',
        durationMinutes: 0,
      })
    }

    try {
      const res = await this.botAccess.run(snap.turn, server, snap.routes, 'read', () =>
        this.pool.exec({
          sessionId: caller.sessionId,
          server,
          allServers: snap.routes,
          credentials: snap.credentials,
          secrets: this.deps.secrets(),
          command: REMOTE_PORT_PROBE_COMMAND,
          timeoutSec: 15,
          signIn: this.deps.signIn?.(caller.sessionId),
        }),
      )
      const parsed = parseRemoteListeningPortsOutput(res.stdout)
      if (parsed.unsupported) {
        return failed(
          `Could not probe listening ports on "${server.alias}": neither ss, lsof, nor netstat is available on the remote host.`,
          { server: server.alias, status: 'unsupported' },
        )
      }

      this.deps.audit({
        id: randomUUID(),
        timestamp: Date.now(),
        hostName: this.deps.hostName(),
        sessionId: caller.sessionId,
        agentName: sessionInfo.agentName,
        action: 'list_ports',
        servers: [server.alias],
        tier: server.tier,
        summary: `Detected ${parsed.ports.length} listening TCP port(s)`,
        ok: true,
      })

      const lines = parsed.ports.map((p) => {
        const procPart = p.process ? ` process=${p.process}` : ''
        const pidPart = p.pid !== null ? ` pid=${p.pid}` : ''
        return `- :${p.port} (${p.bindAddress})${pidPart}${procPart}`
      })
      const text =
        parsed.ports.length > 0
          ? `Listening TCP ports on ${server.alias} (${parsed.ports.length}):\n${lines.join('\n')}\nUse ssh_forward_port (remoteHost defaults to 127.0.0.1) to preview a service locally.`
          : `No listening TCP ports detected on ${server.alias}.`
      return reply(text, {
        server: server.alias,
        count: parsed.ports.length,
        ports: parsed.ports,
      })
    } catch (error) {
      return this.handleConnectionError(error, caller.sessionId, sessionInfo.agentName)
    }
  }

  /** 建立托管 SSH 本地 127.0.0.1 隧道，严格限定仅转发远端回环地址防内网穿透。 */
  private async handleForwardPort(
    args: Record<string, unknown>,
    caller: Caller,
    snap: SessionVault,
    bot: BotSshContext,
  ): Promise<CallToolResult> {
    const alias = typeof args.server === 'string' ? args.server.trim() : ''
    const remotePort =
      typeof args.remotePort === 'number' && Number.isFinite(args.remotePort)
        ? Math.floor(args.remotePort)
        : Number.NaN
    if (!alias || !isValidSshPort(remotePort)) {
      return failed('Valid "server" alias and "remotePort" (1..65535) are required.')
    }

    const rawRemoteHost = args.remoteHost === undefined ? undefined : String(args.remoteHost)
    const remoteHost = normalizeSshForwardRemoteHost(rawRemoteHost)

    const rawLocalPort =
      typeof args.localPort === 'number' && Number.isFinite(args.localPort)
        ? args.localPort
        : args.localPort === undefined
          ? undefined
          : Number.NaN
    const localPortError =
      rawLocalPort !== undefined && Number.isNaN(rawLocalPort)
        ? 'localPort must be a valid integer.'
        : validateSshForwardLocalPort(rawLocalPort)

    const server = findSshServerBySelector(snap.servers, alias)
    if (!server) return failed(`Unknown managed SSH server "${alias}".${bot ? BOT_ASK_HINT : ''}`)

    const sessionInfo = this.sessionInfoOf(caller.sessionId, bot)
    if (sessionInfo.unattended && sessionInfo.mode !== 'full_access') {
      return failed('Unattended sessions cannot open SSH port forwards in MVP.')
    }
    const needsForwardLease = !bot && !this.mayRead(caller.sessionId, server, sessionInfo.tier)
    if (needsForwardLease && !directAccess(sessionInfo.tier, [server])) {
      return failed(
        `No active SSH access lease for "${server.alias}". Call ssh_request_access first.`,
      )
    }

    // 严守仅转发远端回环地址防内网穿透，命中拦截时同步写入安全阻断审计日志。
    if (!remoteHost) {
      this.deps.audit({
        id: randomUUID(),
        timestamp: Date.now(),
        hostName: this.deps.hostName(),
        sessionId: caller.sessionId,
        agentName: sessionInfo.agentName,
        action: 'blocked',
        servers: [server.alias],
        tier: server.tier,
        summary: `Blocked non-loopback SSH port forward target (${rawRemoteHost}:${remotePort})`,
        approvedByDevice: 'Policy gate',
        ok: false,
      })
      return failed(
        `Refused to forward non-loopback remoteHost "${rawRemoteHost}". Only remote loopback addresses (127.0.0.1, ::1, localhost) are allowed to prevent internal network pivoting.`,
        { code: 'non_loopback', server: server.alias, remoteHost: rawRemoteHost },
      )
    }

    if (localPortError) {
      return failed(localPortError, { code: 'invalid_port' })
    }

    const generation = this.disconnects
    const trusted = await this.pool.isServerHostTrusted(server)
    if (generation !== this.disconnects) return turnedOff()
    if (!trusted) {
      this.deps.recordAlert(caller.sessionId, {
        alertKind: 'unverified_host',
        serverId: server.id,
        alias: server.alias,
        endpoint: formatEndpoint(server),
      })
      return failed(
        `Server "${server.alias}" has no trusted host fingerprint. Verify it in Settings › SSH Servers first.`,
        { status: 'unverified_host', server: server.alias },
      )
    }
    if (needsForwardLease && directAccess(sessionInfo.tier, [server])) {
      this.grantFullAccessLease({
        sessionId: caller.sessionId,
        agentName: sessionInfo.agentName,
        tier: sessionInfo.tier,
        servers: [server],
        level: 'read',
        durationMinutes: 0,
      })
    }

    try {
      const open = async () => {
        const started = await this.portForwards.start({
          sessionId: caller.sessionId,
          serverId: server.id,
          serverAlias: server.alias,
          remoteHost,
          remotePort,
          ...(rawLocalPort !== undefined ? { localPort: rawLocalPort } : {}),
          acquireLease: () =>
            this.pool.acquireForForward({
              sessionId: caller.sessionId,
              server,
              allServers: snap.routes,
              credentials: snap.credentials,
              secrets: this.deps.secrets(),
              signIn: this.deps.signIn?.(caller.sessionId),
            }),
        })
        if (!started.reused) this.botAccess.keepForward(snap.turn, started.forward)
        return started
      }
      const { forward, reused } = await this.botAccess.run(
        snap.turn,
        server,
        snap.routes,
        'read',
        open,
      )

      this.deps.audit({
        id: randomUUID(),
        timestamp: Date.now(),
        hostName: this.deps.hostName(),
        sessionId: caller.sessionId,
        agentName: sessionInfo.agentName,
        action: 'port_forward',
        servers: [server.alias],
        tier: server.tier,
        summary: `${reused ? 'Reused' : 'Started'} port forward ${forward.id}: ${forward.remoteHost}:${forward.remotePort} -> 127.0.0.1:${forward.localPort}`,
        ok: true,
      })

      const verb = reused ? 'Reusing active SSH port forward' : 'Forwarded'
      return reply(
        `${verb} ${server.alias} ${forward.remoteHost}:${forward.remotePort} -> ${forward.previewUrl} (id: ${forward.id}). Open ${forward.previewUrl} with browser_navigate or close with ssh_stop_forward.`,
        { ...forward, reused },
      )
    } catch (error) {
      if (error instanceof SshPortForwardPolicyError) {
        return failed(error.message, { code: error.code })
      }
      return this.handleConnectionError(error, caller.sessionId, sessionInfo.agentName)
    }
  }

  /** 按 ID 关闭当前会话的端口转发隧道；不传 ID 时列出当前会话全部活跃隧道。 */
  private handleStopForward(
    args: Record<string, unknown>,
    caller: Caller,
    bot: BotSshContext,
  ): CallToolResult {
    const sessionInfo = this.sessionInfoOf(caller.sessionId, bot)
    if (sessionInfo.unattended && sessionInfo.mode !== 'full_access') {
      return failed('Unattended sessions cannot manage SSH port forwards in MVP.')
    }
    if (args.id !== undefined && typeof args.id !== 'string') {
      return failed('"id" must be a non-empty string when provided.')
    }
    const id = typeof args.id === 'string' ? args.id.trim() : ''
    if (!id) {
      const active = this.portForwards.list(caller.sessionId)
      const lines = active.map(
        (f) => `- ${f.id}: ${f.serverAlias} ${f.remoteHost}:${f.remotePort} -> ${f.previewUrl}`,
      )
      return reply(
        active.length > 0
          ? `Active SSH port forwards (${active.length}):\n${lines.join('\n')}`
          : 'No active SSH port forwards in this session.',
        { count: active.length, forwards: active },
      )
    }

    const stopped = this.portForwards.stop(id, { sessionId: caller.sessionId })
    if (!stopped) {
      return reply(`SSH port forward "${id}" was not found in this session.`, {
        id,
        stopped: false,
      })
    }

    this.deps.audit({
      id: randomUUID(),
      timestamp: Date.now(),
      hostName: this.deps.hostName(),
      sessionId: caller.sessionId,
      agentName: sessionInfo.agentName,
      action: 'port_forward',
      servers: [stopped.serverAlias],
      summary: `Stopped port forward ${stopped.id} (${stopped.remoteHost}:${stopped.remotePort} -> 127.0.0.1:${stopped.localPort})`,
      ok: true,
    })

    return reply(
      `Stopped SSH port forward ${stopped.id} (${stopped.serverAlias} ${stopped.remoteHost}:${stopped.remotePort} -> ${stopped.previewUrl}).`,
      { id: stopped.id, stopped: true, forward: stopped },
    )
  }
}
