// An account's plan limits are its own, wherever it is signed in: each host reads them for its
// agents, and every view shows the newest of those readings.

import type {
  AgentAccount,
  AgentStatus,
  PlanLimit,
  PlanResets,
  ResetsError,
} from '@shared/agent-host'
import { isNonSubscriptionAccount, planAccountKey } from '@shared/plan-limits'
import { tightestLimit } from '@shared/session-groups'
import type { AgentId } from '@shared/thread'

/** What picking an account's newest plan limit reading inspects on each agent. */
export type PlanReadingAgent = Pick<AgentStatus, 'harnessId' | 'account' | 'limits'>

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

/** 泛称套餐标签（如 `auth status` 未读取到具体档位时的占位名称），合并时应让位于更具体的套餐名。 */
const GENERIC_PLAN_LABELS = new Set(['claude', 'chatgpt', 'google', 'codex', 'antigravity'])

/** 评估套餐展示标签的完整度：具体套餐名 > 泛称 > 空字符串。 */
export function planLabelSpecificity(label: string | null | undefined): number {
  const trimmed = label?.trim() ?? ''
  if (!trimmed) return 0
  return GENERIC_PLAN_LABELS.has(trimmed.toLowerCase()) ? 1 : 2
}

/** 合并同一订阅账号来自不同 Profile/主机的账号元数据，择优保留最完整的邮箱、套餐名、倍率与身份字段。 */
export function mergeSubscriptionAccount(
  current: AgentAccount | null,
  candidate: AgentAccount | null,
): AgentAccount | null {
  if (!current) return candidate
  if (!candidate) return current
  if (current.kind !== 'account' && candidate.kind === 'account') return candidate
  if (current.kind !== 'account' || candidate.kind !== 'account') return current
  const pickCandidateLabel =
    planLabelSpecificity(candidate.label) > planLabelSpecificity(current.label)
  const label = pickCandidateLabel ? candidate.label : current.label
  const email = current.email?.trim() ? current.email : candidate.email
  const tier = current.tier?.trim() ? current.tier : candidate.tier
  const accountId = current.accountId?.trim() ? current.accountId : candidate.accountId
  const orgId = current.orgId?.trim() ? current.orgId : candidate.orgId
  const signInEnds =
    current.signInEnds !== undefined && candidate.signInEnds !== undefined
      ? Math.max(current.signInEnds, candidate.signInEnds)
      : (current.signInEnds ?? candidate.signInEnds)
  return {
    kind: 'account',
    label,
    email,
    ...(tier ? { tier } : {}),
    ...(accountId ? { accountId } : {}),
    ...(orgId ? { orgId } : {}),
    ...(signInEnds !== undefined ? { signInEnds } : {}),
  }
}

/**
 * 订阅账号在所有主机与多 Profile 间的唯一合并键。
 * 复用共享层的稳定键（不含易变的 label/tier），非订阅或缺少稳定身份时返回 null。
 */
export function accountKey(agent: Pick<AgentStatus, 'harnessId' | 'account'>): string | null {
  return planAccountKey(agent)
}

/** An account's newest reading, kept whole. */
export interface PlanReading {
  hostId: string | null
  limits: PlanLimit[]
  readAt: number
}

/**
 * The newest reading of each account on any of `hosts`. Limits belong to the account, so one
 * signed in on several computers shows one reading everywhere; windows of two readings are never
 * mixed, so a window only an older one has does not come back.
 */
export function newestReadings(hosts: readonly HostPlanList[]): Map<string, PlanReading> {
  const readings = new Map<string, PlanReading>()
  for (const { hostId, agents } of hosts) {
    for (const agent of agents) {
      const key = accountKey(agent)
      const readAt = readAtOf(agent.limits)
      if (key === null || readAt === null) continue
      const kept = readings.get(key)
      if (kept && kept.readAt >= readAt) continue
      readings.set(key, { hostId, limits: agent.limits, readAt })
    }
  }
  return readings
}

/** The agent's limits as last read of its account on any host; its own when its account cannot be told. */
export function newestLimits(
  readings: ReadonlyMap<string, PlanReading>,
  agent: PlanReadingAgent,
): PlanLimit[] {
  const key = accountKey(agent)
  return (key === null ? undefined : readings.get(key)?.limits) ?? agent.limits
}

/** A key for what is one computer's own, such as an agent whose account cannot be told. */
export const ownKey = (hostId: string | null, id: string): string => `${hostId ?? ''}/${id}`

/** The key of an account's card or read, the same on every computer. */
export const accountCardKey = (account: string): string => `account:${account}`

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
  /** The agent's name, or the account's email when its agents go by different names. */
  name: string
  /**
   * True when multiple shown hosts report unidentified entries for the same harness and a compact
   * surface focused onto this host's entry.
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
  for (const { hostId, agents } of hosts) {
    for (const agent of agents) {
      const account = accountKey(agent)
      const key = account === null ? ownKey(hostId, agent.id) : accountCardKey(account)
      names.set(key, (names.get(key) ?? new Set()).add(agent.name))
      const same = found.find((other) => other.key === key)
      if (same) {
        if (!same.hostIds.includes(hostId)) same.hostIds.push(hostId)
        same.resets = newerResets(same.resets, resetsOf(agent, hostId))
        // 同账号合并时择优补全账号元数据与余额，避免先扫到的不完整 Profile 覆盖掉完整档位。
        const mergedAccount = mergeSubscriptionAccount(same.agent.account, agent.account)
        const mergedBalances =
          (same.agent.balances?.length ?? 0) > 0 ? same.agent.balances : agent.balances
        if (mergedAccount !== same.agent.account || mergedBalances !== same.agent.balances) {
          same.agent = {
            ...same.agent,
            account: mergedAccount,
            ...(mergedBalances ? { balances: mergedBalances } : {}),
          }
        }
        continue
      }
      found.push({
        key,
        hostId,
        hostIds: [hostId],
        agent,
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
  // 多个不同账号若展示名称相同（如两张都叫 Claude Code），有邮箱的自动切为邮箱消歧。
  const nameCounts = new Map<string, number>()
  for (const entry of found) {
    const normalized = entry.name.trim().toLowerCase()
    nameCounts.set(normalized, (nameCounts.get(normalized) ?? 0) + 1)
  }
  for (const entry of found) {
    const email = entry.agent.account?.email?.trim()
    if (email && (nameCounts.get(entry.name.trim().toLowerCase()) ?? 0) > 1) {
      entry.name = email
    }
  }
  return found
}

/**
 * Focuses unidentified multi-host entries for compact surfaces (such as the sidebar ring, popover,
 * and tightest-limit hint) when showing several hosts side by side.
 *
 * Identified accounts (`accountKey !== null`) remain merged across hosts as-is. For any harness
 * whose unidentified (`accountKey === null`) entries appear on multiple hosts, keeps only the
 * entries of one host—`activeHostId` when present, else this computer (`null`) when present, else
 * the host with the newest limit reading (earliest in order on a tie)—and marks them `hostScoped`.
 * Never merges or guesses account identity across hosts.
 */
export function focusUnidentifiedAccounts(
  accounts: readonly AccountAgent[],
  activeHostId: string | null | undefined,
): AccountAgent[] {
  const groups = new Map<string, AccountAgent[]>()
  for (const entry of accounts) {
    if (accountKey(entry.agent) !== null) continue
    const list = groups.get(entry.agent.harnessId)
    if (list) list.push(entry)
    else groups.set(entry.agent.harnessId, [entry])
  }
  const focusedHost = new Map<string, string | null>()
  for (const [harnessId, entries] of groups) {
    const hosts: (string | null)[] = []
    for (const entry of entries) {
      if (!hosts.includes(entry.hostId)) hosts.push(entry.hostId)
    }
    if (hosts.length <= 1) continue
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
  if (focusedHost.size === 0) return [...accounts]
  const out: AccountAgent[] = []
  for (const entry of accounts) {
    if (accountKey(entry.agent) !== null) {
      out.push(entry)
      continue
    }
    const target = focusedHost.get(entry.agent.harnessId)
    if (target === undefined) {
      out.push(entry)
    } else if (entry.hostId === target) {
      out.push({ ...entry, hostScoped: true })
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
  const withLimits = accounts.filter((account) => {
    const limit = tightestLimit(account.limits, now)
    return limit !== null && limit.usedPercent !== null
  })
  const focused = focusUnidentifiedAccounts(withLimits, activeHostId)
  let best: { account: AccountAgent; limit: PlanLimit } | null = null
  for (const account of focused) {
    const limit = tightestLimit(account.limits, now)
    if (!limit || limit.usedPercent === null) continue
    const rank = (l: PlanLimit) => (l.state === 'reached' ? 1000 : 0) + (l.usedPercent ?? 0)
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
 * that runs before one only installed; an OpenCode agent's providers and any other agent with
 * limits on their own computer. `reachable` says which computers answer now.
 */
export function limitWays(
  hosts: readonly HostAgentList[],
  reachable: (hostId: string | null) => boolean,
): Map<string, LimitWay[]> {
  const ways = new Map<string, (LimitWay & { running: boolean })[]>()
  for (const { hostId, agents } of hosts) {
    if (!reachable(hostId)) continue
    for (const agent of agents) {
      if (agent.disabled || agent.registered === false) continue
      const running = agent.state === 'ready'
      const account = accountKey(agent)
      if (agent.providers !== undefined) {
        ways.set(ownKey(hostId, agent.id), [{ hostId, agentId: agent.id, running }])
        continue
      }
      // One that is not started is read too, or its card would keep an old reading.
      if (!running && agent.state !== 'available') continue
      // 明确走非订阅路径或默认静态第三方服务商且无已读限额时，无需发起官方套餐轮询。
      if (
        agent.limits.length === 0 &&
        (isNonSubscriptionAccount(agent.account) ||
          (agent.usesCustomProvider === true && agent.account?.kind !== 'account'))
      ) {
        continue
      }
      if (agent.limits.length === 0 && !agent.capabilities.reports) continue
      if (account === null) {
        ways.set(ownKey(hostId, agent.id), [{ hostId, agentId: agent.id, running }])
        continue
      }
      const key = accountCardKey(account)
      ways.set(key, [...(ways.get(key) ?? []), { hostId, agentId: agent.id, running }])
    }
  }
  return new Map(
    [...ways].map(([key, list]) => [
      key,
      [...list.filter((way) => way.running), ...list.filter((way) => !way.running)].map(
        ({ hostId, agentId }) => ({ hostId, agentId }),
      ),
    ]),
  )
}
