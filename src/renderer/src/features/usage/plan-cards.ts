import type { AgentStatus, PlanLimit, ProviderBalance } from '@shared/agent-host'
import type { AgentId, HarnessId } from '@shared/thread'
import { joinPlanTier, planTier } from '@renderer/features/account/model'
import { planName } from '@shared/session-groups'
import { limitLevel, type LimitLevel } from '@renderer/lib/plan-limit'
import {
  accountCardKey,
  accountKey,
  newerResets,
  newestLimits,
  ownKey,
  readAtOf,
  resetsOf,
  type CardResets,
  type HostAgentList,
  type PlanReading,
} from '@renderer/lib/plan-readings'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** How long a plan window runs, which orders the rings; null when its id does not say. */
export function windowLength(window: string): number | null {
  if (window === 'five_hour' || window === 'rolling' || window.startsWith('five_hour_')) {
    return 5 * HOUR
  }
  if (window === 'seven_day' || window === 'weekly' || window.startsWith('seven_day_')) {
    return 7 * DAY
  }
  if (window === 'monthly') return 30 * DAY
  if (window === 'annual') return 365 * DAY
  const counted = /^(\d+)_(minute|hour|day)$/.exec(window)
  if (!counted) return null
  return Number(counted[1]) * { minute: MINUTE, hour: HOUR, day: DAY }[counted[2]!]!
}

/**
 * A window that counts one model or model group, such as Claude Code's weekly Fable window or
 * Antigravity's 5-hour window for its Gemini models.
 */
const perModel = (window: string): boolean =>
  window.startsWith('seven_day_') || window.startsWith('five_hour_')

export interface CardRing {
  limit: PlanLimit
  /** The whole percentage used; 0 once its reset has passed, since the window starts again. */
  percent: number
  level: LimitLevel
  /** Used up: the window shows when it comes back instead of its percentage. */
  reached: boolean
}

/**
 * The windows with a percentage, the longest first: the outer ring. A window for one model sits
 * inside the window it narrows, and one of unknown length innermost.
 */
export function cardRings(limits: readonly PlanLimit[], now: number): CardRing[] {
  const rings = limits
    .filter((limit) => limit.usedPercent !== null)
    .map((limit, index) => ({ limit, index, length: windowLength(limit.window) ?? -1 }))
  rings.sort(
    (a, b) =>
      b.length - a.length ||
      Number(perModel(a.limit.window)) - Number(perModel(b.limit.window)) ||
      a.index - b.index,
  )
  return rings.map(({ limit }) => {
    const stale = limit.resetsAt !== null && limit.resetsAt <= now
    const level = stale ? 'ok' : limitLevel(limit)
    return {
      limit,
      percent: stale ? 0 : Math.round(limit.usedPercent!),
      level,
      reached:
        !stale &&
        limit.resetsAt !== null &&
        (limit.state === 'reached' || Math.round(limit.usedPercent!) >= 100),
    }
  })
}

/**
 * What a card shows: its windows; a skeleton while the first read is under way; a line while the
 * agent reports limits but has none yet; or the last read dimmed when reading it failed.
 */
export type CardState = 'ready' | 'reading' | 'notYet' | 'failed'

/** A computer a card is on, null being this computer, and what its agent there is called. */
export interface CardPlace {
  hostId: string | null
  agentId: AgentId
  agentName: string
}

/** One account's card on the Usage page, an OpenCode provider's included. */
export interface UsageCard {
  key: string
  agentId: AgentId
  /** The harness this card belongs to. */
  harnessId: HarnessId
  /** The computer of `agentId`: the first shown that the card is on. */
  hostId: string | null
  /**
   * The agent's name, or the account's email when its computers call it by different names, the
   * one thing they agree on.
   */
  name: string
  /** The account's email when its card stands for an account on every computer. */
  email: string | null
  /** The whole plan, such as "Claude Ultra", for the tooltip; null when unknown. */
  plan: string | null
  /** The plan without the brand its mark shows, such as "Ultra"; null when unknown. */
  tier: string | null
  rings: CardRing[]
  balances?: ProviderBalance[]
  state: CardState
  /** When its windows were last read; null when they never were. */
  readAt: number | null
  /** The computers shown that it is on, in their order. */
  places: CardPlace[]
  /** Its reset credits; null for an account that holds none, which shows nothing of them. */
  resets: CardResets | null
  /**
   * True when multiple shown hosts report unidentified (`accountKey === null`) cards for this
   * harness (or OpenCode provider), so the card displays its computer name explicitly.
   */
  showHostLabel: boolean
}

/** How the page's own read of a card's limits went, by the card's key. */
export type LimitRead = 'reading' | 'failed'

const normalizeName = (name: string): string => name.trim().toLowerCase()

/**
 * Whether plan-limit reading was manually disabled for `agent` in Settings, preferring the host's
 * own status flag and falling back to per-host settings for older hosts without `limitsOff`.
 */
function isLimitsOff(
  agent: AgentStatus,
  hostId: string | null,
  limitsOffByHost?: Readonly<Record<string, readonly AgentId[]>>,
): boolean {
  if (agent.limitsOff === true) return true
  if (agent.harnessId !== 'antigravity' || agent.limitsReason === 'console-managed') return false
  return (limitsOffByHost?.[hostId ?? ''] ?? []).includes(agent.id)
}

/**
 * Whether `agent` is already represented among `cards`, so listing it again as unreported or
 * turned off would contradict the card shown right beside the notice.
 */
function representedInCards(agent: AgentStatus, cards: readonly UsageCard[]): boolean {
  const account = accountKey(agent)
  const cardKey = account === null ? null : accountCardKey(account)
  const name = normalizeName(agent.name)
  return cards.some((card) => {
    if (cardKey !== null && card.key === cardKey) return true
    if (card.harnessId !== agent.harnessId) return false
    if (normalizeName(card.name) === name) return true
    if (card.places.some((place) => normalizeName(place.agentName) === name)) return true
    const distinctAccount = cardKey !== null && card.email !== null && card.key !== cardKey
    return !distinctAccount && card.places.some((place) => place.agentId === agent.id)
  })
}

/** Whether two non-card entries across hosts stand for the same agent in the header note. */
function sameListedAgent(a: AgentStatus, b: AgentStatus): boolean {
  const aKey = accountKey(a)
  const bKey = accountKey(b)
  if (aKey !== null && bKey !== null && aKey === bKey) return true
  if (a.harnessId !== b.harnessId) return false
  if (normalizeName(a.name) === normalizeName(b.name)) return true
  const distinctAccount = aKey !== null && bKey !== null && aKey !== bKey
  return !distinctAccount && a.id === b.id
}

/**
 * A card per account that reports plan limits, in the computers' order and their agents': an
 * account is one card however many computers and agents it is signed in on, with its newest
 * reading in `readings`; what cannot be told to be one account stays each computer's own, and
 * OpenCode's go by provider, named without the "OpenCode" its mark shows. Agents with usage that
 * report none are split into genuinely unsupported (`unreported`) and manually turned off in
 * Settings (`limitsOff`), omitting any agent already represented in `cards`.
 */
export function usageCards(
  hosts: readonly HostAgentList[],
  readings: ReadonlyMap<string, PlanReading>,
  /** Each host's agents with usage, by host id, '' for this computer. */
  used: Readonly<Record<string, readonly AgentId[]>>,
  reads: Readonly<Partial<Record<string, LimitRead>>>,
  now: number,
  /** Optional per-host opted-out Antigravity agent ids, as fallback for older hosts without `limitsOff`. */
  limitsOffByHost?: Readonly<Record<string, readonly AgentId[]>>,
): { cards: UsageCard[]; unreported: AgentStatus[]; limitsOff: AgentStatus[] } {
  const cards: UsageCard[] = []
  const unreportedCandidates: AgentStatus[] = []
  const limitsOffCandidates: AgentStatus[] = []
  // Unidentified cards keyed by their disambiguation group (harness, or opencode provider) so we
  // can mark cards that appear on more than one shown host with an explicit host label.
  const unidentifiedGroups: { card: UsageCard; group: string }[] = []
  for (const { hostId, agents } of hosts) {
    const usedHere = used[hostId ?? ''] ?? []
    for (const agent of agents) {
      const place = { hostId, agentId: agent.id, agentName: agent.name }
      // A provider with only a balance, such as DeepSeek's, shows it in Settings, not as a card.
      const providers = (agent.providers ?? []).filter(
        (provider) => (provider.usage?.limits.length ?? 0) > 0 || provider.usage?.state === 'error',
      )
      if (agent.harnessId === 'opencode' && providers.length > 0) {
        for (const provider of providers) {
          const limits = provider.usage!.limits
          const rings = cardRings(limits, now)
          const card: UsageCard = {
            key: ownKey(hostId, `${agent.id}:${provider.id}`),
            agentId: agent.id,
            harnessId: agent.harnessId,
            hostId,
            name: planName(agent.harnessName, provider.name),
            email: null,
            plan: provider.name,
            tier: null,
            rings,
            balances: provider.usage!.balances,
            state:
              provider.usage!.state === 'error' ? 'failed' : rings.length > 0 ? 'ready' : 'notYet',
            readAt: readAtOf(limits),
            places: [place],
            resets: null,
            showHostLabel: false,
          }
          cards.push(card)
          unidentifiedGroups.push({ card, group: `${agent.harnessId}:${provider.id}` })
        }
        continue
      }
      const account = accountKey(agent)
      const limits = newestLimits(readings, agent)
      const balances = agent.balances ?? []
      const shown = limits.length > 0 || balances.length > 0 || usedHere.includes(agent.id)
      if (!shown) continue
      // An API key or a gateway pays per request: with nothing read, it has no plan to wait for.
      const perRequest = agent.account?.kind === 'api_key' || agent.account?.kind === 'gateway'
      if (
        limits.length === 0 &&
        balances.length === 0 &&
        (perRequest || !agent.capabilities.reports)
      ) {
        if (!perRequest && isLimitsOff(agent, hostId, limitsOffByHost)) {
          limitsOffCandidates.push(agent)
        } else {
          unreportedCandidates.push(agent)
        }
        continue
      }
      const key = account === null ? ownKey(hostId, agent.id) : accountCardKey(account)
      const same = cards.find((card) => card.key === key)
      if (same) {
        same.places.push(place)
        same.resets = newerResets(same.resets, resetsOf(agent, hostId))
        continue
      }
      const rings = cardRings(limits, now)
      const read = reads[key]
      const signedIn = agent.account?.kind === 'account' ? agent.account : null
      const card: UsageCard = {
        key,
        agentId: agent.id,
        harnessId: agent.harnessId,
        hostId,
        name: agent.name,
        email: account === null ? null : (agent.account?.email ?? null),
        plan: signedIn ? joinPlanTier(signedIn.label, signedIn.tier) : null,
        tier: planTier(agent.account),
        rings,
        balances,
        state:
          read === 'failed'
            ? 'failed'
            : rings.length > 0
              ? 'ready'
              : read === 'reading'
                ? 'reading'
                : 'notYet',
        readAt: readAtOf(limits),
        places: [place],
        resets: resetsOf(agent, hostId),
        showHostLabel: false,
      }
      cards.push(card)
      if (account === null) unidentifiedGroups.push({ card, group: agent.harnessId })
    }
  }
  const hostsByGroup = new Map<string, Set<string | null>>()
  for (const { card, group } of unidentifiedGroups) {
    let set = hostsByGroup.get(group)
    if (!set) {
      set = new Set()
      hostsByGroup.set(group, set)
    }
    set.add(card.hostId)
  }
  for (const { card, group } of unidentifiedGroups) {
    if (hostsByGroup.get(group)!.size > 1) card.showHostLabel = true
  }
  for (const card of cards) {
    const email = card.email?.trim()
    if (email && new Set(card.places.map((place) => place.agentName)).size > 1) card.name = email
  }
  const limitsOff: AgentStatus[] = []
  for (const agent of limitsOffCandidates) {
    if (representedInCards(agent, cards)) continue
    const name = normalizeName(agent.name)
    if (!limitsOff.some((other) => normalizeName(other.name) === name)) limitsOff.push(agent)
  }
  const unreported: AgentStatus[] = []
  for (const agent of unreportedCandidates) {
    if (representedInCards(agent, cards)) continue
    if (limitsOff.some((other) => sameListedAgent(agent, other))) continue
    const name = normalizeName(agent.name)
    if (!unreported.some((other) => normalizeName(other.name) === name)) unreported.push(agent)
  }
  return { cards, unreported, limitsOff }
}

/**
 * How many cards a row holds: two for one or two, a full row for three or four, and past that
 * three or four, whichever leaves fewer empty places in the last row, four on a tie.
 */
export function planColumns(count: number): 2 | 3 | 4 {
  if (count <= 2) return 2
  if (count <= 4) return count as 3 | 4
  const empty = (columns: number) => (columns - (count % columns)) % columns
  return empty(3) < empty(4) ? 3 : 4
}

/** A ring's width and the room between rings, thinner as more of them share the diagram. */
export function ringStroke(count: number, size: number): { stroke: number; gap: number } {
  for (const [stroke, gap] of [
    [6, 2.5],
    [5, 1.5],
    [4, 1.5],
    [3, 1],
  ] as const) {
    const inner = size / 2 - stroke / 2 - (count - 1) * (stroke + gap)
    if (inner >= stroke) return { stroke, gap }
  }
  return { stroke: 2, gap: 1 }
}

/** Before this share of a window has passed, its rate says too little to project. */
const PACE_FROM = 0.05

/** How a window's use stands against its time. */
export interface WindowPace {
  /** The share of the window already passed, 0 to 1. */
  passed: number
  /** Where its use heads by the reset at the rate so far, in percent; null too early to tell. */
  projected: number | null
  /** When it runs out at that rate, if that is before its reset; null otherwise. */
  outAt: number | null
}

/**
 * A window's pace, for one of known length and reset time that counts a share of the plan; null
 * for one counted in credits or requests, one of unknown length, and one whose reset has passed.
 */
export function windowPace(limit: PlanLimit, now: number): WindowPace | null {
  if (limit.amount || limit.usedPercent === null || limit.resetsAt === null) return null
  if (limit.resetsAt <= now) return null
  const length = windowLength(limit.window)
  if (length === null) return null
  const elapsed = length - Math.min(limit.resetsAt - now, length)
  const passed = elapsed / length
  if (passed < PACE_FROM) return { passed, projected: null, outAt: null }
  const used = Math.min(100, limit.usedPercent)
  const projected = used / passed
  const outAt =
    used > 0 && used < 100 && projected > 100 ? now + ((100 - used) / used) * elapsed : null
  return { passed, projected, outAt: outAt !== null && outAt < limit.resetsAt ? outAt : null }
}

/** A window of a card that resets soon, for the list after the cards. */
export interface ResetAhead {
  key: string
  card: UsageCard
  ring: CardRing
  at: number
}

/** How far ahead the list of resets looks, and how many it lists. */
const RESETS_AHEAD = 7 * DAY
const RESETS_SHOWN = 5

/** Every window that resets within the next week, the soonest first. */
export function resetsAhead(cards: readonly UsageCard[], now: number): ResetAhead[] {
  return cards
    .flatMap((card) =>
      card.rings.flatMap((ring) => {
        const at = ring.limit.resetsAt
        return at !== null && at > now && at <= now + RESETS_AHEAD
          ? [{ key: `${card.key}\n${ring.limit.window}`, card, ring, at }]
          : []
      }),
    )
    .sort((a, b) => a.at - b.at)
    .slice(0, RESETS_SHOWN)
}
