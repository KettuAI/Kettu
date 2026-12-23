import type { AccountStatus } from '@shared/account'
import { accountBalances } from '@shared/account-balances'
import type { AgentAccount, PlanLimit, ProviderBalance } from '@shared/agent-host'
import type { ExternalQuotaCardRoute, ReconciledExternalCard } from '@shared/external-quotas'
import { resolveChosenHostFilter, type HostWorkspace } from '@shared/host-workspaces'
import type { AgentId, ConfigOption, HarnessId } from '@shared/thread'
import { isUpdateSkipped, type UpdateStatus } from '@shared/updates'
import { platformName } from '@shared/platform'
import {
  formatPlanPoolTitle,
  groupPlanCardModelPools,
  RING_OF,
  RING_WINDOWS,
  summarizeAgentPlanLimits,
  windowParts,
  type PlanCardModelGroup,
  type RingWindow,
  type SecondaryPoolExhaustion,
} from '@shared/plan-limits'
import { planName } from '@shared/session-groups'
import type { UpdateItem } from '@renderer/features/updates/card-model'
import { limitLevel, orderPlanWindows, type LimitLevel } from '@renderer/lib/plan-limit'
import type { AccountAgent, CardResets } from '@renderer/lib/plan-readings'
import { planTier } from '@renderer/lib/plan-tier'

export { joinPlanTier, planTier } from '@renderer/lib/plan-tier'
export { formatPlanPoolTitle, type PlanCardModelGroup, type RingWindow }

/** Who the account row and its menu name. */
export interface Identity {
  signedIn: boolean
  /** The account's name, or its email without one; null while signed out. */
  name: string | null
  email: string | null
  /** The letter on the avatar; null shows the person icon. */
  initial: string | null
  avatar: string | null
}

export function identityOf(status: AccountStatus | null): Identity {
  if (status?.state !== 'signed-in') {
    return { signedIn: false, name: null, email: null, initial: null, avatar: null }
  }
  const { account } = status
  const name = account.name?.trim() || account.email
  return {
    signedIn: true,
    name,
    email: account.email,
    initial: name.trim().charAt(0).toUpperCase() || null,
    avatar: account.avatar,
  }
}

export interface CardWindow {
  /** The ring's key: its window, or a per-model window's own id, such as `seven_day_fable`. */
  id: string
  window: RingWindow
  /**
   * The one model or model group a window counts, such as "Fable"; null for the plan's own
   * windows.
   */
  model: string | null
  /** The whole percentage used; 0 once its reset has passed, since the window starts again. */
  percent: number
  level: LimitLevel
  amount?: PlanLimit['amount']
}

/** One account's card in the account menu, an OpenCode provider's included. */
export interface PlanCard {
  key: string
  /** The host of `agentId`, null being this computer. */
  hostId: string | null
  /** Every host shown that the account is on. */
  hostIds: (string | null)[]
  agentId: AgentId
  harnessId: HarnessId
  agentName: string
  /** The agent's name, or for OpenCode the provider's. */
  name: string
  /** The plan without its brand, such as "Ultra"; null when it is unknown. */
  tier: string | null
  /** Display order, outermost ring first, across every window for expanded cards. */
  windows: CardWindow[]
  /** Windows drawn on the compact sidebar ring (dual-window selected pool for multi-pool agents). */
  ringWindows: CardWindow[]
  /** Exhausted secondary model pools when the compact ring shows an available primary pool. */
  exhaustedSecondary: SecondaryPoolExhaustion[]
  /** Every window and the plan, for the card's details. */
  limits: PlanLimit[]
  balances: ProviderBalance[]
  account: AgentAccount | null
  /** The account's reset credits; null when it holds none or none could be read. */
  resets: CardResets | null
  /**
   * True when compact surfaces should display this card's source computer: either because
   * unidentified cards for this harness spanned multiple hosts and focused onto this host, or
   * because an unidentified card appears alongside another host's card for the same harness.
   */
  hostScoped: boolean
  /** Set on external quota cards so compact UI renders ProviderMark instead of AgentMark. */
  externalBrand?: string | null
  /** External source display title when this card originates from a plugin or HTTP provider. */
  externalSourceTitle?: string | null
  /** External quota source key for targeted refreshes on standalone external cards. */
  externalSourceKey?: string | null
  /** True when this external card represents a pooled multi-account summary. */
  externalPooled?: boolean
  /** Model Provider routes bound to or inherited by this card for provider-route matching. */
  externalRoutes?: readonly ExternalQuotaCardRoute[]
}

/** Rebuilds a native `PlanCard` after applying newer limits/balances from a merged external source. */
export function applyLimitsToPlanCard(
  card: PlanCard,
  limits: PlanLimit[],
  balances: ProviderBalance[],
  now: number,
  inheritedRoutes?: readonly ExternalQuotaCardRoute[],
): PlanCard {
  const windows = cardWindows(limits, now)
  const { ringWindows, exhaustedSecondary } = ringSummaryFor(card.harnessId, limits, windows, now)
  return {
    ...card,
    windows,
    ringWindows,
    exhaustedSecondary,
    limits,
    balances,
    ...(inheritedRoutes && inheritedRoutes.length > 0 ? { externalRoutes: inheritedRoutes } : {}),
  }
}

/** Converts one reconciled external quota card into a compact `PlanCard` for PlanRing & Popover. */
export function externalPlanCard(entry: ReconciledExternalCard, now: number): PlanCard | null {
  const { hostId, card } = entry
  if (card.state === 'error' && card.limits.length === 0 && card.balances.length === 0) return null
  const windows = cardWindows(card.limits, now)
  const balances = card.balances
  if (windows.length === 0 && balances.length === 0) return null
  const harnessId = (card.brand ?? 'custom') as HarnessId
  const { ringWindows, exhaustedSecondary } = ringSummaryFor(harnessId, card.limits, windows, now)
  return {
    key: `${hostId ?? ''}\0${card.key}`,
    hostId,
    hostIds: [hostId],
    agentId: (card.brand ?? 'custom') as AgentId,
    harnessId,
    agentName: card.title,
    name: card.title,
    tier: card.tier,
    windows,
    ringWindows,
    exhaustedSecondary,
    limits: card.limits,
    balances,
    account: { kind: 'external', label: card.sourceTitle, email: null },
    resets: null,
    hostScoped: false,
    externalBrand: card.brand,
    externalSourceTitle: card.sourceTitle,
    externalSourceKey: card.sourceKey,
    externalPooled: card.pooled !== null,
    externalRoutes: entry.inheritedRoutes,
  }
}

function cardWindows(limits: readonly PlanLimit[], now: number): CardWindow[] {
  const rings: CardWindow[] = []
  for (const limit of limits) {
    const parts = windowParts(limit)
    const window =
      (parts.kind && Object.hasOwn(RING_OF, parts.kind) ? RING_OF[parts.kind] : undefined) ??
      RING_OF[limit.window]
    if (!window || limit.usedPercent === null) continue
    const scoped = parts.scope !== null || /^(seven_day|five_hour)_/.test(limit.window)
    const id = scoped ? limit.window : window
    if (rings.some((ring) => ring.id === id)) continue
    const stale = limit.resetsAt !== null && limit.resetsAt <= now
    const model = scoped
      ? (parts.scope ?? /^(?:Weekly|5-hour) · (.+)$/.exec(limit.label)?.[1] ?? limit.label)
      : null
    rings.push({
      id,
      window,
      model,
      percent: stale ? 0 : Math.round(limit.usedPercent),
      level: stale ? 'ok' : limitLevel(limit),
      ...(limit.amount ? { amount: limit.amount } : {}),
    })
  }
  return orderPlanWindows(
    rings.map((ring) => ({
      item: ring,
      scope: ring.model,
      length: RING_WINDOWS.indexOf(ring.window),
      perModel: ring.model !== null,
    })),
  )
}

export interface RingSummaryResult {
  ringWindows: CardWindow[]
  exhaustedSecondary: SecondaryPoolExhaustion[]
}

export function ringSummaryFor(
  harnessId: HarnessId,
  limits: readonly PlanLimit[],
  windows: readonly CardWindow[],
  now: number,
  model?: ConfigOption,
): RingSummaryResult {
  if (windows.length === 0) {
    return { ringWindows: [], exhaustedSecondary: [] }
  }
  const summary = summarizeAgentPlanLimits(limits, {
    harnessId,
    now,
    keepExpired: true,
    ...(model ? { model } : {}),
  })
  const matched: CardWindow[] = []
  const seen = new Set<string>()
  for (const limit of summary.poolWindows) {
    const found = windows.find((w) => w.id === limit.window || w.id === RING_OF[limit.window])
    if (!found || seen.has(found.id)) continue
    seen.add(found.id)
    matched.push(found)
  }
  return {
    ringWindows: matched.length > 0 ? matched : [...windows],
    exhaustedSecondary: summary.primaryReached ? [] : summary.exhaustedSecondary,
  }
}

/**
 * Rebuilds OpenCode provider cards from persisted `providerId:window` limits before the live
 * provider list has been refreshed after a restart.
 */
function persistedOpenCodeCards(entry: AccountAgent, now: number): PlanCard[] {
  const grouped = new Map<string, { name: string; limits: PlanLimit[] }>()
  for (const limit of entry.limits) {
    const colon = limit.window.indexOf(':')
    if (colon <= 0) continue
    const providerId = limit.window.slice(0, colon)
    const rawWindow = limit.window.slice(colon + 1)
    if (!rawWindow) continue
    const sep = limit.label.indexOf(' · ')
    const providerName = sep > 0 ? limit.label.slice(0, sep) : providerId
    const rawLabel = sep > 0 ? limit.label.slice(sep + 3) : limit.label
    const existing = grouped.get(providerId)
    const stripped: PlanLimit = { ...limit, window: rawWindow, label: rawLabel }
    if (existing) existing.limits.push(stripped)
    else grouped.set(providerId, { name: providerName, limits: [stripped] })
  }
  const cards: PlanCard[] = []
  for (const [providerId, { name, limits }] of grouped) {
    const windows = cardWindows(limits, now)
    if (windows.length === 0) continue
    cards.push({
      key: `${entry.key}:${providerId}`,
      hostId: entry.hostId,
      hostIds: entry.hostIds,
      agentId: entry.agent.id,
      harnessId: entry.agent.harnessId,
      agentName: entry.agent.name,
      name: planName(entry.agent.harnessName, name),
      tier: null,
      windows,
      ringWindows: windows,
      exhaustedSecondary: [],
      limits,
      balances: [],
      account: { kind: 'external', label: name, email: null },
      resets: null,
      hostScoped: entry.hostScoped === true,
    })
  }
  return cards
}

/**
 * A card per account that reports plan windows, in the accounts' order, at the account's newest
 * reading. OpenCode gets one per provider, named without a leading "OpenCode", which its mark shows.
 */
export function planCards(accounts: readonly AccountAgent[], now: number): PlanCard[] {
  return accounts.flatMap((entry): PlanCard[] => {
    const { key, hostId, hostIds, agent, limits, resets, name, hostScoped } = entry
    if (agent.harnessId === 'opencode') {
      const providers = agent.providers ?? []
      if (providers.length === 0) return persistedOpenCodeCards(entry, now)
      return providers.flatMap((provider) => {
        const providerLimits = provider.usage?.limits ?? []
        const windows = cardWindows(providerLimits, now)
        // A provider with only a balance, such as DeepSeek's, shows it in Settings, not as a card.
        if (windows.length === 0) return []
        const balances = provider.usage?.balances ?? []
        return [
          {
            key: `${key}:${provider.id}`,
            hostId,
            hostIds,
            agentId: agent.id,
            harnessId: agent.harnessId,
            agentName: agent.name,
            name: planName(agent.harnessName, provider.name),
            tier: null,
            windows,
            ringWindows: windows,
            exhaustedSecondary: [],
            limits: providerLimits,
            balances,
            account: { kind: 'external', label: provider.name, email: null },
            resets: null,
            hostScoped: hostScoped === true,
          },
        ]
      })
    }
    const windows = cardWindows(limits, now)
    const balances = accountBalances(agent)
    if (windows.length === 0 && balances.length === 0) return []
    const { ringWindows, exhaustedSecondary } = ringSummaryFor(
      agent.harnessId,
      limits,
      windows,
      now,
    )
    return [
      {
        key,
        hostId,
        hostIds,
        agentId: agent.id,
        harnessId: agent.harnessId,
        agentName: agent.name,
        name,
        tier: agent.balance ? null : planTier(agent.account),
        windows,
        ringWindows,
        exhaustedSecondary,
        limits,
        balances,
        account: agent.account,
        resets: resets && resets.count > 0 ? resets : null,
        hostScoped: hostScoped === true,
      },
    ]
  })
}

const LEVEL_RANK: Record<LimitLevel, number> = { ok: 0, warn: 1, bad: 2 }
const windowRank = (w: CardWindow): number => LEVEL_RANK[w.level] * 1000 + w.percent

/** A card's tightest summary window, a reached or red one first, which orders the cards. */
export function tightestWindow(card: PlanCard): CardWindow {
  const pool = card.ringWindows.length > 0 ? card.ringWindows : card.windows
  return pool.reduce((a, b) => (windowRank(b) > windowRank(a) ? b : a))
}

/** What the account row writes for an account that reports a balance and no plan windows. */
export interface BalanceTotal {
  /** The wallets of the first wallet's currency, summed. */
  amount: number
  currency: string
  /** Every wallet, for the tooltip. */
  wallets: ProviderBalance[]
}

export function balanceTotal(balances: readonly ProviderBalance[]): BalanceTotal | null {
  const first = balances[0]
  if (!first) return null
  const amount = balances
    .filter((balance) => balance.currency === first.currency)
    .reduce((sum, balance) => sum + balance.amount, 0)
  return { amount, currency: first.currency, wallets: [...balances] }
}

const cardRank = (card: PlanCard): number =>
  card.windows.length > 0 ? windowRank(tightestWindow(card)) : -1

/**
 * The card of the account `key` names: its own, or for an OpenCode agent the provider matching
 * `activeModelValue` (when prefixed as `providerId/model`) before falling back to the tightest
 * provider card. Null when the account reports no plan windows.
 */
export function currentCard(
  cards: readonly PlanCard[],
  key: string,
  activeModelValue?: string | null,
): PlanCard | null {
  if (key.includes('\0ext:')) {
    return cards.find((card) => card.key === key) ?? null
  }
  const providerPrefix = activeModelValue?.trim().split('/')[0]?.trim() || null
  if (providerPrefix) {
    const providerKey = `${key}:${providerPrefix}`
    const exactProvider = cards.find((card) => card.key === providerKey)
    if (exactProvider) return exactProvider
  }
  let found: PlanCard | null = null
  for (const card of cards) {
    if (card.key !== key && !card.key.startsWith(`${key}:`)) continue
    if (!found || cardRank(card) > cardRank(found)) found = card
  }
  if (found || key.startsWith('account:')) return found
  const slash = key.indexOf('/')
  if (slash < 0) return null
  const agentId = key.slice(slash + 1)
  for (const card of cards) {
    if (!card.hostScoped || card.agentId !== agentId) continue
    if (!found || cardRank(card) > cardRank(found)) found = card
  }
  return found
}

/** Reference to the last plan card shown by the sidebar ring, across key enrichments. */
export interface RingCardRef {
  key: string
  hostId: string | null
  agentId: AgentId
  email: string | null
  /** The vendor's own id for the account, hashed; absent when only the email tells it. */
  accountId?: string
  /** True when the kept card originates from an external quota source (matched strictly by key). */
  external?: boolean
}

/** Whether a card has at least one ring window or balance to display in the sidebar ring. */
export function hasRingDisplay(card: PlanCard): boolean {
  return card.windows.length > 0 || balanceTotal(card.balances) !== null
}

function normalizedEmail(account: AgentAccount | null): string | null {
  if (account?.kind !== 'account') return null
  const email = account.email?.trim().toLowerCase()
  return email || null
}

export function ringCardRef(card: PlanCard): RingCardRef {
  return {
    key: card.key,
    hostId: card.hostId,
    agentId: card.agentId,
    email: normalizedEmail(card.account),
    ...(card.account?.id ? { accountId: card.account.id } : {}),
    ...(card.externalSourceTitle ? { external: true } : {}),
  }
}

/**
 * Picks the card for the compact sidebar PlanRing, never one of another agent's:
 * - A session or New session (`hasAgent`, or a `currentKey`) shows its own agent's card, or
 *   nothing when that agent reports no plan windows or balance.
 * - Any other page keeps the card last shown, matched by key or, when account metadata such as
 *   email, plan or tier fills in and shifts the key, by host and agent.
 */
export function ringCard(
  cards: readonly PlanCard[],
  currentKey: string | null,
  kept: RingCardRef | null = null,
  hasAgent = currentKey !== null,
  activeModelValue?: string | null,
): PlanCard | null {
  const displayable = cards.filter(hasRingDisplay)
  if (displayable.length === 0) return null

  if (currentKey !== null) return currentCard(displayable, currentKey, activeModelValue)
  if (hasAgent || kept === null) return null

  const keptByKey = currentCard(displayable, kept.key)
  if (keptByKey) return keptByKey
  if (kept.external) return null

  let enriched: PlanCard | null = null
  for (const card of displayable) {
    if (card.agentId !== kept.agentId || !card.hostIds.includes(kept.hostId)) continue
    const email = normalizedEmail(card.account)
    if (kept.email !== null && email !== null && email !== kept.email) continue
    const accountId = card.account?.id
    if (kept.accountId && accountId && accountId !== kept.accountId) continue
    if (!enriched || cardRank(card) > cardRank(enriched)) enriched = card
  }
  return enriched
}

/**
 * The ring's card and the one to keep for pages without an agent. A session or New session keeps
 * what it shows, so an agent without limits leaves nothing for those pages to show; any other page
 * keeps its card through a read that briefly lacks it.
 */
export function resolvePlanRingCard(
  cards: readonly PlanCard[],
  currentKey: string | null,
  kept: RingCardRef | null = null,
  hasAgent = currentKey !== null,
  activeModelValue?: string | null,
): { card: PlanCard | null; kept: RingCardRef | null } {
  const card = ringCard(cards, currentKey, kept, hasAgent, activeModelValue)
  if (card) return { card, kept: ringCardRef(card) }
  return { card: null, kept: hasAgent || currentKey !== null ? null : kept }
}

/**
 * Saved cards keep their order. Unplaced cards follow, with the current account first and the
 * rest ordered by their tightest window.
 */
export function popoverCards(
  cards: readonly PlanCard[],
  current: PlanCard | null,
  order: readonly string[],
): PlanCard[] {
  const others = cards.filter((card) => card !== current).sort((a, b) => cardRank(b) - cardRank(a))
  const ranked = current ? [current, ...others] : others
  const positions = new Map(order.map((key, index) => [key, index]))
  return ranked.sort(
    (a, b) => (positions.get(a.key) ?? order.length) - (positions.get(b.key) ?? order.length),
  )
}

/**
 * Whether a card's windows are per model group, two lengths each, as Antigravity's are: their
 * names are too long for half a row, so the card takes the whole row.
 */
export function hasModelGroups(card: PlanCard): boolean {
  return card.windows.some((w) => w.model !== null && w.window === 'five_hour')
}

/**
 * Splits a multi-pool model-group card into side-by-side pool columns in upstream first-seen
 * order, keeping each pool's sorted window order. Returns null when the card should stay on the
 * single-ring layout.
 */
export function planCardModelGroups(card: PlanCard): PlanCardModelGroup<CardWindow>[] | null {
  if (!hasModelGroups(card)) return null
  return groupPlanCardModelPools(card.windows)
}

/**
 * Whether each card in the two-column popover grid spans the full row: model-group cards always
 * do, and any single-column card left alone in its row expands to fill it so no empty half column
 * remains.
 */
export function fullWidthCards(cards: readonly PlanCard[]): boolean[] {
  const wide = cards.map(hasModelGroups)
  let pending: number | null = null
  for (let i = 0; i < wide.length; i++) {
    if (wide[i]) {
      if (pending !== null) {
        wide[pending] = true
        pending = null
      }
    } else if (pending === null) {
      pending = i
    } else {
      pending = null
    }
  }
  if (pending !== null) wide[pending] = true
  return wide
}

/** Resolves the active host filter choice against known remote hosts and saved workspaces. */
export function chosenHost(
  filter: string | null,
  hostIds: readonly string[],
  workspaces: readonly HostWorkspace[] = [],
): string | null {
  return resolveChosenHostFilter(filter, hostIds, workspaces)
}

/** "macOS 26.1" or "Windows 11" from the system as a bug report names it. */
export function systemName(system: string): string {
  return platformName(system).replace(/\s*\([^)]*\)\s*$/, '')
}

/**
 * Whether Settings needs you: an agent to sign in, or updates the card was closed on that are still
 * to do, until Settings is opened (`dot`).
 */
export function settingsAttention({
  signIn,
  dot,
  status,
  items,
  fleetPending = false,
}: {
  signIn: number
  dot: boolean
  status: UpdateStatus | null
  items: readonly UpdateItem[]
  fleetPending?: boolean
}): boolean {
  if (signIn > 0) return true
  if (!dot) return false
  const state = status?.state
  const appDismissed =
    (state?.kind === 'ready' || state?.kind === 'available') &&
    status?.dismissed === state.version &&
    !isUpdateSkipped(status, state.version)
  return (
    appDismissed ||
    fleetPending ||
    items.some((item) => item.kind === 'browser-extension' && item.skipped)
  )
}
