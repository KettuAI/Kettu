import type { AgentStatus, PlanLimit, ProviderBalance } from '@shared/agent-host'
import type { AgentId, HarnessId } from '@shared/thread'
import { isNonSubscriptionAccount, windowParts } from '@shared/plan-limits'
import { joinPlanTier, planTier } from '@renderer/lib/plan-tier'
import { planName } from '@shared/session-groups'
import { limitLevel, orderPlanWindows, type LimitLevel } from '@renderer/lib/plan-limit'
import {
  accountCardKey,
  accountKey,
  mergeSubscriptionAccount,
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
      .map((limit) => ({
        item: limit,
        scope: windowParts(limit).scope,
        length: windowLength(limit.window) ?? -1,
        perModel: perModel(limit.window),
      })),
  )
  return ordered.map((limit) => {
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
 * Whether plan-limit reading was disabled on an older host that still exposed a per-agent toggle.
 */
function isLimitsOff(agent: AgentStatus): boolean {
  return agent.limitsOff === true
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

/** 按模型组拆分后的卡片分区，与移动端 PlanCardView / C v3 保持一致。 */
export interface CardSection {
  /** 双栏宽卡中的模型组名称（如 Gemini / Claude and GPT）；单卡为 null。 */
  heading: string | null
  rings: CardRing[]
}

/**
 * 将卡片内的窗口按模型组拆分为单卡或双栏宽卡：
 * 当某模型组拥有多个周期窗口（如 Antigravity 的 7 天 + 5 小时）时拆为多个分区独立绘环，
 * 避免 4 层同心圆混叠与模型名截断；否则保持单区列表。
 */
export function cardSections(rings: readonly CardRing[]): {
  double: boolean
  sections: CardSection[]
} {
  const groups: { key: string; scope: string | null; rings: CardRing[] }[] = []
  for (const ring of rings) {
    const scope = windowParts(ring.limit).scope
    const key = scope?.trim().toLowerCase() ?? ''
    let group = groups.find((item) => item.key === key)
    if (!group) {
      group = { key, scope, rings: [] }
      groups.push(group)
    }
    group.rings.push(ring)
  }
  const double = groups.some((group) => group.scope !== null && group.rings.length > 1)
  if (!double) {
    return {
      double: false,
      sections: [{ heading: null, rings: [...rings] }],
    }
  }
  return {
    double: true,
    sections: groups.map((group) => ({
      heading: group.scope,
      rings: group.rings,
    })),
  }
}

/** 计算合并后两份卡片状态的更健康/优先状态：已有有效读数恒为 ready，不被休眠或失败副配置拉垮。 */
function mergeCardState(current: CardState, candidate: CardState, hasData: boolean): CardState {
  if (hasData) return 'ready'
  if (current === 'ready' || candidate === 'ready') return 'ready'
  if (current === 'reading' || candidate === 'reading') return 'reading'
  if (current === 'failed' || candidate === 'failed') return 'failed'
  return 'notYet'
}

/**
 * 套餐限额页卡片构建（白名单零空卡 + 同账号稳定合并 + 同名邮箱消歧）：
 * - 只有确实拥有官方额度/余额，或已明确登录官方订阅且处于首轮读取/报错的账号才生成卡片；
 * - 走第三方模型、静态服务商、API Key、网关、外部云商或未登录的配置绝不画空卡，直接静默略过；
 * - 仅架构原生不支持套餐限额且有用量记录的智能体（如 Pi）进入 `unreported` 轻提示。
 */
export function usageCards(
  hosts: readonly HostAgentList[],
  readings: ReadonlyMap<string, PlanReading>,
  /** Each host's agents with usage, by host id, '' for this computer. */
  used: Readonly<Record<string, readonly AgentId[]>>,
  reads: Readonly<Partial<Record<string, LimitRead>>>,
  now: number,
): { cards: UsageCard[]; unreported: AgentStatus[]; limitsOff: AgentStatus[] } {
  const cards: UsageCard[] = []
  const cardAccounts = new Map<string, AgentStatus['account']>()
  const unreportedCandidates: AgentStatus[] = []
  const limitsOffCandidates: AgentStatus[] = []
  // 未能识别稳定身份的卡片按组记录，用于在多主机同时出现时补充电脑名标签。
  const unidentifiedGroups: { card: UsageCard; group: string }[] = []
  for (const { hostId, agents } of hosts) {
    const usedHere = used[hostId ?? ''] ?? []
    for (const agent of agents) {
      const place = { hostId, agentId: agent.id, agentName: agent.name }
      // OpenCode 仅对已产出限额或明确报错的 provider 生成卡片，纯余额型 provider 留在设置页。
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
      const hasData = limits.length > 0 || balances.length > 0
      const nonSubscription = isNonSubscriptionAccount(agent.account)
      const customProviderOnly =
        agent.usesCustomProvider === true && agent.account?.kind !== 'account'

      // 1. 第三方模型、静态服务商、API Key、网关、外部云商或未登录：无数据时静默跳过，不画空卡也不刷顶部噪音。
      if (!hasData && (nonSubscription || customProviderOnly)) {
        continue
      }

      // 2. 架构本身不支持上报套餐限额（如 Pi）或旧主机关闭限额读取：仅在有用量时收入轻提示。
      if (!hasData && !agent.capabilities.reports) {
        if (usedHere.includes(agent.id)) {
          if (isLimitsOff(agent)) {
            limitsOffCandidates.push(agent)
          } else {
            unreportedCandidates.push(agent)
          }
        }
        continue
      }

      const key = account === null ? ownKey(hostId, agent.id) : accountCardKey(account)
      const read = reads[key]
      const rings = cardRings(limits, now)
      const hasActiveReadOrError =
        read === 'reading' || read === 'failed' || Boolean(agent.limitsError)
      const isSignedInOfficial = agent.account?.kind === 'account'

      // 3. 白名单零空卡准入：历史 used 不再把无数据、非读取中/非报错的账号硬拉成大空卡；
      //    若默认路由指向静态第三方服务商（双栖配置）且没有读出官方额度，也不展示占位空卡。
      const eligible =
        hasData || (isSignedInOfficial && !agent.usesCustomProvider && hasActiveReadOrError)
      if (!eligible) continue

      const candidateState: CardState =
        rings.length > 0 || balances.length > 0
          ? read === 'failed'
            ? 'failed'
            : 'ready'
          : read === 'failed' || Boolean(agent.limitsError)
            ? 'failed'
            : read === 'reading'
              ? 'reading'
              : 'notYet'

      const same = cards.find((card) => card.key === key)
      if (same) {
        same.places.push(place)
        same.resets = newerResets(same.resets, resetsOf(agent, hostId))
        if ((same.balances?.length ?? 0) === 0 && balances.length > 0) {
          same.balances = balances
        }
        const mergedAccount = mergeSubscriptionAccount(cardAccounts.get(key) ?? null, agent.account)
        cardAccounts.set(key, mergedAccount)
        const signedIn = mergedAccount?.kind === 'account' ? mergedAccount : null
        same.email = account === null ? null : (signedIn?.email ?? same.email)
        same.plan = signedIn ? joinPlanTier(signedIn.label, signedIn.tier) : same.plan
        same.tier = planTier(mergedAccount) ?? same.tier
        same.state = mergeCardState(
          same.state,
          candidateState,
          same.rings.length > 0 || (same.balances?.length ?? 0) > 0,
        )
        continue
      }

      const signedIn = agent.account?.kind === 'account' ? agent.account : null
      const card: UsageCard = {
        key,
        agentId: agent.id,
        harnessId: agent.harnessId,
        hostId,
        name: agent.name,
        email: account === null ? null : (signedIn?.email ?? null),
        plan: signedIn ? joinPlanTier(signedIn.label, signedIn.tier) : null,
        tier: planTier(agent.account),
        rings,
        balances,
        state: candidateState,
        readAt: readAtOf(limits),
        places: [place],
        resets: resetsOf(agent, hostId),
        showHostLabel: false,
      }
      cards.push(card)
      cardAccounts.set(key, agent.account)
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
  // 同一张卡跨多个不同名 Profile 合并时，切为多处共识的邮箱展示。
  for (const card of cards) {
    const email = card.email?.trim()
    if (email && new Set(card.places.map((place) => place.agentName)).size > 1) card.name = email
  }
  // 多个独立账号若存在重名（如两张都叫 Claude Code），同名卡片有邮箱的一律改显邮箱消歧。
  const nameCounts = new Map<string, number>()
  for (const card of cards) {
    const normalized = normalizeName(card.name)
    nameCounts.set(normalized, (nameCounts.get(normalized) ?? 0) + 1)
  }
  for (const card of cards) {
    const email = card.email?.trim()
    if (email && (nameCounts.get(normalizeName(card.name)) ?? 0) > 1) {
      card.name = email
    }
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

/** 窗口已过比例门槛（至少经过 15% 周期才做线性外推，降低初期突发用量的误报率）。 */
const PACE_FROM = 0.15
/** 预计提前用完预警的最低已用比例（至少消耗 40% 才预警，避免低占用时制造恐慌）。 */
const PACE_MIN_USED = 40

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
 * 计算窗口消耗速率与预计耗尽时刻；仅在周期已过至少 15% 且已用至少 40% 时给出 `outAt` 预警，
 * 避免周期刚起步时因为少量突发请求误报“即将用完”。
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
    used >= PACE_MIN_USED && used < 100 && projected > 100
      ? now + ((100 - used) / used) * elapsed
      : null
  return { passed, projected, outAt: outAt !== null && outAt < limit.resetsAt ? outAt : null }
}

/** 套餐限额卡片的排序方式：默认按主机/智能体顺序，或按风险从高到低排序。 */
export type PlanCardSort = 'default' | 'risk'

/** 计算单张卡片的风险评分元组：已用尽优先 > 最快用完 > 最高占比。 */
function cardRiskScore(card: UsageCard, now: number): [number, number, number] {
  const reached = card.rings.some((ring) => ring.reached) ? 1 : 0
  let soonestOut = Infinity
  let maxPercent = 0
  for (const ring of card.rings) {
    if (ring.percent > maxPercent) maxPercent = ring.percent
    if (!ring.reached) {
      const outAt = windowPace(ring.limit, now)?.outAt
      if (outAt != null && outAt < soonestOut) soonestOut = outAt
    }
  }
  return [reached, soonestOut, maxPercent]
}

/**
 * 按 C v3 布局顺序排列卡片：双栏宽卡在前、单卡在后；
 * 当启用风险排序时，在双卡组和单卡组内部分别按风险从高到低排序。
 */
export function orderCardsForGrid(
  cards: readonly UsageCard[],
  sort: PlanCardSort,
  now: number,
): { card: UsageCard; sections: CardSection[]; double: boolean }[] {
  const annotated = cards.map((card, index) => {
    const { double, sections } = cardSections(card.rings)
    return { card, sections, double, index }
  })
  const compare = (a: (typeof annotated)[number], b: (typeof annotated)[number]): number => {
    if (sort !== 'risk') return a.index - b.index
    const [aReached, aOut, aPct] = cardRiskScore(a.card, now)
    const [bReached, bOut, bPct] = cardRiskScore(b.card, now)
    if (aReached !== bReached) return bReached - aReached
    if (aOut !== bOut) return aOut - bOut
    if (aPct !== bPct) return bPct - aPct
    return a.index - b.index
  }
  const doubles = annotated.filter((item) => item.double).sort(compare)
  const singles = annotated.filter((item) => !item.double).sort(compare)
  return [...doubles, ...singles].map(({ card, sections, double }) => ({
    card,
    sections,
    double,
  }))
}

/** A window of a card that resets soon, for the header summary or legacy callers. */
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

/**
 * 为区块标题栏挑出唯一一条“最近重置”摘要：
 * 优先选择已产生消耗（percent > 0 或 reached）且最早重置的窗口，避免拿 0% 未使用窗口抢头条；
 * 若全部窗口均为 0%，则兜底取全局最近重置的一条。
 */
export function nearestReset(cards: readonly UsageCard[], now: number): ResetAhead | null {
  const candidates: ResetAhead[] = []
  for (const card of cards) {
    for (const ring of card.rings) {
      const at = ring.limit.resetsAt
      if (at === null || at <= now) continue
      candidates.push({ key: `${card.key}\n${ring.limit.window}`, card, ring, at })
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => a.at - b.at)
  return candidates.find((item) => item.ring.reached || item.ring.percent > 0) ?? candidates[0]!
}
