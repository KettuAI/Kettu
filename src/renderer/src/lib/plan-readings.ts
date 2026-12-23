// An account's plan limits are its own, wherever it is signed in: each host reads them for its
// agents, and every view shows the newest of those readings.

import { readsOwnBalance } from '@shared/account-balances'
import type {
  AgentProvider,
  AgentStatus,
  PlanLimit,
  PlanResets,
  ResetsError,
} from '@shared/agent-host'
import {
  planAccountCardKey,
  planAccountKey,
  planAccountKeys,
  planOwnKey,
  workspaceNames,
  workspaceUsageKey,
} from '@shared/plan-accounts'
import { isLimitExhausted, summarizeAgentPlanLimits } from '@shared/plan-limits'
import type { AgentId } from '@shared/thread'
import { planTier } from '@renderer/lib/plan-tier'

/** What picking an account's newest plan limit reading inspects on each agent. */
export type PlanReadingAgent = Pick<
  AgentStatus,
  'harnessId' | 'account' | 'limits' | 'officialDisabled'
> &
  Partial<Pick<AgentStatus, 'providers'>>

/** A computer's agents, null being this computer. */
export interface HostAgentList {
  hostId: string | null
  agents: readonly AgentStatus[]
}

/** One host's agents for picking each account's newest reading, null being this computer. */
export interface HostPlanList {
  hostId: string | null
  agents: readonly PlanReadingAgent[]
}

/** When the limits were read, the latest window's; null while there are none. */
export const readAtOf = (limits: readonly PlanLimit[]): number | null =>
  limits.length > 0 ? Math.max(...limits.map((limit) => limit.observedAt)) : null

/**
 * What tells one subscription account on any computer: the harness with the vendor's id for the
 * account, else with the email, the plan and its tier. Null when the agent signs in some other way
 * or reports neither, so its account cannot be told.
 */
export function accountKey(agent: Pick<AgentStatus, 'harnessId' | 'account'>): string | null {
  return planAccountKey(agent)
}

/** An account's newest reading, kept whole. */
export interface PlanReading {
  hostId: string | null
  limits: PlanLimit[]
  readAt: number
  /** The provider's usage it is of, for an OpenCode workspace's. */
  usage?: NonNullable<AgentProvider['usage']>
}

/**
 * The newest reading of each account on any of `hosts`. Limits belong to the account, so one
 * signed in on several computers shows one reading everywhere; windows of two readings are never
 * mixed, so a window only an older one has does not come back. A reading is found by each key its
 * account goes by on `hosts`, and an OpenCode workspace's by its `workspaceUsageKey`.
 */
export function newestReadings(hosts: readonly HostPlanList[]): Map<string, PlanReading> {
  const readings = new Map<string, PlanReading>()
  const keys = planAccountKeys(hosts.flatMap(({ agents }) => agents))
  for (const { hostId, agents } of hosts) {
    for (const agent of agents) {
      if (agent.officialDisabled === true) continue
      for (const provider of agent.providers ?? []) {
        const workspace = workspaceUsageKey(provider)
        const usage = provider.usage
        const at = readAtOf(usage?.limits ?? [])
        if (workspace === null || !usage || at === null) continue
        const kept = readings.get(workspace)
        // Of two readings of one time, the one whose computer has not failed since.
        const fresher =
          !kept ||
          at > kept.readAt ||
          (at === kept.readAt && kept.usage?.state === 'error' && usage.state !== 'error')
        if (fresher) readings.set(workspace, { hostId, limits: usage.limits, readAt: at, usage })
      }
      const key = keys.of(agent)
      const readAt = readAtOf(agent.limits)
      if (key === null || readAt === null) continue
      const kept = readings.get(key)
      if (kept && kept.readAt >= readAt) continue
      readings.set(key, { hostId, limits: agent.limits, readAt })
    }
  }
  for (const [key, reading] of [...readings]) {
    for (const alias of keys.aliases(key)) readings.set(alias, reading)
  }
  return readings
}

/** The agent's limits as last read of its account on any host; its own when its account cannot be told. */
export function newestLimits(
  readings: ReadonlyMap<string, PlanReading>,
  agent: PlanReadingAgent,
): PlanLimit[] {
  if (agent.officialDisabled === true) return []
  const key = accountKey(agent)
  return (key === null ? undefined : readings.get(key)?.limits) ?? agent.limits
}

/** An OpenCode agent's providers, each with its workspace's usage as last read on any host. */
export function newestProviders(
  readings: ReadonlyMap<string, PlanReading>,
  agent: Pick<AgentStatus, 'providers'>,
): AgentProvider[] {
  return (agent.providers ?? []).map((provider) => {
    const key = workspaceUsageKey(provider)
    const usage = key === null ? undefined : readings.get(key)?.usage
    return usage && usage !== provider.usage ? { ...provider, usage } : provider
  })
}

/** A key for what is one computer's own, such as an agent whose account cannot be told. */
export const ownKey = planOwnKey

/** The key of an account's card or read, the same on every computer. */
export const accountCardKey = planAccountCardKey

/** The reset credits an account holds, as last read on any of its computers. */
export interface CardResets {
  /** How many it holds; 0 when only why they could not be read is known. */
  count: number
  /** Each credit, the soonest to run out first; null while the expiries are unknown. */
  each: NonNullable<PlanResets['each']> | null
  error: ResetsError | null
  observedAt: number
  /** The computer and agent that read them, which one is spent through. */
  hostId: string | null
  agentId: AgentId
}

/** What an agent read of its account's reset credits; null when it holds and reports none. */
export function resetsOf(agent: AgentStatus, hostId: string | null): CardResets | null {
  if (agent.officialDisabled === true) return null
  const held = agent.resets && agent.resets.count > 0 ? agent.resets : null
  if (!held && !agent.resetsError) return null
  return {
    count: held?.count ?? 0,
    each: held?.each ?? null,
    error: agent.resetsError ?? null,
    observedAt: held?.observedAt ?? 0,
    hostId,
    agentId: agent.id,
  }
}

/** The later reading of two, since the credits are the account's wherever it is signed in. */
export const newerResets = (a: CardResets | null, b: CardResets | null): CardResets | null =>
  a && b ? (b.observedAt > a.observedAt ? b : a) : (a ?? b)

/** An agent standing for its account among the hosts shown, with the account's newest limits. */
export interface AccountAgent {
  key: string
  hostId: string | null
  /** Every host shown that it is on, in order. */
  hostIds: (string | null)[]
  agent: AgentStatus
  limits: PlanLimit[]
  /** The account's reset credits at their newest reading; null when it holds none. */
  resets: CardResets | null
  /**
   * The agent's name, or the account's email when its agents go by different names, followed by the
   * plan when that email has another workspace here.
   */
  name: string
  /**
   * True when compact surfaces should display this entry's source computer: either because
   * unidentified entries for the same harness spanned multiple hosts and focused onto this host,
   * or because an unidentified entry appears alongside another host's card for the same harness.
   */
  hostScoped?: boolean
}

/**
 * The agents of `hosts` by account: one signed in on several computers or agents once, the first
 * in order, with its newest reading in `readings`; an agent whose account cannot be told, as itself.
 */
export function accountAgents(
  hosts: readonly HostAgentList[],
  readings: ReadonlyMap<string, PlanReading>,
): AccountAgent[] {
  const found: AccountAgent[] = []
  const names = new Map<string, Set<string>>()
  const keys = planAccountKeys(hosts.flatMap(({ agents }) => agents))
  for (const { hostId, agents } of hosts) {
    for (const agent of agents) {
      if (agent.officialDisabled === true) continue
      const account = keys.of(agent)
      const key = account === null ? ownKey(hostId, agent.id) : accountCardKey(account)
      names.set(key, (names.get(key) ?? new Set()).add(agent.name))
      const same = found.find((other) => other.key === key)
      if (same) {
        if (!same.hostIds.includes(hostId)) same.hostIds.push(hostId)
        same.resets = newerResets(same.resets, resetsOf(agent, hostId))
        continue
      }
      found.push({
        key,
        hostId,
        hostIds: [hostId],
        agent: agent.providers ? { ...agent, providers: newestProviders(readings, agent) } : agent,
        limits: newestLimits(readings, agent),
        resets: resetsOf(agent, hostId),
        name: agent.name,
      })
    }
  }
  for (const entry of found) {
    const email = entry.agent.account?.email?.trim()
    if (email && names.get(entry.key)!.size > 1) entry.name = email
  }
  const workspaces = workspaceNames(
    found.map(({ key, name, agent }) => ({
      key,
      name,
      harnessId: agent.harnessId,
      account: agent.account,
      plan: planTier(agent.account),
    })),
  )
  for (const entry of found) entry.name = workspaces.get(entry.key) ?? entry.name
  return found
}

/**
 * Focuses unidentified multi-host entries for compact surfaces (such as the sidebar ring, popover,
 * and tightest-limit hint) when showing several hosts side by side.
 *
 * Identified accounts (`accountKey !== null`) remain merged across hosts as-is. For any harness
 * whose unidentified (`accountKey === null`) entries appear on multiple hosts, keeps only the
 * entries of one host (`activeHostId` when present, else this computer `null` when present, else
 * the host with the newest limit reading, earliest in order on a tie) and marks them `hostScoped`.
 * When an unidentified entry only exists on one host but another shown host also reports a card
 * for the same harness, keeps it and marks it `hostScoped` so its source computer is shown.
 * Never merges or guesses account identity across hosts.
 */
export function focusUnidentifiedAccounts(
  accounts: readonly AccountAgent[],
  activeHostId: string | null | undefined,
): AccountAgent[] {
  const hostsByHarness = new Map<string, Set<string | null>>()
  const groups = new Map<string, AccountAgent[]>()
  for (const entry of accounts) {
    let harnessHosts = hostsByHarness.get(entry.agent.harnessId)
    if (!harnessHosts) {
      harnessHosts = new Set()
      hostsByHarness.set(entry.agent.harnessId, harnessHosts)
    }
    for (const hostId of entry.hostIds) harnessHosts.add(hostId)
    if (accountKey(entry.agent) !== null) continue
    const list = groups.get(entry.agent.harnessId)
    if (list) list.push(entry)
    else groups.set(entry.agent.harnessId, [entry])
  }
  const focusedHost = new Map<string, string | null>()
  const multiHostUnidentified = new Set<string>()
  for (const [harnessId, entries] of groups) {
    const hosts: (string | null)[] = []
    for (const entry of entries) {
      if (!hosts.includes(entry.hostId)) hosts.push(entry.hostId)
    }
    if (hosts.length <= 1) {
      if ((hostsByHarness.get(harnessId)?.size ?? 0) > 1) {
        multiHostUnidentified.add(harnessId)
      }
      continue
    }
    let chosen: string | null
    if (activeHostId !== undefined && hosts.includes(activeHostId)) {
      chosen = activeHostId
    } else if (hosts.includes(null)) {
      chosen = null
    } else {
      chosen = hosts[0]!
      let newest = -1
      for (const hostId of hosts) {
        const readAt = entries
          .filter((entry) => entry.hostId === hostId)
          .reduce((best, entry) => Math.max(best, readAtOf(entry.limits) ?? -1), -1)
        if (readAt > newest) {
          newest = readAt
          chosen = hostId
        }
      }
    }
    focusedHost.set(harnessId, chosen)
  }
  if (focusedHost.size === 0 && multiHostUnidentified.size === 0) return [...accounts]
  const out: AccountAgent[] = []
  for (const entry of accounts) {
    if (accountKey(entry.agent) !== null) {
      out.push(entry)
      continue
    }
    const target = focusedHost.get(entry.agent.harnessId)
    if (target !== undefined) {
      if (entry.hostId === target) {
        out.push({ ...entry, hostScoped: true })
      }
    } else if (multiHostUnidentified.has(entry.agent.harnessId)) {
      out.push({ ...entry, hostScoped: true })
    } else {
      out.push(entry)
    }
  }
  return out
}

/**
 * Picks the tightest limit across accounts (a reached window first, then the highest percentage),
 * first focusing unidentified multi-host harnesses onto `activeHostId` (or fallback) so an
 * inactive host's unnamed card does not override the ambient sidebar hint.
 */
export function tightestAccountOf(
  accounts: readonly AccountAgent[],
  now: number,
  activeHostId: string | null | undefined,
): { account: AccountAgent; limit: PlanLimit } | null {
  const summaryOf = (account: AccountAgent): PlanLimit | null =>
    summarizeAgentPlanLimits(account.limits, {
      harnessId: account.agent.harnessId,
      now,
    }).primary
  const withLimits = accounts.filter((account) => {
    const limit = summaryOf(account)
    return limit !== null && limit.usedPercent !== null
  })
  const focused = focusUnidentifiedAccounts(withLimits, activeHostId)
  let best: { account: AccountAgent; limit: PlanLimit } | null = null
  for (const account of focused) {
    const limit = summaryOf(account)
    if (!limit || limit.usedPercent === null) continue
    const rank = (l: PlanLimit) =>
      (isLimitExhausted(l, now) ? 1000 : 0) + (l.extraUsage ? 0 : (l.usedPercent ?? 0))
    if (!best || rank(limit) > rank(best.limit)) best = { account, limit }
  }
  return best
}

/** A computer's agent a refresh can read a card's limits through. */
export interface LimitWay {
  hostId: string | null
  agentId: AgentId
}

/**
 * What a refresh reads, by card key: an account once, through its computers in turn, an agent
 * that runs before one only installed; an OpenCode agent's providers on their own computer, or
 * while that is away on another with one of their workspaces; and any other agent with limits on
 * its own. `reachable` says which computers answer now. `force`, for a
 * refresh the user asked for, also reads accounts whose administrator manages their usage, since
 * one may have opened its numbers since.
 */
export function limitWays(
  hosts: readonly HostAgentList[],
  reachable: (hostId: string | null) => boolean,
  options?: { force?: boolean },
): Map<string, LimitWay[]> {
  const ways = new Map<string, (LimitWay & { running: boolean })[]>()
  const keys = planAccountKeys(hosts.flatMap(({ agents }) => agents))
  for (const { hostId, agents } of hosts) {
    if (!reachable(hostId)) continue
    for (const agent of agents) {
      if (agent.disabled || agent.registered === false || agent.officialDisabled === true) continue
      const running = agent.state === 'ready'
      const account = keys.of(agent)
      if (agent.providers !== undefined) {
        if (!running && agent.state !== 'available') continue
        ways.set(ownKey(hostId, agent.id), [{ hostId, agentId: agent.id, running }])
        continue
      }
      // One that is not started is read too, or its card would keep an old reading.
      if (!running && agent.state !== 'available') continue
      const asked = options?.force === true && agent.limitsReason === 'administrator-managed'
      if (
        agent.limits.length === 0 &&
        !agent.capabilities.reports &&
        !asked &&
        !readsOwnBalance(agent)
      ) {
        continue
      }
      if (account === null) {
        ways.set(ownKey(hostId, agent.id), [{ hostId, agentId: agent.id, running }])
        continue
      }
      const key = accountCardKey(account)
      ways.set(key, [...(ways.get(key) ?? []), { hostId, agentId: agent.id, running }])
    }
  }
  addWorkspaceWays(hosts, ways)
  const accountOf = new Map(
    hosts.flatMap(({ agents }) =>
      agents.flatMap((agent) => {
        const account = keys.of(agent)
        return account === null ? [] : [[accountCardKey(account), account] as const]
      }),
    ),
  )
  // A card of fewer computers than `hosts` may go by one of the account's other keys.
  return new Map(
    [...ways].flatMap(([key, list]) => {
      const ordered = [
        ...list.filter((way) => way.running),
        ...list.filter((way) => !way.running),
      ].map(({ hostId, agentId }) => ({ hostId, agentId }))
      const account = accountOf.get(key)
      const aliases = account === undefined ? [] : keys.aliases(account).map(accountCardKey)
      return [key, ...aliases].map((each) => [each, ordered] as const)
    }),
  )
}

/** For an OpenCode agent that cannot be read, the ways to the others on one of its workspaces. */
function addWorkspaceWays(
  hosts: readonly HostAgentList[],
  ways: Map<string, (LimitWay & { running: boolean })[]>,
): void {
  const listed = hosts.flatMap(({ hostId, agents }) =>
    agents.flatMap((agent) => {
      if (agent.disabled || agent.registered === false || agent.officialDisabled === true) return []
      const workspaces = (agent.providers ?? []).flatMap((p) => workspaceUsageKey(p) ?? [])
      const key = ownKey(hostId, agent.id)
      return workspaces.length > 0 ? [{ key, workspaces, own: ways.get(key) }] : []
    }),
  )
  for (const { key, workspaces, own } of listed) {
    if (own) continue
    const others = listed
      .filter((other) => other.workspaces.some((workspace) => workspaces.includes(workspace)))
      .flatMap((other) => other.own ?? [])
    if (others.length > 0) ways.set(key, others)
  }
}
