// Managed SSH MCP tools for Kettu's built-in MCP server:
//   ssh_list_servers, ssh_request_access, ssh_read_file, ssh_exec
// All four tools are pre-allowed at agent start so Kettu's own cards are the single approval gate.
// Tools are exposed only when managed SSH is enabled and at least one server is configured.

import { randomUUID } from 'node:crypto'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { CONTROL_WAIT_MS } from '@shared/control'
import {
  DEFAULT_SSH_EXEC_TIMEOUT_SEC,
  DEFAULT_SSH_LEASE_MINUTES,
  isLikelySecretFile,
  MAX_SSH_BATCH_CONCURRENCY,
  MAX_SSH_EXEC_TIMEOUT_SEC,
  MAX_SSH_READ_BYTES,
  MAX_SSH_READ_LINES,
  resolveSshTargets,
  validateSshCommand,
  type ManagedSshServer,
  type SshAccessLevel,
  type SshAuditRecord,
  type SshLeaseDurationMinutes,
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
import { SshClientPool, SshHostKeyMismatchError, SshUnverifiedHostError } from './client-pool'
import { evaluateSshExecPolicy, SshLeaseManager, type SshSessionMode } from './policy'

export const SSH_LIST_SERVERS = 'ssh_list_servers'
export const SSH_REQUEST_ACCESS = 'ssh_request_access'
export const SSH_READ_FILE = 'ssh_read_file'
export const SSH_EXEC = 'ssh_exec'

export const SSH_TOOL_NAMES = [SSH_LIST_SERVERS, SSH_REQUEST_ACCESS, SSH_READ_FILE, SSH_EXEC]

const NAMES = new Set(SSH_TOOL_NAMES)

export function isSshToolName(name: string): boolean {
  return NAMES.has(name)
}

export const SSH_TOOLS: Tool[] = [
  {
    name: SSH_LIST_SERVERS,
    title: 'List managed SSH servers',
    description:
      'Lists remote SSH servers managed by Kettu on this host (aliases, groups, environment tier, ' +
      'purpose notes, fingerprint verification status, and active session leases). Never exposes ' +
      'credentials or private keys.',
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
          description: 'Optional substring filter over alias, group, or note.',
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
      'Requests a time-limited session access lease for one or more managed SSH servers (by alias ' +
      'or "group:<name>"). Always displays an approval card to the user. If the user has not ' +
      'answered within ~45s, returns status "pending"; call again with the same arguments to ' +
      "continue waiting without opening a second card. In a Bot's session, asks the user to " +
      'grant the Bot one server instead, for this session or for good.',
    inputSchema: {
      type: 'object',
      properties: {
        servers: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: { type: 'string', minLength: 1, maxLength: 80 },
          description: 'Server aliases or "group:<groupName>" selectors.',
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
      'Reads a remote text file or log tail over SFTP from a managed SSH server. Requires an ' +
      'active session access lease ("read" or "exec") and a verified host fingerprint. Enforces ' +
      'hard caps of 2000 lines and 100 KB and refuses binary files.',
    inputSchema: {
      type: 'object',
      properties: {
        server: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Target server alias.',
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
      'Executes a non-interactive shell command on one or more managed SSH servers (by alias or ' +
      '"group:<name>"). Requires an active "exec" lease. Production servers, high-risk commands, ' +
      'and batches over 3 servers always ask for explicit confirmation (even in Full Access) and ' +
      'support canary-first execution with automatic circuit breaking on error.',
    inputSchema: {
      type: 'object',
      properties: {
        servers: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: { type: 'string', minLength: 1, maxLength: 80 },
          description: 'Target server aliases or "group:<groupName>" selectors.',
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
  sessionMode(sessionId: string): { mode: SshSessionMode; unattended: boolean; agentName: string }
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
  /**
   * For a Bot's session, the Bot's name and the SSH servers it is granted at the level this
   * session may use them; null for any other session.
   */
  botGrants?(sessionId: string): BotSshGrants | null
  /** Shows a Bot's ask for one SSH server, waiting as long as the Bot's other grant cards. */
  askBotAccess?(
    sessionId: string,
    draft: Omit<BotSshAskDraft, 'botId' | 'botName'>,
  ): { entryId: string; answer: Promise<BotSshAnswer> } | null
  /** Applies what the user allowed on a Bot's SSH ask: for this session, or added to its grants. */
  grantBotAccess?(
    sessionId: string,
    grant: { serverId: string; level: SshAccessLevel; name: string; permanent: boolean },
  ): Promise<void>
  waitMs?: number
}

export interface BotSshGrants {
  botName: string
  servers: BotSshGrant[]
  /** Whether the session runs at read-write + commands or wider, so it may run commands. */
  canExec: boolean
}

export interface BotSshGrant {
  serverId: string
  level: SshAccessLevel
}

interface PendingJob {
  key: string
  promise: Promise<CallToolResult>
}

function reply(text: string, data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text }], structuredContent: { message: text, ...data } }
}

function failed(message: string, data?: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    ...(data ? { structuredContent: { error: message, ...data } } : {}),
    isError: true,
  }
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
    const jumpAlias = s.jumpServerId ? byId.get(s.jumpServerId)?.alias : undefined
    return {
      id: s.id,
      alias: s.alias,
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
type SessionVault = SshVaultSnapshot & { routes: readonly ManagedSshServer[] }

const BOT_ASK_HINT =
  ' If it is a server the Bot has no grant for, call ssh_request_access to ask the user.'

export class SshTools {
  readonly pool = new SshClientPool()
  readonly leases: SshLeaseManager
  private readonly pendingJobs = new Map<string, PendingJob>()
  private readonly sessionAborts = new Map<string, Set<AbortController>>()
  private readonly waitMs: number

  constructor(private readonly deps: SshToolsDeps) {
    this.waitMs = deps.waitMs ?? CONTROL_WAIT_MS
    this.leases = new SshLeaseManager(
      (lease, reason) => {
        const closed = this.pool.disconnectServers(lease.sessionId, lease.serverIds)
        this.deps.markLeaseRevokedOnEntry?.(lease.sessionId, lease.id, closed)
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
              ? `Lease expired (${closed} connections closed)`
              : reason === 'session'
                ? `Session ended (${closed} connections closed)`
                : `Lease revoked (${closed} connections closed)`,
          ok: true,
        })
      },
      (active) => this.deps.onLeasesChanged?.(active),
    )
  }

  /** Exposed only when managed SSH is enabled and at least one server is configured. */
  listed(): Tool[] {
    const snap = this.deps.vault()
    if (!snap.enabled || snap.servers.length === 0) return []
    return SSH_TOOLS
  }

  /** Called when the master toggle is turned off or the host shuts down. */
  disconnectAll(): void {
    for (const controllers of this.sessionAborts.values()) {
      for (const ac of controllers) ac.abort()
    }
    this.sessionAborts.clear()
    this.leases.revokeAll()
    this.pool.disconnectAll()
  }

  /** Called when a session stops, archives, or is deleted. */
  abortSession(sessionId: string): void {
    const controllers = this.sessionAborts.get(sessionId)
    if (controllers) {
      for (const ac of controllers) ac.abort()
      this.sessionAborts.delete(sessionId)
    }
    this.pool.disconnectSession(sessionId)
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
  }

  async call(name: string, rawArgs: unknown, caller: Caller): Promise<CallToolResult> {
    const vault = this.deps.vault()
    if (!vault.enabled) {
      return failed('Managed SSH servers are currently disabled on this host.')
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
      if (name === SSH_REQUEST_ACCESS) return this.handleBotRequestAccess(args, caller, snap, bot)
      const granted = new Set(bot.servers.map((g) => g.serverId))
      snap = { ...snap, servers: vault.servers.filter((s) => granted.has(s.id)) }
    }
    switch (name) {
      case SSH_LIST_SERVERS:
        return this.handleList(args, caller, snap, bot)
      case SSH_REQUEST_ACCESS:
        return this.handleRequestAccess(args, caller, snap)
      case SSH_READ_FILE:
        return this.handleReadFile(args, caller, snap, bot)
      case SSH_EXEC:
        return this.handleExec(args, caller, snap, bot)
      default:
        return failed(`Unknown SSH tool: ${name}`)
    }
  }

  private handleList(
    args: Record<string, unknown>,
    caller: Caller,
    snap: SessionVault,
    bot: BotSshContext,
  ): CallToolResult {
    const groupFilter = typeof args.group === 'string' ? args.group.trim().toLowerCase() : ''
    const tierFilter = args.tier === 'standard' || args.tier === 'production' ? args.tier : null
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''

    const filtered = snap.servers.filter((s) => {
      if (tierFilter && s.tier !== tierFilter) return false
      if (groupFilter && !s.groups.some((g) => g.toLowerCase() === groupFilter)) return false
      if (query) {
        const hay = `${s.alias} ${s.groups.join(' ')} ${s.note}`.toLowerCase()
        if (!hay.includes(query)) return false
      }
      return true
    })

    const items = filtered.map((s) => {
      const granted = bot?.servers.find((g) => g.serverId === s.id)
      const lease = granted
        ? { id: 'bot-grant', level: granted.level, expiresAt: null }
        : this.leases.leaseFor(caller.sessionId, s.id)
      return {
        alias: s.alias,
        groups: s.groups,
        tier: s.tier,
        note: s.note,
        username: s.username,
        port: s.port,
        fingerprintVerified: Boolean(s.hostKey),
        activeLease: lease
          ? { leaseId: lease.id, level: lease.level, expiresAt: lease.expiresAt }
          : null,
      }
    })

    const summary =
      items.length === 0
        ? 'No managed SSH servers matched.'
        : `Found ${items.length} managed SSH server${items.length === 1 ? '' : 's'}.`
    return reply(summary, { count: items.length, servers: items })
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
      return failed(`Unknown managed SSH targets: ${missing.join(', ')}.`)
    }
    const server = matched[0]
    if (!server || matched.length > 1) {
      return failed('A Bot asks for one server at a time; name a single server alias.')
    }
    if (!server.hostKey) {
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
    const ask = this.deps.askBotAccess
    const grant = this.deps.grantBotAccess
    if (!ask || !grant) {
      return failed("Ask the user to add this server to the Bot's grants in its settings.")
    }

    const sessionInfo = this.sessionInfoOf(caller.sessionId, bot)
    return this.runSegmentedJob(
      `bot-access:${caller.sessionId}:${level}:${server.id}`,
      async () => {
        const asked = ask(caller.sessionId, {
          serverId: server.id,
          alias: server.alias,
          endpoint: formatEndpoint(server),
          production: server.tier === 'production',
          current: current ?? 'none',
          level,
          reason,
        })
        if (!asked) return failed('This session cannot display an SSH authorization card.')
        const answer = await asked.answer
        if (answer.decision === 'allow_once' || answer.decision === 'allow_permanent') {
          const permanent = answer.decision === 'allow_permanent'
          try {
            await grant(caller.sessionId, {
              serverId: server.id,
              level: answer.level,
              name: server.alias,
              permanent,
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
    if (sessionInfo.unattended) {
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

    // Pre-trust policy: refuse servers without a verified host fingerprint.
    const unverified = matched.filter((s) => !s.hostKey)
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

    const jobKey = `access:${caller.sessionId}:${requestedLevel}:${matched
      .map((s) => s.id)
      .sort()
      .join(',')}:${reason}`
    return this.runSegmentedJob(jobKey, async () => {
      const asked = this.deps.askAccess(caller.sessionId, {
        targets: toEntryTargets(matched, snap.routes),
        ...(groupLabels.length === 1 ? { groupLabel: groupLabels[0] } : {}),
        requestedLevel,
        reason,
        defaultDurationMinutes,
      })
      if (!asked) return failed('This session cannot display an SSH authorization card.')

      const answer = await asked.answer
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
        answer.decision === 'expired' ? 'expired' : answer.decision === 'ended' ? 'ended' : 'denied'
      this.deps.settleAccess(caller.sessionId, asked.entryId, { kind }, answer.device)
      return failed(
        kind === 'expired'
          ? 'SSH access request timed out without a response.'
          : kind === 'ended'
            ? 'SSH access request ended before approval.'
            : 'User denied the SSH access request.',
        { status: kind },
      )
    })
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

    const server = snap.servers.find((s) => s.alias.toLowerCase() === alias.toLowerCase())
    if (!server) return failed(`Unknown managed SSH server "${alias}".${bot ? BOT_ASK_HINT : ''}`)

    const sessionInfo = this.sessionInfoOf(caller.sessionId, bot)
    if (sessionInfo.unattended) {
      return failed('Unattended sessions cannot read files over managed SSH in MVP.')
    }
    if (!bot && !this.leases.hasAccess(caller.sessionId, [server.id], 'read')) {
      return failed(
        `No active SSH access lease for "${server.alias}". Call ssh_request_access first.`,
      )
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
      const result = await this.pool.readFile({
        sessionId: caller.sessionId,
        server,
        allServers: snap.routes,
        credentials: snap.credentials,
        secrets: this.deps.secrets(),
        remotePath,
        tailLines,
        maxBytes,
      })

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
      // An exec grant stands in for the session's mode; production and risky commands still ask.
      mode: bot ? 'auto' : sessionInfo.mode,
      unattended: sessionInfo.unattended,
      servers: matched,
      command,
    })
    if (policy.decision === 'deny') {
      return failed(policy.reason ?? 'SSH execution is not allowed in this session mode.')
    }

    if (
      !bot &&
      !this.leases.hasAccess(
        caller.sessionId,
        matched.map((s) => s.id),
        'exec',
      )
    ) {
      return failed(
        `No active "exec" SSH lease covering ${matched.map((s) => s.alias).join(', ')}. ` +
          'Call ssh_request_access with level "exec" first.',
      )
    }

    const unverified = matched.filter((s) => !s.hostKey)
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
      fullAccessOverride:
        sessionInfo.mode === 'full_access' &&
        (policy.hasProduction || policy.highRiskMatches.length > 0 || policy.defaultCanary),
    }

    if (policy.decision === 'allow') {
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
        approvedByDevice: 'Auto (lease)',
      })
    }

    const jobKey = `exec:${caller.sessionId}:${matched
      .map((s) => s.id)
      .sort()
      .join(',')}:${cwd ?? ''}:${command}`
    return this.runSegmentedJob(jobKey, async () => {
      const asked = this.deps.askExec(caller.sessionId, draft)
      if (!asked) return failed('This session cannot display an SSH execution approval card.')

      const answer = await asked.answer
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
          { status: kind },
        )
      }

      const approver = deviceLabel(answer.device, this.deps.hostName())
      const useCanary = answer.canary && matched.length > 1
      if (!useCanary) {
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
        })
      }

      // Stage 1: run canary on one chosen node.
      const canaryServer = matched.find((s) => s.alias === answer.canaryAlias) ?? matched[0]!
      const remaining = matched.filter((s) => s.id !== canaryServer.id)
      const startedAt = Date.now()
      this.deps.updateExec(caller.sessionId, asked.entryId, {
        phase: 'canary_running',
        progress: { completed: 0, total: matched.length, currentAlias: canaryServer.alias },
        device: answer.device,
      })

      const canaryNode = await this.execSingleNode({
        sessionId: caller.sessionId,
        agentName: sessionInfo.agentName,
        server: canaryServer,
        snap,
        command,
        cwd,
        timeoutSec,
      })

      // Stage 2: present Card 3 with actual canary output and wait for Continue / Stop.
      this.deps.updateExec(caller.sessionId, asked.entryId, {
        phase: 'pending_rollout',
        canaryResult: canaryNode,
        progress: { completed: 1, total: matched.length },
      })

      const rollout = await this.deps.askRollout(caller.sessionId, asked.entryId)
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
        return reply(
          `Canary finished on ${canaryNode.alias} (status: ${canaryNode.status}, exit ${canaryNode.exitCode ?? 'null'}). ` +
            `Rollout stopped before remaining ${remaining.length} server(s).`,
          { status: 'canary_stopped', canary: canaryNode, results: allNodes },
        )
      }

      // Stage 3: roll out to remaining servers with bounded concurrency and circuit breaker.
      return this.executeTargets({
        sessionId: caller.sessionId,
        agentName: sessionInfo.agentName,
        entryId: asked.entryId,
        servers: remaining,
        priorNodes: [canaryNode],
        startedAt,
        snap,
        command,
        cwd,
        timeoutSec,
        approvedByDevice: deviceLabel(rollout.device ?? answer.device, this.deps.hostName()),
        device: rollout.device ?? answer.device,
      })
    })
  }

  private async executeTargets(options: {
    sessionId: string
    agentName: string
    entryId: string | null
    servers: readonly ManagedSshServer[]
    priorNodes?: readonly SshExecNodeOutcome[]
    startedAt?: number
    snap: SessionVault
    command: string
    cwd?: string
    timeoutSec: number
    approvedByDevice: string
    device?: FromDevice
  }): Promise<CallToolResult> {
    const startedAt = options.startedAt ?? Date.now()
    const prior = [...(options.priorNodes ?? [])]
    const total = prior.length + options.servers.length
    const results: (SshExecNodeOutcome | undefined)[] = new Array(options.servers.length)
    let nextIndex = 0
    let completed = prior.length
    let trippedAt: string | undefined
    const ac = new AbortController()
    this.trackAbort(options.sessionId, ac)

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
        const node = await this.execSingleNode({
          sessionId: options.sessionId,
          agentName: options.agentName,
          server,
          snap: options.snap,
          command: options.command,
          cwd: options.cwd,
          timeoutSec: options.timeoutSec,
          signal: ac.signal,
        })
        results[idx] = node
        completed++
        if (node.status !== 'ok' && !trippedAt) {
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
      this.untrackAbort(options.sessionId, ac)
    }

    const finalBatch: SshExecNodeOutcome[] = options.servers.map(
      (server, idx) =>
        results[idx] ?? {
          serverId: server.id,
          alias: server.alias,
          status: ac.signal.aborted ? 'cancelled' : 'skipped',
          exitCode: null,
          durationMs: 0,
        },
    )
    const allNodes = [...prior, ...finalBatch]
    const succeeded = allNodes.filter((n) => n.status === 'ok').length
    const failedCount = allNodes.filter(
      (n) => n.status === 'failed' || n.status === 'timeout',
    ).length
    const skippedCount = allNodes.filter((n) => n.status === 'skipped').length
    const durationMs = Date.now() - startedAt

    const kind: Extract<SshExecOutcome, { nodes: SshExecNodeOutcome[] }>['kind'] = ac.signal.aborted
      ? 'cancelled'
      : trippedAt && skippedCount > 0
        ? 'stopped_on_error'
        : 'done'

    const outcome: SshExecOutcome = {
      kind,
      nodes: allNodes,
      ...(trippedAt ? { stoppedAtAlias: trippedAt } : {}),
      durationMs,
    }

    if (options.entryId) {
      this.deps.updateExec(options.sessionId, options.entryId, {
        phase: 'settled',
        outcome,
        ...(options.device ? { device: options.device } : {}),
      })
    }

    const summary =
      kind === 'stopped_on_error'
        ? `Stopped at ${trippedAt}: ${succeeded} ok, ${failedCount} failed, ${skippedCount} skipped`
        : kind === 'cancelled'
          ? `Cancelled: ${succeeded}/${total} completed`
          : `${succeeded}/${total} succeeded (${(durationMs / 1000).toFixed(1)}s)`

    this.recordExecAudit(
      options.sessionId,
      options.agentName,
      [...options.servers],
      options.command,
      allNodes,
      summary,
      options.approvedByDevice,
      failedCount === 0 && !ac.signal.aborted,
    )

    return reply(summary, {
      status: kind,
      succeeded,
      failed: failedCount,
      skipped: skippedCount,
      stoppedAtAlias: trippedAt ?? null,
      durationMs,
      results: allNodes,
    })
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
  }): Promise<SshExecNodeOutcome> {
    const startedAt = Date.now()
    try {
      const out = await this.pool.exec({
        sessionId: options.sessionId,
        server: options.server,
        allServers: options.snap.routes,
        credentials: options.snap.credentials,
        secrets: this.deps.secrets(),
        command: options.command,
        cwd: options.cwd,
        timeoutSec: options.timeoutSec,
        signal: options.signal,
      })
      const ok = !out.timedOut && out.exitCode === 0
      return {
        serverId: options.server.id,
        alias: options.server.alias,
        status: out.timedOut ? 'timeout' : ok ? 'ok' : 'failed',
        exitCode: out.exitCode,
        durationMs: out.durationMs,
        stdout: out.stdout,
        stderr: out.stderr,
        truncated: out.truncated,
      }
    } catch (error) {
      this.handleConnectionError(error, options.sessionId, options.agentName)
      return {
        serverId: options.server.id,
        alias: options.server.alias,
        status: options.signal?.aborted ? 'cancelled' : 'failed',
        exitCode: null,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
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
   * Keeps long-running approval cards under harness MCP call timeouts (~60s): returns a `pending`
   * status after `waitMs` and reuses the same promise when the agent retries with the same key.
   */
  private async runSegmentedJob(
    key: string,
    run: () => Promise<CallToolResult>,
  ): Promise<CallToolResult> {
    let job = this.pendingJobs.get(key)
    if (!job) {
      const promise = run().finally(() => {
        if (this.pendingJobs.get(key) === job) {
          this.pendingJobs.delete(key)
        }
      })
      job = { key, promise }
      this.pendingJobs.set(key, job)
    }

    let timer: NodeJS.Timeout | null = null
    const timeout = new Promise<'pending'>((resolve) => {
      timer = setTimeout(() => resolve('pending'), this.waitMs)
    })
    const race = await Promise.race([job.promise, timeout])
    if (timer) clearTimeout(timer)
    if (race === 'pending') {
      return reply(
        'Still waiting for the user to answer the SSH approval card. Call this tool again with the exact same arguments to continue waiting without showing a second card.',
        { status: 'pending' },
      )
    }
    return race
  }

  private trackAbort(sessionId: string, ac: AbortController): void {
    let set = this.sessionAborts.get(sessionId)
    if (!set) {
      set = new Set()
      this.sessionAborts.set(sessionId, set)
    }
    set.add(ac)
  }

  private untrackAbort(sessionId: string, ac: AbortController): void {
    const set = this.sessionAborts.get(sessionId)
    if (!set) return
    set.delete(ac)
    if (set.size === 0) this.sessionAborts.delete(sessionId)
  }
}
