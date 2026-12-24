// Pure subscription-account merge helpers and associated-profile summaries for Plan limits.

import { accountBalances, readsOwnBalance } from './account-balances'
import type { AgentProvider, AgentStatus, PlanLimit } from './agent-host'
import type { AgentId } from './thread'

/** A configured agent profile on a host (null being this computer) associated with a plan card. */
export interface PlanAccountPlace {
  hostId: string | null
  agentId: AgentId
  agentName: string
}

/** Fields inspected when grouping configured agents by subscription account. */
export type PlanAccountAgent = Pick<
  AgentStatus,
  | 'id'
  | 'name'
  | 'harnessId'
  | 'account'
  | 'disabled'
  | 'registered'
  | 'providers'
  | 'officialDisabled'
>

/** One host's configured agents, null being this computer. */
export interface PlanAccountHostList {
  hostId: string | null
  agents: readonly PlanAccountAgent[]
}

/** One deduplicated entry shown on a merged plan-limit card's associated-profiles sub-row. */
export interface AssociatedProfileEntry {
  /** Trimmed display name of the agent profile, falling back to `agentId` when blank. */
  name: string
  /** Host display label when the card spans multiple hosts; null when all profiles share one host. */
  hostName: string | null
}

/** Associated-profile summary for a plan-limit card shared by 2 or more agent profiles. */
export interface AssociatedProfilesSummary {
  /** Distinct `(hostId, agentId)` profile count sharing this account card (always >= 2). */
  count: number
  /** True when the associated profiles span 2 or more distinct hosts. */
  crossHost: boolean
  /** Deduplicated, deterministically sorted entries ready for display. */
  entries: AssociatedProfileEntry[]
}

const PROFILE_COLLATOR = new Intl.Collator('en', { sensitivity: 'base', numeric: true })

function compareText(a: string, b: string): number {
  return PROFILE_COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)
}

function hostSlotKey(hostId: string | null): string {
  return hostId === null ? '\0local' : `remote:${hostId}`
}

function hasOpenCodeProviderCard(agent: Pick<AgentStatus, 'harnessId' | 'providers'>): boolean {
  if (agent.harnessId !== 'opencode') return false
  return (agent.providers ?? []).some(
    (provider) => (provider.usage?.limits.length ?? 0) > 0 || provider.usage?.state === 'error',
  )
}

type AccountOwner = Pick<AgentStatus, 'harnessId' | 'account'>

/** The key by the vendor's own id for the account; null when the agent's computer reports none. */
function idKey(agent: AccountOwner): string | null {
  const { harnessId, account } = agent
  if (account?.kind !== 'account' || typeof account.id !== 'string' || !account.id) return null
  return `${harnessId}\n#${account.id}`
}

/**
 * What tells one subscription account on any computer: the harness, lowercased email, trimmed
 * plan label and (except for Antigravity, where plan labels already distinguish subscriptions and
 * `tier` is optional multiplier metadata) trimmed tier. Null when the agent signs in some other
 * way or reports no email.
 */
function emailKey(agent: AccountOwner): string | null {
  const account = agent.account
  if (account?.kind !== 'account') return null
  const email = account.email?.trim().toLowerCase()
  if (!email) return null
  const tier = agent.harnessId === 'antigravity' ? '' : (account.tier?.trim() ?? '')
  return [agent.harnessId, email, account.label.trim(), tier].join('\n')
}

/**
 * An agent's account key on its own: by the vendor's id for the account when known, else by its
 * email. Null when neither is, so its account cannot be merged. Agents of several computers are
 * matched with `planAccountKeys`, since an older Kettu reports only the email.
 */
export function planAccountKey(agent: AccountOwner): string | null {
  return idKey(agent) ?? emailKey(agent)
}

/**
 * What tells one OpenCode workspace's usage on any computer: the provider with OpenCode's own id for
 * the workspace. Null when OpenCode named none, so its usage cannot be merged. Not for a card's key,
 * which is saved with the cards' order.
 */
export function workspaceUsageKey(provider: Pick<AgentProvider, 'id' | 'usage'>): string | null {
  const workspace = provider.usage?.workspace
  return workspace ? ['opencode', provider.id, `#${workspace}`].join('\n') : null
}

export interface PlanAccountKeys {
  /** The agent's account key among the agents given; null when its account cannot be told. */
  of(agent: AccountOwner): string | null
  /** The email keys that stand for the same account as `key`. */
  aliases(key: string): readonly string[]
}

/**
 * The account keys of `agents`, where one known only by email goes with the one account id its
 * email and plan are reported with. An email reported with several ids goes with none of them.
 */
export function planAccountKeys(agents: Iterable<AccountOwner>): PlanAccountKeys {
  const idsByEmail = new Map<string, Set<string>>()
  for (const agent of agents) {
    const id = idKey(agent)
    const email = id === null ? null : emailKey(agent)
    if (id === null || email === null) continue
    idsByEmail.set(email, (idsByEmail.get(email) ?? new Set()).add(id))
  }
  const idByEmail = new Map<string, string>()
  const aliases = new Map<string, string[]>()
  for (const [email, ids] of idsByEmail) {
    if (ids.size !== 1) continue
    for (const id of ids) {
      idByEmail.set(email, id)
      aliases.set(id, [...(aliases.get(id) ?? []), email])
    }
  }
  return {
    of: (agent) => {
      const key = planAccountKey(agent)
      return key === null ? null : (idByEmail.get(key) ?? key)
    },
    aliases: (key) => aliases.get(key) ?? [],
  }
}

/** Whether two agents are signed in with one email to different workspaces of it. */
export function sharesEmailAcrossWorkspaces(a: AccountOwner, b: AccountOwner): boolean {
  if (a.harnessId !== b.harnessId) return false
  if (a.account?.kind !== 'account' || b.account?.kind !== 'account') return false
  const email = a.account.email?.trim().toLowerCase()
  if (!email || email !== b.account.email?.trim().toLowerCase()) return false
  return Boolean(a.account.id && b.account.id) && a.account.id !== b.account.id
}

/** An account's entry in a list, as `workspaceNames` names it. */
export interface NamedAccount extends AccountOwner {
  key: string
  name: string
  /** The plan as the list shows it, such as "Business"; null when unknown. */
  plan: string | null
}

/**
 * The names of the entries whose email has another workspace among `entries`, by key: the plan
 * follows the name, and a number follows both where they are still alike.
 */
export function workspaceNames(entries: readonly NamedAccount[]): Map<string, string> {
  const names = new Map<string, string>()
  const byName = new Map<string, string[]>()
  for (const entry of entries) {
    if (!entries.some((other) => sharesEmailAcrossWorkspaces(entry, other))) continue
    const name = entry.plan ? `${entry.name} · ${entry.plan}` : entry.name
    names.set(entry.key, name)
    byName.set(name, [...(byName.get(name) ?? []), entry.key])
  }
  for (const [name, keys] of byName) {
    if (keys.length < 2) continue
    // By key, so each keeps its number whatever order the list is in.
    keys.sort().forEach((key, index) => names.set(key, `${name} ${index + 1}`))
  }
  return names
}

/**
 * A saved order of card keys, with the ones saved while only an email told the account moved to
 * the keys its accounts go by now. Returns `order` itself when nothing in it moves.
 */
export function currentCardOrder(
  order: readonly string[],
  agents: readonly AccountOwner[],
): readonly string[] {
  const keys = planAccountKeys(agents)
  const inUse = new Set(agents.map((agent) => keys.of(agent)))
  const moved = new Map<string, Set<string>>()
  for (const agent of agents) {
    const id = idKey(agent)
    const email = emailKey(agent)
    if (id === null || email === null || inUse.has(email)) continue
    const from = planAccountCardKey(email)
    moved.set(from, (moved.get(from) ?? new Set()).add(planAccountCardKey(id)))
  }
  if (!order.some((key) => moved.has(key))) return order
  const saved = new Set(order)
  return [
    ...new Set(
      order.flatMap((key) => {
        const to = moved.get(key)
        return to ? [...to].filter((next) => !saved.has(next)) : [key]
      }),
    ),
  ]
}

/**
 * Collects every active (registered, enabled, non-OpenCode-provider) agent profile per
 * subscription account key across `hosts`, preserving host and agent order while deduplicating
 * identical `(hostId, agentId)` instances.
 */
export function collectAccountPlaces(
  hosts: readonly PlanAccountHostList[],
): Map<string, PlanAccountPlace[]> {
  const byKey = new Map<string, PlanAccountPlace[]>()
  const seen = new Map<string, Set<string>>()
  const keys = planAccountKeys(hosts.flatMap(({ agents }) => agents))
  for (const { hostId, agents } of hosts) {
    for (const agent of agents) {
      if (agent.disabled || agent.registered === false || agent.officialDisabled === true) continue
      if (hasOpenCodeProviderCard(agent)) continue
      const key = keys.of(agent)
      if (key === null) continue
      let list = byKey.get(key)
      let seenSet = seen.get(key)
      if (!list || !seenSet) {
        list = []
        seenSet = new Set()
        byKey.set(key, list)
        seen.set(key, seenSet)
      }
      const instanceKey = `${hostSlotKey(hostId)}\0${agent.id}`
      if (seenSet.has(instanceKey)) continue
      seenSet.add(instanceKey)
      list.push({ hostId, agentId: agent.id, agentName: agent.name })
    }
  }
  return byKey
}

/**
 * Picks the card heading for an account: its email when the account's associated profiles go by
 * more than one distinct display name, otherwise `defaultName`.
 */
export function mergedAccountTitle(
  defaultName: string,
  email: string | null,
  places: readonly PlanAccountPlace[],
): string {
  const trimmedEmail = email?.trim()
  if (!trimmedEmail) return defaultName
  const names = new Set(places.map((place) => place.agentName.trim().toLowerCase()).filter(Boolean))
  return names.size > 1 ? trimmedEmail : defaultName
}

/**
 * Builds the associated-profiles summary for a plan-limit card. Returns null when fewer than 2
 * distinct `(hostId, agentId)` profiles share the card so single-profile cards stay uncluttered.
 * When 2 or more profiles share the card, entries are deduplicated and sorted deterministically,
 * with concise host labels included only when the profiles span multiple hosts.
 */
export function associatedProfilesSummary(
  places: readonly PlanAccountPlace[],
  resolveHostName?: (hostId: string | null) => string,
): AssociatedProfilesSummary | null {
  const uniquePlaces: PlanAccountPlace[] = []
  const seenInstances = new Set<string>()
  for (const place of places) {
    const instanceKey = `${hostSlotKey(place.hostId)}\0${place.agentId}`
    if (seenInstances.has(instanceKey)) continue
    seenInstances.add(instanceKey)
    uniquePlaces.push(place)
  }
  if (uniquePlaces.length < 2) return null

  const distinctHosts = new Set(uniquePlaces.map((place) => hostSlotKey(place.hostId)))
  const crossHost = distinctHosts.size > 1

  const entries: AssociatedProfileEntry[] = []
  const seenEntries = new Set<string>()
  for (const place of uniquePlaces) {
    const name = place.agentName.trim() || place.agentId
    const hostName = crossHost ? resolveHostName?.(place.hostId).trim() || null : null
    const dedupKey = `${name.toLowerCase()}\0${hostName?.toLowerCase() ?? ''}`
    if (seenEntries.has(dedupKey)) continue
    seenEntries.add(dedupKey)
    entries.push({ name, hostName })
  }

  entries.sort(
    (a, b) => compareText(a.name, b.name) || compareText(a.hostName ?? '', b.hostName ?? ''),
  )

  return {
    count: uniquePlaces.length,
    crossHost,
    entries,
  }
}

/** A computer's agent a refresh can read a card's limits through. */
export interface PlanLimitReadWay {
  hostId: string | null
  agentId: AgentId
}

/** Fields inspected when deciding which visible plan-limit cards need a refresh on the Usage page. */
export type PlanLimitReadAgent = Pick<
  AgentStatus,
  | 'id'
  | 'harnessId'
  | 'state'
  | 'disabled'
  | 'registered'
  | 'officialDisabled'
  | 'account'
  | 'limits'
  | 'balances'
  | 'providers'
> &
  Partial<Pick<AgentStatus, 'balance' | 'signIn'>> & {
    capabilities: Pick<AgentStatus['capabilities'], 'reports'>
  }

/** One host's agents as inspected by Usage page plan-limit read selection, null being this computer. */
export interface PlanLimitReadHostList {
  hostId: string | null
  agents: readonly PlanLimitReadAgent[]
}

/** Minimal newest-reading snapshot needed to check whether an account already has cached limits. */
export interface PlanLimitReadingSnapshot {
  limits: readonly PlanLimit[]
}

/** Deduplicated per-mount ledger of plan-limit reads already enqueued by the Usage page. */
export interface RequestedPlanLimitReads {
  keys: ReadonlySet<string>
  ways: ReadonlySet<string>
  entries: ReadonlyMap<string, readonly PlanLimitReadWay[]>
}

export const EMPTY_REQUESTED_PLAN_LIMITS: RequestedPlanLimitReads = {
  keys: new Set(),
  ways: new Set(),
  entries: new Map(),
}

/** A key for what is one computer's own, such as an agent whose account cannot be told. */
export const planOwnKey = (hostId: string | null, id: string): string => `${hostId ?? ''}/${id}`

/** The key of an account's card or read, the same on every computer. */
export const planAccountCardKey = (account: string): string => `account:${account}`

/**
 * Selects newly-visible plan-limit card keys to read for the current Usage page mount.
 *
 * Unlike a mount-only snapshot, this can be called reactively as `used`, `shownHosts`, `readings`,
 * or remote host reachability populate asynchronously: keys and `(hostId, agentId)` ways already
 * present in `requested` are skipped so each visible account is read at most once per mount and
 * late account-identity discovery cannot trigger a duplicate refresh.
 */
export function selectPlanLimitReads(input: {
  away: boolean
  shownHosts: readonly PlanLimitReadHostList[]
  readings: ReadonlyMap<string, PlanLimitReadingSnapshot>
  used: Readonly<Record<string, readonly AgentId[]>>
  waysByKey: ReadonlyMap<string, readonly PlanLimitReadWay[]>
  requested: RequestedPlanLimitReads
}): Map<string, readonly PlanLimitReadWay[]> {
  const selected = new Map<string, readonly PlanLimitReadWay[]>()
  if (input.away) return selected

  const targetKeys = new Set<string>()
  const keys = planAccountKeys(input.shownHosts.flatMap(({ agents }) => agents))
  for (const { hostId, agents } of input.shownHosts) {
    const usedHere = input.used[hostId ?? ''] ?? []
    for (const agent of agents) {
      if (agent.officialDisabled === true) continue
      if (
        agent.harnessId === 'opencode' &&
        agent.registered !== false &&
        !agent.disabled &&
        (agent.state === 'ready' || agent.state === 'available')
      ) {
        targetKeys.add(planOwnKey(hostId, agent.id))
      }
      const providers = (agent.providers ?? []).filter(
        (provider) => (provider.usage?.limits.length ?? 0) > 0 || provider.usage?.state === 'error',
      )
      if (agent.harnessId === 'opencode' && providers.length > 0) {
        for (const provider of providers) {
          targetKeys.add(planOwnKey(hostId, `${agent.id}:${provider.id}`))
        }
        continue
      }
      const account = keys.of(agent)
      const limits =
        (account === null ? undefined : input.readings.get(account)?.limits) ?? agent.limits
      const balances = accountBalances(agent)
      const ownBalance = readsOwnBalance(agent)
      const shown =
        limits.length > 0 || balances.length > 0 || ownBalance || usedHere.includes(agent.id)
      if (!shown) continue
      const perRequest = agent.account?.kind === 'api_key' || agent.account?.kind === 'gateway'
      if (
        limits.length === 0 &&
        balances.length === 0 &&
        !ownBalance &&
        (perRequest || !agent.capabilities.reports)
      ) {
        continue
      }
      const key = account === null ? planOwnKey(hostId, agent.id) : planAccountCardKey(account)
      targetKeys.add(key)
    }
  }

  for (const [key, ways] of input.waysByKey) {
    if (ways.length === 0) continue
    const matchesTarget =
      targetKeys.has(key) || [...targetKeys].some((cardKey) => cardKey.startsWith(`${key}:`))
    if (!matchesTarget) continue
    if (input.requested.keys.has(key)) continue
    if (ways.some((way) => input.requested.ways.has(planOwnKey(way.hostId, way.agentId)))) continue
    selected.set(key, ways)
  }

  return selected
}

/** Merges newly selected plan-limit reads into the per-mount deduplication ledger. */
export function mergeRequestedPlanLimits(
  previous: RequestedPlanLimitReads,
  nextReads: ReadonlyMap<string, readonly PlanLimitReadWay[]>,
): RequestedPlanLimitReads {
  if (nextReads.size === 0) return previous
  const keys = new Set(previous.keys)
  const ways = new Set(previous.ways)
  const entries = new Map(previous.entries)
  for (const [key, readWays] of nextReads) {
    keys.add(key)
    entries.set(key, readWays)
    for (const way of readWays) {
      ways.add(planOwnKey(way.hostId, way.agentId))
    }
  }
  return { keys, ways, entries }
}
