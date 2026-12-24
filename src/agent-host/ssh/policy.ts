// Session-scoped SSH access lease store and execution policy gate.
// Enforces zero default access, frozen group snapshots, production & high-risk confirmation gates,
// and automatic teardown on expiry or manual revocation.

import { randomUUID } from 'node:crypto'
import {
  SSH_CANARY_THRESHOLD,
  type HighRiskMatch,
  type ManagedSshServer,
  type SshAccessLease,
  type SshAccessLevel,
  type SshLeaseDurationMinutes,
  type SshServerTier,
} from '@shared/ssh-vault'
import { gateFor, type AccessTier } from '../permission-gates'
import { detectHighRiskSshCommand } from './command-risk'

/** Simplified permission bucket mapped from the active session's harness mode. */
export type SshSessionMode = 'full_access' | 'auto' | 'ask' | 'plan' | 'unknown'

export interface SshExecPolicyDecision {
  decision: 'allow' | 'ask' | 'deny'
  reason?: string
  hasProduction: boolean
  highRiskMatches: HighRiskMatch[]
  defaultCanary: boolean
}

/**
 * Evaluates whether `ssh_exec` may proceed directly, requires an approval card, or is hard-denied.
 * Kettu's shared gate decides first: Full access allows every command (production servers,
 * high-risk commands, large batches and full-access routines included); Auto allows ordinary
 * commands on non-production servers, any number at once, and asks for high-risk commands and
 * production servers. Below Auto, `mode` keeps the rules that follow.
 */
export function evaluateSshExecPolicy(options: {
  mode: SshSessionMode
  tier: AccessTier
  unattended: boolean
  servers: readonly ManagedSshServer[]
  command: string
  /** The folder it runs in; the user's home without one. */
  cwd?: string
}): SshExecPolicyDecision {
  const hasProduction = options.servers.some((s) => s.tier === 'production')
  const highRiskMatches = detectHighRiskSshCommand(options.command, options.cwd)
  const defaultCanary = options.servers.length > SSH_CANARY_THRESHOLD

  if (options.mode === 'plan') {
    return {
      decision: 'deny',
      reason:
        'Cannot execute SSH commands in Plan or Read-only mode. Switch to an execution mode first.',
      hasProduction,
      highRiskMatches,
      defaultCanary,
    }
  }
  const gate = gateFor(
    options.tier,
    hasProduction || highRiskMatches.length > 0 ? 'ssh.exec.risky' : 'ssh.exec',
  )
  if (gate === 'allow' && (options.tier === 'full' || !options.unattended)) {
    return {
      decision: 'allow',
      hasProduction,
      highRiskMatches,
      defaultCanary,
    }
  }
  if (options.unattended) {
    return {
      decision: 'deny',
      reason:
        'Unattended sessions (Routines and external Bots) cannot execute managed SSH commands in MVP.',
      hasProduction,
      highRiskMatches,
      defaultCanary,
    }
  }
  if (hasProduction) {
    return {
      decision: 'ask',
      reason: 'Production servers always require explicit confirmation before running ssh_exec.',
      hasProduction,
      highRiskMatches,
      defaultCanary,
    }
  }
  if (highRiskMatches.length > 0) {
    return {
      decision: 'ask',
      reason: 'Command matched high-risk safety rules.',
      hasProduction,
      highRiskMatches,
      defaultCanary,
    }
  }
  if (defaultCanary) {
    return {
      decision: 'ask',
      reason: `Batch commands targeting more than ${SSH_CANARY_THRESHOLD} servers require confirmation.`,
      hasProduction,
      highRiskMatches,
      defaultCanary,
    }
  }
  if (options.mode === 'ask' || options.mode === 'unknown') {
    return {
      decision: 'ask',
      reason: 'Session permission mode requires confirmation before running SSH commands.',
      hasProduction,
      highRiskMatches,
      defaultCanary,
    }
  }
  return {
    decision: 'allow',
    hasProduction,
    highRiskMatches,
    defaultCanary,
  }
}

export class SshLeaseManager {
  private readonly leases = new Map<string, SshAccessLease>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  /** Leases granted without a card. */
  private readonly unconfirmed = new Set<string>()

  constructor(
    private readonly onRevoked: (
      lease: SshAccessLease,
      reason: 'expired' | 'manual' | 'session',
    ) => void,
    private readonly onChanged?: (active: SshAccessLease[]) => void,
  ) {}

  grant(options: {
    sessionId: string
    agentName: string
    servers: readonly ManagedSshServer[]
    groupLabel?: string
    level: SshAccessLevel
    durationMinutes: SshLeaseDurationMinutes
    approvedByDevice: string
    unconfirmed?: boolean
  }): SshAccessLease {
    const now = Date.now()
    const expiresAt = options.durationMinutes > 0 ? now + options.durationMinutes * 60_000 : null
    const tier: SshServerTier = options.servers.some((s) => s.tier === 'production')
      ? 'production'
      : 'standard'

    const lease: SshAccessLease = {
      id: randomUUID(),
      sessionId: options.sessionId,
      agentName: options.agentName,
      serverIds: options.servers.map((s) => s.id),
      serverAliases: options.servers.map((s) => s.alias),
      ...(options.groupLabel ? { groupLabel: options.groupLabel } : {}),
      tier,
      level: options.level,
      createdAt: now,
      expiresAt,
      approvedByDevice: options.approvedByDevice,
    }

    this.leases.set(lease.id, lease)
    if (options.unconfirmed) this.unconfirmed.add(lease.id)
    if (expiresAt !== null) {
      const timer = setTimeout(
        () => {
          this.expireLease(lease.id)
        },
        Math.max(1000, expiresAt - now),
      )
      this.timers.set(lease.id, timer)
    }
    this.emitChanged()
    return { ...lease, serverIds: [...lease.serverIds], serverAliases: [...lease.serverAliases] }
  }

  /**
   * Finds active leases covering every requested server id at or above `requiredLevel`; only those
   * the user confirmed with `confirmed`.
   */
  hasAccess(
    sessionId: string,
    serverIds: readonly string[],
    requiredLevel: SshAccessLevel,
    options?: { confirmed?: boolean },
  ): boolean {
    const now = Date.now()
    const covered = new Set<string>()
    for (const lease of this.leases.values()) {
      if (lease.sessionId !== sessionId) continue
      if (options?.confirmed && this.unconfirmed.has(lease.id)) continue
      if (lease.expiresAt !== null && lease.expiresAt <= now) continue
      if (requiredLevel === 'exec' && lease.level !== 'exec') continue
      for (const id of lease.serverIds) covered.add(id)
    }
    return serverIds.every((id) => covered.has(id))
  }

  /** Returns the active lease for a given session and server id, preferring `exec` over `read`. */
  leaseFor(sessionId: string, serverId: string): SshAccessLease | null {
    const now = Date.now()
    let best: SshAccessLease | null = null
    for (const lease of this.leases.values()) {
      if (lease.sessionId !== sessionId) continue
      if (lease.expiresAt !== null && lease.expiresAt <= now) continue
      if (!lease.serverIds.includes(serverId)) continue
      if (!best || (best.level === 'read' && lease.level === 'exec')) best = lease
    }
    return best
      ? { ...best, serverIds: [...best.serverIds], serverAliases: [...best.serverAliases] }
      : null
  }

  listActive(sessionId?: string): SshAccessLease[] {
    const now = Date.now()
    const out: SshAccessLease[] = []
    for (const lease of this.leases.values()) {
      if (lease.expiresAt !== null && lease.expiresAt <= now) continue
      if (sessionId && lease.sessionId !== sessionId) continue
      out.push({
        ...lease,
        serverIds: [...lease.serverIds],
        serverAliases: [...lease.serverAliases],
      })
    }
    return out
  }

  revoke(leaseId: string): SshAccessLease | null {
    const lease = this.leases.get(leaseId)
    if (!lease) return null
    this.remove(leaseId)
    this.onRevoked(lease, 'manual')
    this.emitChanged()
    return lease
  }

  revokeSession(sessionId: string): SshAccessLease[] {
    const removed: SshAccessLease[] = []
    for (const [id, lease] of [...this.leases.entries()]) {
      if (lease.sessionId === sessionId) {
        this.remove(id)
        this.onRevoked(lease, 'session')
        removed.push(lease)
      }
    }
    if (removed.length > 0) this.emitChanged()
    return removed
  }

  revokeAll(): SshAccessLease[] {
    const removed: SshAccessLease[] = []
    for (const [id, lease] of [...this.leases.entries()]) {
      this.remove(id)
      this.onRevoked(lease, 'manual')
      removed.push(lease)
    }
    if (removed.length > 0) this.emitChanged()
    return removed
  }

  private expireLease(leaseId: string): void {
    const lease = this.leases.get(leaseId)
    if (!lease) return
    this.remove(leaseId)
    this.onRevoked(lease, 'expired')
    this.emitChanged()
  }

  private remove(leaseId: string): void {
    this.leases.delete(leaseId)
    this.unconfirmed.delete(leaseId)
    const timer = this.timers.get(leaseId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(leaseId)
    }
  }

  private emitChanged(): void {
    this.onChanged?.(this.listActive())
  }
}
