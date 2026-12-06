import type { AccountStatus } from '@shared/account'
import type { AgentAccount, PlanLimit, ProviderBalance } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import type { HostConnection } from '@shared/remote/hosts'
import type { UpdateStatus } from '@shared/updates'
import { platformName } from '@shared/platform'
import { windowParts } from '@shared/plan-limits'
import { planName } from '@shared/session-groups'
import type { UpdateItem } from '@renderer/features/updates/card-model'
import { limitLevel, orderPlanWindows, type LimitLevel } from '@renderer/lib/plan-limit'
import type { AccountAgent, CardResets } from '@renderer/lib/plan-readings'
import { planTier } from '@renderer/lib/plan-tier'
import { THIS_COMPUTER } from '@renderer/stores/view'

export { joinPlanTier, planTier } from '@renderer/lib/plan-tier'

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

/** The windows a card draws as rings, ordered from shortest to longest. */
const RING_WINDOWS = ['five_hour', 'seven_day', 'monthly'] as const
export type RingWindow = (typeof RING_WINDOWS)[number]

/** OpenCode Go's rolling window is its 5-hour one. */
const RING_OF: Readonly<Record<string, RingWindow>> = {
  five_hour: 'five_hour',
  rolling: 'five_hour',
  seven_day: 'seven_day',
  weekly: 'seven_day',
  monthly: 'monthly',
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
  agentName: string
  /** The agent's name, or for OpenCode the provider's. */
  name: string
  /** The plan without its brand, such as "Ultra"; null when it is unknown. */
  tier: string | null
  /** Display order, outermost ring first. */
  windows: CardWindow[]
  /** Every window and the plan, for the card's details. */
  limits: PlanLimit[]
  balances: ProviderBalance[]
  account: AgentAccount | null
  /** The account's reset credits; null when it holds none or none could be read. */
  resets: CardResets | null
  /**
   * True when multiple shown hosts report unidentified cards for this harness and the compact
   * surface focused onto this host's card.
   */
  hostScoped: boolean
}

function cardWindows(limits: readonly PlanLimit[], now: number): CardWindow[] {
  const rings: CardWindow[] = []
  for (const limit of limits) {
    const scoped = /^(seven_day|five_hour)_/.exec(limit.window)?.[1] as RingWindow | undefined
    const window = scoped ?? RING_OF[limit.window]
    if (!window || limit.usedPercent === null) continue
    const id = scoped ? limit.window : window
    if (rings.some((ring) => ring.id === id)) continue
    const stale = limit.resetsAt !== null && limit.resetsAt <= now
    const model = scoped
      ? (windowParts(limit).scope ??
        /^(?:Weekly|5-hour) · (.+)$/.exec(limit.label)?.[1] ??
        limit.label)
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
      agentName: entry.agent.name,
      name: planName(entry.agent.harnessName, name),
      tier: null,
      windows,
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
            agentName: agent.name,
            name: planName(agent.harnessName, provider.name),
            tier: null,
            windows,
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
    const balances = agent.balances ?? []
    if (windows.length === 0 && balances.length === 0) return []
    return [
      {
        key,
        hostId,
        hostIds,
        agentId: agent.id,
        agentName: agent.name,
        name,
        tier: planTier(agent.account),
        windows,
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

/** A card's tightest window, a reached or red one first, which orders the cards. */
export function tightestWindow(card: PlanCard): CardWindow {
  return card.windows.reduce((a, b) => (windowRank(b) > windowRank(a) ? b : a))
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
 * The card of the account `key` names: its own, or for an OpenCode agent the tightest of its
 * providers'. Null when the account reports no plan windows.
 */
export function currentCard(cards: readonly PlanCard[], key: string): PlanCard | null {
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
): PlanCard | null {
  const displayable = cards.filter(hasRingDisplay)
  if (displayable.length === 0) return null

  if (currentKey !== null) return currentCard(displayable, currentKey)
  if (hasAgent || kept === null) return null

  const keptByKey = currentCard(displayable, kept.key)
  if (keptByKey) return keptByKey

  let enriched: PlanCard | null = null
  for (const card of displayable) {
    if (card.agentId !== kept.agentId || !card.hostIds.includes(kept.hostId)) continue
    const email = normalizedEmail(card.account)
    if (kept.email !== null && email !== null && email !== kept.email) continue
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
): { card: PlanCard | null; kept: RingCardRef | null } {
  const card = ringCard(cards, currentKey, kept, hasAgent)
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

/** The host choice the menu checks: one host by its filter value, or null for every host. */
export function chosenHost(filter: string | null, hostIds: readonly string[]): string | null {
  if (filter === null || filter === THIS_COMPUTER) return filter
  return hostIds.includes(filter) ? filter : null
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
}: {
  signIn: number
  dot: boolean
  status: UpdateStatus | null
  items: readonly UpdateItem[]
}): boolean {
  if (signIn > 0) return true
  if (!dot) return false
  const state = status?.state
  const appDismissed =
    (state?.kind === 'ready' || state?.kind === 'available') && status?.dismissed === state.version
  return appDismissed || items.some((item) => item.kind === 'harness' && item.skipped)
}

/** 侧边栏左下角主机次行的状态圆点类型。 */
export type AccountHostDotState = HostConnection['state']

/** 侧边栏左下角账号次行的结构化展示数据。 */
export type AccountHostMeta =
  | { kind: 'none' }
  | { kind: 'text'; label: string; title: string }
  | { kind: 'all'; label: string; title: string }
  | {
      kind: 'host'
      label: string
      title: string
      platform: string
      dotState: AccountHostDotState | null
    }

/**
 * 解析侧边栏左下角账号次行应展示的主机名、操作系统图标与状态圆点：
 * - 单选远端主机时只显示纯机器名 + 系统图标 + 状态圆点，完整路由或离线时长放入悬停提示；
 * - 选中全部主机时显示全部主机标签与堆叠图标；
 * - 选中本机时展示系统图标，配置了其他主机时补绿色在线圆点以统一状态语言。
 */
export function resolveAccountHostMeta({
  plain,
  isHosted,
  cloudOff,
  filter,
  otherHostCount,
  selfName,
  localPlatform,
  allHostsLabel,
  selfHostedLabel,
  onlineLabel,
  remoteHost,
  remoteDetail,
}: {
  plain: boolean
  isHosted: boolean
  cloudOff: boolean
  filter: string | null
  otherHostCount: number
  selfName: string
  localPlatform: string
  allHostsLabel: string
  selfHostedLabel: string
  onlineLabel: string
  remoteHost: { name: string; platform: string; connection: HostConnection } | null
  remoteDetail?: string
}): AccountHostMeta {
  if (plain) return { kind: 'none' }
  if (isHosted) {
    return {
      kind: 'host',
      label: selfName,
      title: selfName,
      platform: localPlatform,
      dotState: null,
    }
  }
  if (remoteHost) {
    return {
      kind: 'host',
      label: remoteHost.name,
      title: remoteDetail ? `${remoteHost.name} · ${remoteDetail}` : remoteHost.name,
      platform: remoteHost.platform,
      dotState: remoteHost.connection.state,
    }
  }
  if (filter === null && otherHostCount > 0) {
    return { kind: 'all', label: allHostsLabel, title: allHostsLabel }
  }
  if (cloudOff) {
    return { kind: 'text', label: selfHostedLabel, title: selfHostedLabel }
  }
  return {
    kind: 'host',
    label: selfName,
    title: otherHostCount > 0 ? `${selfName} · ${onlineLabel}` : selfName,
    platform: localPlatform,
    dotState: otherHostCount > 0 ? 'online' : null,
  }
}
