// Policy, confirmation gate, and execution helper for `ssh_forward_port`.
// Port forwards open bidirectional writable TCP tunnels, so they require exec-level access and
// follow the same confirmation rules as `ssh_exec` on production servers and in Ask mode.

import { randomUUID } from 'node:crypto'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  findSshServerBySelector,
  isValidSshPort,
  normalizeSshForwardRemoteHost,
  validateSshForwardLocalPort,
  type ManagedSshServer,
  type SshAccessLevel,
  type SshAuditRecord,
  type SshPortForward,
  type SshSecretsPush,
  type SshVaultSnapshot,
} from '@shared/ssh-vault'
import type { FromDevice, SshEntryTarget, SshExecOutcome } from '@shared/thread'
import { gateFor, type AccessTier } from '../permission-gates'
import type { BotSshGrants, BotSshTurn, SshBotAccess } from './bot-access'
import type { SshClientPool } from './client-pool'
import {
  evaluateSshExecPolicy,
  SshLeaseManager,
  type SshExecPolicyDecision,
  type SshSessionMode,
} from './policy'
import { SshPortForwardManager, SshPortForwardPolicyError } from './port-forward'
import type { SshExecAnswer, SshExecAskDraft, SshToolsDeps } from './tools'

export interface SshForwardContext {
  sessionId: string
  args: Record<string, unknown>
  snap: SshVaultSnapshot & { routes: readonly ManagedSshServer[]; turn?: BotSshTurn }
  bot: BotSshGrants | null
  botAskHint: string
  deps: SshToolsDeps
  pool: SshClientPool
  leases: SshLeaseManager
  portForwards: SshPortForwardManager
  botAccess: SshBotAccess
  sessionInfo: ReturnType<SshToolsDeps['sessionMode']>
  disconnects: () => number
  formatEndpoint: (server: ManagedSshServer) => string
  toEntryTargets: (
    servers: readonly ManagedSshServer[],
    routes: readonly ManagedSshServer[],
  ) => SshEntryTarget[]
  grantExecLease: (server: ManagedSshServer) => void
  runSegmentedJob: (
    meta: {
      key: string
      sessionId: string
      kindLabel: string
      summaryLabel: string
      servers: string[]
    },
    work: (
      setStage: (stage: 'running', extra?: { startedRunningAt?: number }) => void,
    ) => Promise<CallToolResult>,
  ) => Promise<CallToolResult>
  answerOf: (
    answer: Promise<SshExecAnswer>,
  ) => Promise<SshExecAnswer | { decision: 'ended'; device?: undefined }>
  handleConnectionError: (error: unknown, sessionId: string, agentName: string) => CallToolResult
  reply: (text: string, data: Record<string, unknown>) => CallToolResult
  failed: (message: string, data?: Record<string, unknown>) => CallToolResult
  turnedOff: () => CallToolResult
}

export function evaluateSshForwardPolicy(options: {
  mode: SshSessionMode
  tier: AccessTier
  unattended: boolean
  server: ManagedSshServer
}): SshExecPolicyDecision {
  const decision = evaluateSshExecPolicy({
    mode: options.mode,
    tier: options.tier,
    unattended: options.unattended,
    servers: [options.server],
    command: '',
  })
  if (decision.decision !== 'deny') return decision
  if (options.mode === 'plan') {
    return {
      ...decision,
      reason:
        'Cannot open SSH port forwards in Plan or Read-only mode. Switch to an execution mode first.',
    }
  }
  return {
    ...decision,
    reason: 'Unattended sessions cannot open SSH port forwards in MVP.',
  }
}

export function buildSshForwardAskDraft(options: {
  server: ManagedSshServer
  targets: SshEntryTarget[]
  remoteHost: string
  remotePort: number
  localPort: number | undefined
  hasProduction: boolean
}): SshExecAskDraft {
  const localSpec = options.localPort !== undefined ? String(options.localPort) : '<auto>'
  return {
    targets: options.targets,
    command: `ssh -N -L 127.0.0.1:${localSpec}:${options.remoteHost}:${options.remotePort} ${options.server.alias} # writable TCP port forward`,
    hasProduction: options.hasProduction,
    highRiskMatches: [],
    defaultCanary: false,
    canaryTargetAlias: options.server.alias,
    fullAccessOverride: false,
  }
}

function auditRecord(
  ctx: SshForwardContext,
  server: ManagedSshServer,
  fields: Pick<SshAuditRecord, 'action' | 'summary' | 'ok'> & { approvedByDevice?: string },
): void {
  ctx.deps.audit({
    id: randomUUID(),
    timestamp: Date.now(),
    hostName: ctx.deps.hostName(),
    sessionId: ctx.sessionId,
    agentName: ctx.sessionInfo.agentName,
    servers: [server.alias],
    tier: server.tier,
    ...fields,
  })
}

export async function runHandleForwardPort(ctx: SshForwardContext): Promise<CallToolResult> {
  const alias = typeof ctx.args.server === 'string' ? ctx.args.server.trim() : ''
  const remotePort =
    typeof ctx.args.remotePort === 'number' && Number.isFinite(ctx.args.remotePort)
      ? Math.floor(ctx.args.remotePort)
      : Number.NaN
  if (!alias || !isValidSshPort(remotePort)) {
    return ctx.failed('Valid "server" alias and "remotePort" (1..65535) are required.')
  }

  const rawRemoteHost = ctx.args.remoteHost === undefined ? undefined : String(ctx.args.remoteHost)
  const remoteHost = normalizeSshForwardRemoteHost(rawRemoteHost)

  const rawLocalPort =
    typeof ctx.args.localPort === 'number' && Number.isFinite(ctx.args.localPort)
      ? ctx.args.localPort
      : ctx.args.localPort === undefined
        ? undefined
        : Number.NaN
  const localPortError =
    rawLocalPort !== undefined && Number.isNaN(rawLocalPort)
      ? 'localPort must be a valid integer.'
      : validateSshForwardLocalPort(rawLocalPort)

  const server = findSshServerBySelector(ctx.snap.servers, alias)
  if (!server) {
    return ctx.failed(`Unknown managed SSH server "${alias}".${ctx.bot ? ctx.botAskHint : ''}`)
  }

  if (ctx.bot) {
    const level: SshAccessLevel | undefined = ctx.bot.servers.find(
      (g) => g.serverId === server.id,
    )?.level
    if (level !== 'exec') {
      return ctx.failed(
        `This Bot may only read on ${server.alias}; opening a writable port forward requires an exec grant.` +
          (ctx.bot.canExec
            ? ' Call ssh_request_access with level "exec" to ask the user.'
            : ' This session runs below read-write + commands, so it cannot open port forwards.'),
      )
    }
  }

  const policy = evaluateSshForwardPolicy({
    mode: ctx.bot ? 'full_access' : ctx.sessionInfo.mode,
    tier: ctx.bot ? (ctx.sessionInfo.outside ? 'auto' : 'full') : ctx.sessionInfo.tier,
    unattended: ctx.sessionInfo.unattended,
    server,
  })
  if (policy.decision === 'deny') {
    return ctx.failed(policy.reason ?? 'SSH port forwarding is not allowed in this session mode.')
  }

  const confirmed = ctx.sessionInfo.tier !== 'full' && server.tier === 'production'
  const needsForwardLease =
    !ctx.bot && !ctx.leases.hasAccess(ctx.sessionId, [server.id], 'exec', { confirmed })
  const direct = gateFor(ctx.sessionInfo.tier, 'ssh.access') === 'allow'
  if (needsForwardLease && !direct) {
    return ctx.failed(
      `No active "exec" SSH lease for "${server.alias}". Call ssh_request_access with level "exec" first.`,
    )
  }

  // Enforce loopback-only remote targets to prevent internal network pivoting.
  if (!remoteHost) {
    auditRecord(ctx, server, {
      action: 'blocked',
      summary: `Blocked non-loopback SSH port forward target (${rawRemoteHost}:${remotePort})`,
      approvedByDevice: 'Policy gate',
      ok: false,
    })
    return ctx.failed(
      `Refused to forward non-loopback remoteHost "${rawRemoteHost}". Only remote loopback addresses (127.0.0.1, ::1, localhost) are allowed to prevent internal network pivoting.`,
      { code: 'non_loopback', server: server.alias, remoteHost: rawRemoteHost },
    )
  }

  if (localPortError) {
    return ctx.failed(localPortError, { code: 'invalid_port' })
  }

  const generation = ctx.disconnects()
  const trusted = await ctx.pool.isServerHostTrusted(server)
  if (generation !== ctx.disconnects()) return ctx.turnedOff()
  if (!trusted) {
    ctx.deps.recordAlert(ctx.sessionId, {
      alertKind: 'unverified_host',
      serverId: server.id,
      alias: server.alias,
      endpoint: ctx.formatEndpoint(server),
    })
    return ctx.failed(
      `Server "${server.alias}" has no trusted host fingerprint. Verify it in Settings › SSH Servers first.`,
      { status: 'unverified_host', server: server.alias },
    )
  }

  const openForward = async (): Promise<{
    result: CallToolResult
    forward?: SshPortForward
    error?: string
  }> => {
    try {
      const open = async () => {
        const started = await ctx.portForwards.start({
          sessionId: ctx.sessionId,
          serverId: server.id,
          serverAlias: server.alias,
          remoteHost,
          remotePort,
          ...(rawLocalPort !== undefined ? { localPort: rawLocalPort } : {}),
          acquireLease: () =>
            ctx.pool.acquireForForward({
              sessionId: ctx.sessionId,
              server,
              allServers: ctx.snap.routes,
              credentials: ctx.snap.credentials,
              secrets: ctx.deps.secrets() as SshSecretsPush,
              signIn: ctx.deps.signIn?.(ctx.sessionId),
            }),
        })
        if (!started.reused) ctx.botAccess.keepForward(ctx.snap.turn, started.forward)
        return started
      }
      const { forward, reused } = await ctx.botAccess.run(
        ctx.snap.turn,
        server,
        ctx.snap.routes,
        'exec',
        open,
      )
      auditRecord(ctx, server, {
        action: 'port_forward',
        summary: `${reused ? 'Reused' : 'Started'} port forward ${forward.id}: ${forward.remoteHost}:${forward.remotePort} -> 127.0.0.1:${forward.localPort}`,
        ok: true,
      })
      const verb = reused ? 'Reusing active SSH port forward' : 'Forwarded'
      return {
        forward,
        result: ctx.reply(
          `${verb} ${server.alias} ${forward.remoteHost}:${forward.remotePort} -> ${forward.previewUrl} (id: ${forward.id}). Open ${forward.previewUrl} with browser_navigate or close with ssh_stop_forward.`,
          { ...forward, reused },
        ),
      }
    } catch (error) {
      const result =
        error instanceof SshPortForwardPolicyError
          ? ctx.failed(error.message, { code: error.code })
          : ctx.handleConnectionError(error, ctx.sessionId, ctx.sessionInfo.agentName)
      return { result, error: error instanceof Error ? error.message : String(error) }
    }
  }

  if (policy.decision === 'allow') {
    if (needsForwardLease && direct) ctx.grantExecLease(server)
    return (await openForward()).result
  }

  const draft = buildSshForwardAskDraft({
    server,
    targets: ctx.toEntryTargets([server], ctx.snap.routes),
    remoteHost,
    remotePort,
    localPort: rawLocalPort,
    hasProduction: policy.hasProduction,
  })
  return ctx.runSegmentedJob(
    {
      key: `forward:${ctx.sessionId}:${server.id}:${remoteHost}:${remotePort}:${rawLocalPort ?? 'auto'}`,
      sessionId: ctx.sessionId,
      kindLabel: 'SSH port forward approval',
      summaryLabel: `SSH port forward on ${server.alias} (${remoteHost}:${remotePort})`,
      servers: [server.alias],
    },
    async (setStage) => {
      const asked = ctx.deps.askExec(ctx.sessionId, draft)
      if (!asked) return ctx.failed('This session cannot display an SSH execution approval card.')

      const answer = await ctx.answerOf(
        ctx.botAccess.waitFor(ctx.snap.turn, asked.entryId, [server], asked.answer),
      )
      if (answer.decision !== 'run') {
        const kind =
          answer.decision === 'expired'
            ? 'expired'
            : answer.decision === 'ended'
              ? 'ended'
              : 'denied'
        ctx.deps.updateExec(ctx.sessionId, asked.entryId, {
          phase: 'settled',
          outcome: { kind },
          device: answer.device,
        })
        return ctx.failed(
          kind === 'expired'
            ? 'SSH port forward approval timed out.'
            : kind === 'ended'
              ? 'SSH port forward approval ended before confirmation.'
              : 'User denied the SSH port forward.',
          { status: kind, forwarded: false },
        )
      }

      const startedAt = Date.now()
      setStage('running', { startedRunningAt: startedAt })
      const opened = await openForward()
      const durationMs = Date.now() - startedAt
      const outcome: SshExecOutcome = opened.forward
        ? {
            kind: 'done',
            nodes: [
              {
                serverId: server.id,
                alias: server.alias,
                status: 'ok',
                exitCode: 0,
                durationMs,
                stdout: `${opened.forward.remoteHost}:${opened.forward.remotePort} -> ${opened.forward.previewUrl} (id: ${opened.forward.id})`,
              },
            ],
            durationMs,
          }
        : {
            kind: 'done',
            nodes: [
              {
                serverId: server.id,
                alias: server.alias,
                status: 'failed',
                exitCode: null,
                durationMs,
                error: opened.error ?? 'SSH port forward failed.',
              },
            ],
            durationMs,
          }
      ctx.deps.updateExec(ctx.sessionId, asked.entryId, {
        phase: 'settled',
        outcome,
        device: answer.device as FromDevice | undefined,
      })
      return opened.result
    },
  )
}
