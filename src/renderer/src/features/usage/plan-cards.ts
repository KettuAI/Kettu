import { accountBalanceRead, accountBalances, walletTotals } from '@shared/account-balances'
import type { AgentStatus, LimitsErrorAction, PlanLimit, ProviderBalance } from '@shared/agent-host'
import type { MergedQuotaProvenance, ReconciledExternalCard } from '@shared/external-quotas'
import type { AgentId, HarnessId } from '@shared/thread'
import {
  collectAccountPlaces,
  mergedAccountTitle,
  planAccountKeys,
  workspaceNames,
  workspaceUsageKey,
  type PlanAccountKeys,
  type PlanAccountPlace,
} from '@shared/plan-accounts'
import { windowParts } from '@shared/plan-limits'
import {
  PLAN_CARD_DETAIL_WINDOW_LIMIT,
  planCardResetPlan,
  windowLength,
  windowPace,
  type CardRing,
  type FooterResetSlot,
  type PlanCardResetPlan,
  type WindowPace,
  type WindowResetSlot,
} from '@shared/plan-quota'
import { joinPlanTier, planTier } from '@renderer/lib/plan-tier'
import { planName } from '@shared/session-groups'
import { limitLevel, orderPlanWindows } from '@renderer/lib/plan-limit'
import {
  accountCardKey,
  accountKey,
  newerResets,
  newestLimits,
  newestProviders,
  ownKey,
  readAtOf,
  resetsOf,
  type CardResets,
  type HostAgentList,
  type PlanReading,
} from '@renderer/lib/plan-readings'

export {
  PLAN_CARD_DETAIL_WINDOW_LIMIT,
  planCardResetPlan,
  windowLength,
  windowPace,
  type CardRing,
  type FooterResetSlot,
  type PlanCardResetPlan,
  type WindowPace,
  type WindowResetSlot,
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * The windows with a percentage in display order (outermost ring first). Cards composed of
 * multi-window model groups without a timed base pool (such as Antigravity) stay grouped in
 * upstream model-group order with longer periods first inside each group; plan-wide pool cards
 * keep the longest window outermost, with per-model slices inside the window they narrow and
 * unknown-length windows innermost.
 */
export function cardRings(limits: readonly PlanLimit[], now: number): CardRing[] {
  const ordered = orderPlanWindows(
    limits
      .filter((limit) => limit.usedPercent !== null)
      .map((limit) => {
        const parts = windowParts(limit)
        return {
          item: limit,
          scope: parts.scope,
          length: windowLength(limit) ?? -1,
          perModel: parts.scope !== null,
        }
      }),
  )
  return ordered.map((limit) => {
    const stale = limit.resetsAt !== null && limit.resetsAt <= now
    const level = stale ? 'ok' : limitLevel(limit)
    return {
      limit,
      percent: stale ? 0 : Math.round(limit.usedPercent!),
      level,
      reached: !stale && (limit.state === 'reached' || Math.round(limit.usedPercent!) >= 100),
    }
  })
}

/**
 * What a card shows: its windows; a skeleton while the first read is under way; a line while the
 * agent reports limits but has none yet; or the last read dimmed when reading it failed.
 */
export type CardState = 'ready' | 'reading' | 'notYet' | 'failed'

/** A computer a card is on, null being this computer, and what its agent there is called. */
export type CardPlace = PlanAccountPlace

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
   * one thing they agree on; followed by the plan when that email has another workspace here.
   */
  name: string
  /** The account's email when its card stands for an account on every computer. */
  email: string | null
  /** The vendor's own id for the account, hashed; null when only the email tells it. */
  accountId?: string | null
  /** The whole plan, such as "Claude Ultra", for the tooltip; null when unknown. */
  plan: string | null
  /** The plan without the brand its mark shows, such as "Ultra"; null when unknown. */
  tier: string | null
  rings: CardRing[]
  /** Windows reporting an amount without a percentage (e.g. remaining-only windows). */
  unmeasured?: PlanLimit[]
  balances?: ProviderBalance[]
  /** The sums to say before `balances`, for an account paid from several wallets. */
  totals?: { amount: number; currency: string }[]
  state: CardState
  /** Set with `notYet` when the agent was read and none of its providers has plan usage. */
  noPlanUsage?: true
  /** When its windows were last read; null when they never were. */
  readAt: number | null
  /** The computers shown that it is on, in their order. */
  places: CardPlace[]
  /** Its reset credits; null for an account that holds none, which shows nothing of them. */
  resets: CardResets | null
  /**
   * True when an unidentified (`accountKey === null`) card shares its harness (or OpenCode
   * provider) with at least one other shown host, so the card displays its computer name
   * explicitly.
   */
  showHostLabel: boolean
  /** Canonical brand token for external quota cards (used for brand mark rendering). */
  externalBrand?: string | null
  /** External quota source metadata when this card originates from a plugin or HTTP provider. */
  externalSource?: {
    sourceKey: string
    kind: 'plugin' | 'provider'
    title: string
    pooledCount: number | null
    activeRoute: boolean
    error: string | null
  }
  /** Last failed plan-limits error string for this card; cleared once a read succeeds. */
  limitsError?: string | null
  /** Structured recovery details paired with `limitsError` (e.g. account verification). */
  limitsErrorAction?: LimitsErrorAction | null
  /** The agent whose next run renews its token, until when the readings stay as they are. */
  awaitsRun?: string
  /** Contributing sources recorded by global N-to-1 deduplication. */
  provenance?: readonly MergedQuotaProvenance[]
  /** Number of external cards absorbed into this card by global deduplication. */
  mergedExternalCount?: number
}

/** Converts one reconciled external quota card into the unified `UsageCard` presentation model. */
export function externalUsageCard(entry: ReconciledExternalCard, now: number): UsageCard {
  const { hostId, card, provenance } = entry
  const rings = cardRings(card.limits, now)
  const unmeasured = card.limits.filter((l) => l.usedPercent === null && l.amount !== undefined)
  const hasData = rings.length > 0 || unmeasured.length > 0 || card.balances.length > 0
  const state: CardState = card.state === 'error' ? 'failed' : hasData ? 'ready' : 'notYet'
  const mergedExternalCount = Math.max(0, provenance.length - 1)
  return {
    key: `${hostId ?? ''}\0${card.key}`,
    agentId: (card.brand ?? 'custom') as AgentId,
    harnessId: (card.brand ?? 'custom') as HarnessId,
    hostId,
    name: card.title,
    email: null,
    plan: card.tier,
    tier: card.tier,
    rings,
    ...(unmeasured.length > 0 ? { unmeasured } : {}),
    balances: card.balances,
    state,
    readAt: card.observedAt,
    places: [],
    resets: null,
    showHostLabel: false,
    externalBrand: card.brand,
    externalSource: {
      sourceKey: card.sourceKey,
      kind: card.sourceKind,
      title: card.sourceTitle,
      pooledCount: card.pooled?.count ?? null,
      activeRoute: card.route?.active === true,
      error: card.error,
    },
    ...(state === 'failed' && card.error ? { limitsError: card.error } : {}),
    ...(provenance.length > 1 ? { provenance, mergedExternalCount } : {}),
  }
}

/** How the page's own read of a card's limits went, by the card's key. */
export type LimitRead = 'reading' | 'failed'

const normalizeName = (name: string): string => name.trim().toLowerCase()

/**
 * Whether plan-limit reading was disabled on an older host that still exposed a per-agent toggle.
 */
function isLimitsOff(agent: AgentStatus): boolean {
  return agent.limitsOff === true
}

/**
 * Whether `agent` is already represented among `cards`, so listing it again as unreported or
 * turned off would contradict the card shown right beside the notice.
 */
function representedInCards(
  agent: AgentStatus,
  cards: readonly UsageCard[],
  keys: PlanAccountKeys,
): boolean {
  const account = keys.of(agent)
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
 * reading in `readings`; what cannot be told to be one account stays each computer's own.
 * OpenCode's go by provider, named without the "OpenCode" its mark shows, and are one card on
 * several computers only for one workspace by OpenCode's own id. Agents with usage that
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
  readErrors: Readonly<Partial<Record<string, string>>> = {},
): { cards: UsageCard[]; unreported: AgentStatus[]; limitsOff: AgentStatus[] } {
  const cards: UsageCard[] = []
  const unreportedCandidates: AgentStatus[] = []
  const limitsOffCandidates: AgentStatus[] = []
  // Unidentified cards keyed by their disambiguation group (harness, or opencode provider) so we
  // can mark cards that appear on more than one shown host with an explicit host label.
  const unidentifiedGroups: { card: UsageCard; group: string }[] = []
  // The cards of OpenCode workspaces, by the workspace's usage.
  const workspaceCards = new Map<string, { card: UsageCard; group: string }>()
  const accountPlaces = collectAccountPlaces(hosts)
  const keys = planAccountKeys(hosts.flatMap(({ agents }) => agents))
  const accountByCardKey = new Map<string, string>()
  const agentsByAccount = new Map<string, { hostId: string | null; agent: AgentStatus }[]>()
  for (const { hostId, agents } of hosts) {
    for (const agent of agents) {
      if (agent.disabled || agent.registered === false || agent.officialDisabled === true) continue
      const account = keys.of(agent)
      if (account === null) continue
      const list = agentsByAccount.get(account)
      if (list) list.push({ hostId, agent })
      else agentsByAccount.set(account, [{ hostId, agent }])
    }
  }
  for (const { hostId, agents } of hosts) {
    const usedHere = used[hostId ?? ''] ?? []
    for (const agent of agents) {
      if (agent.officialDisabled === true) continue
      const place = { hostId, agentId: agent.id, agentName: agent.name }
      // A provider with only a balance, such as DeepSeek's, shows it in Settings, not as a card.
      const providers = newestProviders(readings, agent).filter(
        (provider) => (provider.usage?.limits.length ?? 0) > 0 || provider.usage?.state === 'error',
      )
      if (agent.harnessId === 'opencode' && providers.length > 0) {
        for (const provider of providers) {
          const workspace = workspaceUsageKey(provider)
          const merged = workspace === null ? undefined : workspaceCards.get(workspace)
          if (merged) {
            merged.card.places.push(place)
            continue
          }
          const limits = provider.usage!.limits
          const rings = cardRings(limits, now)
          const unmeasured = limits.filter((l) => l.usedPercent === null && l.amount !== undefined)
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
            ...(unmeasured.length > 0 ? { unmeasured } : {}),
            balances: provider.usage!.balances,
            state:
              provider.usage!.state === 'error'
                ? 'failed'
                : rings.length > 0 || unmeasured.length > 0
                  ? 'ready'
                  : 'notYet',
            readAt: readAtOf(limits),
            places: [place],
            resets: null,
            showHostLabel: false,
            ...(provider.usage!.state === 'error' && provider.usage!.error
              ? { limitsError: provider.usage!.error }
              : {}),
          }
          cards.push(card)
          const group = `${agent.harnessId}:${provider.id}`
          if (workspace === null) unidentifiedGroups.push({ card, group })
          else workspaceCards.set(workspace, { card, group })
        }
        continue
      }
      const account = keys.of(agent)
      const limits = newestLimits(readings, agent)
      const balances = accountBalances(agent)
      const balanceRead = accountBalanceRead(agent)
      const balanceError = balanceRead?.error ?? null
      const shown =
        limits.length > 0 ||
        balances.length > 0 ||
        balanceError !== null ||
        agent.limitsPending === true ||
        usedHere.includes(agent.id)
      if (!shown) continue
      // An API key or a gateway pays per request: with nothing read, it has no plan to wait for.
      const perRequest = agent.account?.kind === 'api_key' || agent.account?.kind === 'gateway'
      if (
        limits.length === 0 &&
        balances.length === 0 &&
        balanceError === null &&
        (perRequest || !agent.capabilities.reports)
      ) {
        if (!perRequest && isLimitsOff(agent)) {
          limitsOffCandidates.push(agent)
        } else {
          unreportedCandidates.push(agent)
        }
        continue
      }
      const key = account === null ? ownKey(hostId, agent.id) : accountCardKey(account)
      const same = cards.find((card) => card.key === key)
      if (same) {
        if (!same.places.some((p) => p.hostId === place.hostId && p.agentId === place.agentId)) {
          same.places.push(place)
        }
        same.resets = newerResets(same.resets, resetsOf(agent, hostId))
        if ((same.balances?.length ?? 0) === 0 && balances.length > 0) same.balances = balances
        continue
      }
      const rings = cardRings(limits, now)
      const unmeasured = limits.filter((l) => l.usedPercent === null && l.amount !== undefined)
      const read = reads[key]
      const localError = read === 'failed' ? (readErrors[key] ?? null) : null
      const state: CardState =
        read === 'reading'
          ? rings.length > 0 || unmeasured.length > 0 || balances.length > 0
            ? 'ready'
            : 'reading'
          : read === 'failed' || Boolean(agent.limitsError) || balanceError !== null
            ? 'failed'
            : rings.length > 0 || unmeasured.length > 0 || balances.length > 0
              ? 'ready'
              : agent.limitsPending
                ? 'reading'
                : 'notYet'
      const limitsError =
        state === 'failed' ? (localError ?? agent.limitsError ?? balanceError) : null
      const limitsErrorAction =
        state === 'failed' &&
        agent.limitsErrorAction &&
        (!localError || agent.limitsError === localError)
          ? agent.limitsErrorAction
          : null
      const signedIn = agent.account?.kind === 'account' ? agent.account : null
      const card: UsageCard = {
        key,
        agentId: agent.id,
        harnessId: agent.harnessId,
        hostId,
        name: agent.name,
        email: account === null ? null : (agent.account?.email ?? null),
        accountId: account === null ? null : (agent.account?.id ?? null),
        plan: signedIn ? joinPlanTier(signedIn.label, signedIn.tier) : null,
        // An account that only holds money has no plan to name.
        tier: agent.balance ? null : planTier(agent.account),
        rings,
        ...(unmeasured.length > 0 ? { unmeasured } : {}),
        balances,
        ...(balanceRead ? { totals: walletTotals(balances) } : {}),
        state,
        ...(state === 'notYet' && agent.providers?.some((provider) => provider.usage !== null)
          ? { noPlanUsage: true as const }
          : {}),
        readAt: readAtOf(limits) ?? balanceRead?.readAt ?? null,
        places: [place],
        resets: resetsOf(agent, hostId),
        showHostLabel: false,
        ...(limitsError ? { limitsError } : {}),
        ...(limitsErrorAction ? { limitsErrorAction } : {}),
        ...(agent.limitsAwaitRun && (state === 'ready' || state === 'notYet')
          ? { awaitsRun: agent.name }
          : {}),
      }
      cards.push(card)
      if (account === null) unidentifiedGroups.push({ card, group: agent.harnessId })
      else accountByCardKey.set(card.key, account)
    }
  }
  for (const card of cards) {
    const account = accountByCardKey.get(card.key)
    if (account !== undefined) {
      const collected = accountPlaces.get(account)
      if (collected && collected.length > 0) card.places = collected
      for (const sibling of agentsByAccount.get(account) ?? []) {
        card.resets = newerResets(card.resets, resetsOf(sibling.agent, sibling.hostId))
        if ((card.balances?.length ?? 0) === 0) card.balances = accountBalances(sibling.agent)
        // Another agent of the account still reads it, so nothing waits.
        if (!sibling.agent.limitsAwaitRun) delete card.awaitsRun
        if (card.state === 'failed') {
          if (!card.limitsError && sibling.agent.limitsError) {
            card.limitsError = sibling.agent.limitsError
            if (sibling.agent.limitsErrorAction) {
              card.limitsErrorAction = sibling.agent.limitsErrorAction
            }
          } else if (
            !card.limitsErrorAction &&
            sibling.agent.limitsErrorAction &&
            (!card.limitsError || sibling.agent.limitsError === card.limitsError)
          ) {
            card.limitsErrorAction = sibling.agent.limitsErrorAction
          }
        }
      }
    }
    card.name = mergedAccountTitle(card.name, card.email, card.places)
  }
  const workspaces = workspaceNames(
    cards.flatMap((card) => {
      const agent = agentsByAccount.get(accountByCardKey.get(card.key) ?? '')?.[0]?.agent
      return agent
        ? [{ ...card, harnessId: agent.harnessId, account: agent.account, plan: card.tier }]
        : []
    }),
  )
  for (const card of cards) card.name = workspaces.get(card.key) ?? card.name
  const hostsByGroup = new Map<string, Set<string | null>>()
  const addGroupHost = (group: string, hostId: string | null) => {
    let set = hostsByGroup.get(group)
    if (!set) {
      set = new Set()
      hostsByGroup.set(group, set)
    }
    set.add(hostId)
  }
  for (const { card, group } of unidentifiedGroups) {
    addGroupHost(group, card.hostId)
  }
  for (const { card, group } of workspaceCards.values()) {
    for (const place of card.places) addGroupHost(group, place.hostId)
  }
  for (const card of cards) {
    if (!accountByCardKey.has(card.key)) continue
    for (const place of card.places) addGroupHost(card.harnessId, place.hostId)
  }
  for (const { card, group } of unidentifiedGroups) {
    if ((hostsByGroup.get(group)?.size ?? 0) > 1) card.showHostLabel = true
  }
  const limitsOff: AgentStatus[] = []
  for (const agent of limitsOffCandidates) {
    if (representedInCards(agent, cards, keys)) continue
    const name = normalizeName(agent.name)
    if (!limitsOff.some((other) => normalizeName(other.name) === name)) limitsOff.push(agent)
  }
  const unreported: AgentStatus[] = []
  for (const agent of unreportedCandidates) {
    if (representedInCards(agent, cards, keys)) continue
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
