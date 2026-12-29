// What the menu bar panel draws, worked out from what it reads: the switches' states, the pages in
// the sidebar's order, the Routines mark, and one cell per account's plan limits.

import { resolveTrayAgentDot } from '@shared/agent-color'
import type { AgentStatus } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import type { IslandState } from '@shared/island'
import { summarizeAgentPlanLimits } from '@shared/plan-limits'
import { relaySummary, type RemoteStatus } from '@shared/remote/status'
import { isActiveRun, type RoutineRun, type RoutineView } from '@shared/routines'
import { limitReaders } from '@shared/session-groups'
import type { AddedAgent, AgentColor, SidebarPage } from '@shared/settings'
import type { AgentId, HarnessId } from '@shared/thread'
import {
  TRAY_LIMITS_STALE_MS,
  TRAY_PAGES,
  type TrayHostAgents,
  type TrayPage,
  type TraySwitchAction,
} from '@shared/tray'
import { partsTotal, type UsageSummary } from '@shared/usage'
import { strongestSignal, type RoutineSignal } from '@renderer/features/routines/signal'
import {
  addDays,
  agentColor,
  agentRows,
  dayOf,
  dayStarts,
  dayTotals,
  figures,
  fromCache,
  hourStarts,
} from '@renderer/features/usage/model'
import { usageCards, type CardRing } from '@renderer/features/usage/plan-cards'
import {
  accountCardKey,
  accountKey,
  newestReadings,
  ownKey,
  readAtOf,
  type PlanReading,
} from '@renderer/lib/plan-readings'

/** Remote access as its tile says it, in the states its page in Settings has. */
export type RemoteTile =
  | { kind: 'off' }
  | { kind: 'starting' }
  | { kind: 'on'; online: number; devices: number }
  | { kind: 'connecting' }
  | { kind: 'relay-failed' }
  | { kind: 'conflict' }
  | { kind: 'failed' }

/**
 * The tile's state from the host's report and the setting. With Kettu's cloud off, only the
 * owner's own relay counts.
 */
export function remoteTile(
  status: RemoteStatus | null,
  enabled: boolean,
  cloudOff: boolean,
): RemoteTile {
  const state = status?.state ?? 'off'
  if (state === 'failed') return { kind: 'failed' }
  if (state === 'starting' || (state === 'off' && enabled)) return { kind: 'starting' }
  if (state === 'off' || !status) return { kind: 'off' }
  const own = status.relay?.own
  const relay = cloudOff
    ? own
      ? relaySummary({ state: 'off', own })
      : null
    : relaySummary(status.relay)
  if (relay === 'conflict') return { kind: 'conflict' }
  if (relay === 'failed') return { kind: 'relay-failed' }
  if (relay === 'connecting' && status.direct.state !== 'listening') return { kind: 'connecting' }
  return { kind: 'on', online: status.online.length, devices: status.devices.length }
}

/** What the round button does in each state: on and off, or starting again after a failure. */
export function remoteAction(tile: RemoteTile): TraySwitchAction | null {
  if (tile.kind === 'failed') return 'retry'
  if (tile.kind === 'starting') return null
  return tile.kind === 'off' ? 'on' : 'off'
}

export type IslandTile =
  | { kind: 'on' }
  | { kind: 'off' }
  | { kind: 'failed'; reason: Extract<IslandState, { state: 'failed' }>['reason'] }

/** The island follows its setting; once its program stopped, it says so whatever the setting. */
export function islandTile(state: IslandState | null, enabled: boolean): IslandTile {
  if (state?.state === 'failed') return { kind: 'failed', reason: state.reason }
  return enabled ? { kind: 'on' } : { kind: 'off' }
}

export function islandAction(tile: IslandTile): TraySwitchAction {
  if (tile.kind === 'failed') return 'retry'
  return tile.kind === 'on' ? 'off' : 'on'
}

/** The panel's pages in the sidebar's order, without the ones the sidebar hides. */
export function trayPages(
  order: readonly SidebarPage[],
  hidden: readonly SidebarPage[],
): TrayPage[] {
  return order.filter(
    (page): page is TrayPage =>
      (TRAY_PAGES as readonly string[]).includes(page) && !hidden.includes(page),
  )
}

/** The Routines mark the panel draws: the sidebar's, but nothing while a routine runs. */
export type RoutineMark = Exclude<RoutineSignal, { kind: 'running' }>

export function routineMark(routines: readonly RoutineView[]): RoutineMark | null {
  const signal = strongestSignal([...routines])
  return signal?.kind === 'running' ? null : signal
}

/** A routine with a run's new status applied, as the window's routines store applies it. */
export function withRun(routine: RoutineView, run: RoutineRun): RoutineView {
  const activeRun = isActiveRun(run.status)
    ? run
    : routine.activeRun?.id === run.id
      ? null
      : routine.activeRun
  return { ...routine, activeRun }
}

/** One account's cell: its windows outermost first, or the balance it is paid from. */
export interface LimitCell {
  key: string
  agentId: AgentId
  dot: AgentColor | null
  name: string
  plan: string | null
  rings: CardRing[]
  /** The window the cell names: a used-up one, then the fullest. */
  headline: CardRing | null
  balance: { amount: number; currency: string } | null
  readAt: number | null
}

/** What the panel shows of the plan limits, and how many accounts it leaves to Usage. */
export interface LimitsView {
  cells: LimitCell[]
  more: number
  /** The newest reading, for the age said once they all stopped updating. */
  readAt: number | null
}

/** At most this many cells; past that, one fewer and a "+N" in the last place. */
const MAX_CELLS = 4

/** Readings older than this are drawn faded with their age. */
export const LIMITS_FADE_MS = 30 * 60_000

/** The agents of this computer whose accounts the panel lists. */
function shownAgents(agents: readonly AgentStatus[]): AgentStatus[] {
  return agents.filter(
    (agent) =>
      agent.registered !== false &&
      !agent.disabled &&
      !agent.hidden &&
      agent.officialDisabled !== true,
  )
}

/** The ring a cell names: unified summary primary window, switching to active resource packs when covered. */
function headlineOf(
  rings: readonly CardRing[],
  harnessId: HarnessId,
  now: number,
): CardRing | null {
  if (rings.length === 0) return null
  const summary = summarizeAgentPlanLimits(
    rings.map((ring) => ring.limit),
    { harnessId, now, keepExpired: true },
  )
  if (summary.primary) {
    const matched = rings.find((ring) => ring.limit.window === summary.primary!.window)
    if (matched) return matched
  }
  const reached = rings.filter((ring) => ring.reached && !ring.limit.extraUsage)
  if (reached.length > 0) {
    return reached.reduce((a, b) => ((b.limit.resetsAt ?? 0) > (a.limit.resetsAt ?? 0) ? b : a))
  }
  return rings.reduce<CardRing | null>((a, b) => (!a || b.percent > a.percent ? b : a), null)
}

/** Used-up accounts first, then by their fullest window; accounts with a balance alone last. */
const rank = (cell: LimitCell): number =>
  cell.headline
    ? cell.headline.reached && !cell.headline.limit.extraUsage
      ? 1000
      : cell.headline.percent
    : -1

/**
 * This computer's accounts with the newest reading of each across every connected computer, in
 * the order the panel shows them.
 */
export function limitsView(
  local: readonly AgentStatus[],
  others: readonly TrayHostAgents[],
  now: number,
  addedAgents?: readonly AddedAgent[],
): LimitsView {
  const agents = shownAgents(local)
  const readings = newestReadings([{ hostId: null, agents }, ...others])
  const { cards } = usageCards([{ hostId: null, agents }], readings, {}, {}, now)
  const byId = new Map(agents.map((agent) => [agent.id, agent]))
  const cells: LimitCell[] = []
  for (const card of cards) {
    const wallets = card.balances ?? []
    const first = wallets[0]
    if (card.rings.length === 0 && !first) continue
    cells.push({
      key: card.key,
      agentId: card.agentId,
      dot: resolveTrayAgentDot(card.agentId, byId, addedAgents),
      name: card.name,
      plan: card.plan,
      rings: card.rings,
      headline: headlineOf(card.rings, card.harnessId, now),
      balance:
        card.rings.length === 0 && first
          ? {
              amount: wallets
                .filter((wallet) => wallet.currency === first.currency)
                .reduce((sum, wallet) => sum + wallet.amount, 0),
              currency: first.currency,
            }
          : null,
      readAt: card.readAt,
    })
  }
  const ordered = cells
    .map((cell, index) => ({ cell, index }))
    .sort((a, b) => rank(b.cell) - rank(a.cell) || a.index - b.index)
    .map(({ cell }) => cell)
  const shown = ordered.length > MAX_CELLS ? ordered.slice(0, MAX_CELLS - 1) : ordered
  const times = cells.flatMap((cell) => (cell.readAt === null ? [] : [cell.readAt]))
  return {
    cells: shown,
    more: ordered.length - shown.length,
    readAt: times.length > 0 ? Math.max(...times) : null,
  }
}

/**
 * The accounts an opening may read again, each with the agent to read it through: those whose
 * newest reading anywhere is `TRAY_LIMITS_STALE_MS` old or more, or that were never read. Only
 * agents already running are asked, so no agent starts for it.
 */
export function dueReads(
  local: readonly AgentStatus[],
  others: readonly TrayHostAgents[],
  now: number,
): Map<string, AgentId> {
  const agents = shownAgents(local)
  const readings: Map<string, PlanReading> = newestReadings([{ hostId: null, agents }, ...others])
  const byId = new Map(agents.map((agent) => [agent.id, agent]))
  const due = new Map<string, AgentId>()
  for (const agentId of limitReaders(agents)) {
    const agent = byId.get(agentId)!
    const account = accountKey(agent)
    const key = account === null ? ownKey(null, agent.id) : accountCardKey(account)
    if (due.has(key)) continue
    const readAt =
      account === null ? readAtOf(agent.limits) : (readings.get(account)?.readAt ?? null)
    if (readAt === null || now - readAt >= TRAY_LIMITS_STALE_MS) due.set(key, agentId)
  }
  return due
}

export type TrayUsageRange = 'today' | '7d'

export interface TrayUsageBar {
  key: string
  from: number
  to: number
  value: number
  cost: number | null
  tokens: number
  peak: boolean
}

export interface TrayUsageAgentRow {
  agentId: AgentId
  name: string
  dot: AgentColor | null
  color: string
  tokens: number
  cost: number | null
  share: number
}

export interface TrayUsageView {
  empty: boolean
  /** True when tokens exist in the range but none of the models have a known price. */
  unpricedOnly: boolean
  /** The window unit for the whole chart; cost only when every token in the range is priced. */
  unit: 'cost' | 'tokens'
  /** Tokens from models without a known price, excluded from `cost`. */
  unpricedTokens: number
  cost: number | null
  tokens: number
  turns: number
  requests: number
  cachePct: number | null
  cacheSaved: number
  bars: TrayUsageBar[]
  agents: TrayUsageAgentRow[]
}

/** Local day boundaries for the tray's Today (hourly) and 7-day summaries. */
export function trayUsageBounds(now: number): {
  todayStart: number
  todayEnd: number
  todayHours: number[]
  weekStart: number
  weekDays: number[]
} {
  const todayStart = dayOf(now)
  const todayEnd = addDays(todayStart, 1)
  const weekStart = addDays(todayStart, -6)
  return {
    todayStart,
    todayEnd,
    todayHours: hourStarts({ from: todayStart, to: todayEnd }),
    weekStart,
    weekDays: dayStarts({ from: weekStart, to: todayEnd }),
  }
}

const HARNESS_FALLBACK_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  cursor: 'Cursor',
  copilot: 'Copilot',
  pi: 'Pi',
}

function agentDisplayName(agentId: AgentId, byId: ReadonlyMap<AgentId, AgentStatus>): string {
  const found = byId.get(agentId)
  if (found?.name) return found.name
  const harness = harnessOf(agentId)
  return HARNESS_FALLBACK_NAMES[harness] ?? harness
}

/**
 * Collapses the day's hourly buckets into 7 compact 3-hour bars (with the trailing bucket covering
 * the final 6 hours so all 24 hours are represented neatly in 7 columns).
 */
function buildTodayBars(
  hoursSummary: UsageSummary | null,
  hours: readonly number[],
  useCost: boolean,
): TrayUsageBar[] {
  const count = 7
  const buckets = Array.from({ length: count }, (_, idx) => {
    const startIdx = idx * 3
    const endIdx = idx === count - 1 ? hours.length - 1 : Math.min(hours.length - 1, startIdx + 3)
    return {
      key: `h-${idx}`,
      from: hours[startIdx] ?? 0,
      to: hours[endIdx] ?? 0,
      tokens: 0,
      cost: 0,
      priced: false,
    }
  })

  if (hoursSummary) {
    for (const row of hoursSummary.days) {
      const idx = Math.min(count - 1, Math.floor(row.day / 3))
      const bucket = buckets[idx]
      if (!bucket) continue
      bucket.tokens += partsTotal(row)
      if (row.cost !== null) {
        bucket.cost += row.cost
        bucket.priced = true
      }
    }
  }

  let peakValue = 0
  let peakIndex = -1
  const scored = buckets.map((bucket, idx) => {
    const value = useCost ? bucket.cost : bucket.tokens
    if (value > peakValue) {
      peakValue = value
      peakIndex = idx
    }
    return { bucket, value }
  })

  return scored.map(({ bucket, value }, idx) => ({
    key: bucket.key,
    from: bucket.from,
    to: bucket.to,
    value,
    cost: bucket.priced ? bucket.cost : null,
    tokens: bucket.tokens,
    peak: idx === peakIndex && peakValue > 0,
  }))
}

function buildWeekBars(
  weekSummary: UsageSummary | null,
  starts: readonly number[],
  useCost: boolean,
): TrayUsageBar[] {
  const dayCount = Math.max(0, starts.length - 1)
  const totals = weekSummary ? dayTotals(weekSummary, [...starts], 'all') : []
  let peakValue = 0
  let peakIndex = -1
  const items = Array.from({ length: dayCount }, (_, idx) => {
    const day = totals[idx]
    const tokens = day?.total ?? 0
    const cost = day?.parts.cost ?? null
    const value = useCost ? (cost ?? 0) : tokens
    if (value > peakValue) {
      peakValue = value
      peakIndex = idx
    }
    return {
      key: `d-${idx}`,
      from: starts[idx]!,
      to: starts[idx + 1]!,
      value,
      cost,
      tokens,
    }
  })
  return items.map((item, idx) => ({
    ...item,
    peak: idx === peakIndex && peakValue > 0,
  }))
}

/** Builds the Usage widget's view model from real host `usage.summary` responses. */
export function buildTrayUsageView(
  range: TrayUsageRange,
  weekSummary: UsageSummary | null,
  todayHoursSummary: UsageSummary | null,
  agents: readonly AgentStatus[],
  now: number,
  addedAgents?: readonly AddedAgent[],
): TrayUsageView {
  const bounds = trayUsageBounds(now)
  const activeSummary = range === 'today' ? todayHoursSummary : weekSummary
  const starts = range === 'today' ? bounds.todayHours : bounds.weekDays
  const span =
    range === 'today'
      ? { from: bounds.todayStart, to: bounds.todayEnd }
      : { from: bounds.weekStart, to: bounds.todayEnd }

  if (!activeSummary) {
    return {
      empty: true,
      unpricedOnly: false,
      unit: 'cost',
      unpricedTokens: 0,
      cost: null,
      tokens: 0,
      turns: 0,
      requests: 0,
      cachePct: null,
      cacheSaved: 0,
      bars:
        range === 'today'
          ? buildTodayBars(null, bounds.todayHours, true)
          : buildWeekBars(null, bounds.weekDays, true),
      agents: [],
    }
  }

  const totals = dayTotals(activeSummary, starts, 'all')
  const fig = figures(totals, span, 'cost', 'computer')
  const totalTokens = fig.tokens
  const empty = totalTokens <= 0 && fig.parts.requests <= 0
  const cost = fig.parts.cost
  const unpricedTokens = fig.parts.unpricedTokens
  const unpricedOnly = totalTokens > 0 && cost === null
  const useCost = cost !== null && unpricedTokens === 0
  const cache = fromCache(fig.parts)

  const byId = new Map(agents.map((a) => [a.id, a]))
  const order = agents.map((a) => a.id)
  const metric = useCost ? 'cost' : 'tokens'
  const rows = agentRows(activeSummary, 'all', metric, 'computer')
  const costRows = useCost
    ? null
    : new Map(agentRows(activeSummary, 'all', 'cost', 'computer').map((row) => [row.key, row]))
  const top = rows.slice(0, 3)
  const topBasis = top.reduce((sum, r) => sum + (r.value ?? r.total), 0)

  const agentItems: TrayUsageAgentRow[] = top.map((row) => {
    const id = row.key as AgentId
    const basis = row.value ?? row.total
    const share = topBasis > 0 ? Math.max(4, Math.round((basis / topBasis) * 100)) : 33
    return {
      agentId: id,
      name: agentDisplayName(id, byId),
      dot: resolveTrayAgentDot(id, byId, addedAgents),
      color: agentColor(id, order),
      tokens: row.total,
      cost: useCost ? row.value : (costRows?.get(row.key)?.value ?? null),
      share,
    }
  })

  const bars =
    range === 'today'
      ? buildTodayBars(todayHoursSummary, bounds.todayHours, useCost)
      : buildWeekBars(weekSummary, bounds.weekDays, useCost)

  return {
    empty,
    unpricedOnly,
    unit: useCost ? 'cost' : 'tokens',
    unpricedTokens,
    cost,
    tokens: totalTokens,
    turns: fig.parts.turns,
    requests: fig.parts.requests,
    cachePct: cache.perHundred,
    cacheSaved: fig.parts.cacheSaved,
    bars,
    agents: agentItems,
  }
}

export type TrayRoutinesSummary =
  | { kind: 'running'; name: string; count: number; nextRunAt: number | null }
  | { kind: 'waiting'; count: number; nextRunAt: number | null }
  | { kind: 'failed'; count: number; name: string | null; nextRunAt: number | null }
  | { kind: 'idle'; activeCount: number; nextRunAt: number | null }

/** Summarizes the Routines list into the single strongest signal for the Routines widget. */
export function routinesSummary(routines: readonly RoutineView[]): TrayRoutinesSummary {
  let nextRunAt: number | null = null
  let activeCount = 0
  let waitingCount = 0
  let failedCount = 0
  let failedName: string | null = null
  const running: RoutineView[] = []

  for (const routine of routines) {
    if (routine.state === 'on') activeCount++
    if (routine.nextRunAt !== null && (nextRunAt === null || routine.nextRunAt < nextRunAt)) {
      nextRunAt = routine.nextRunAt
    }
    if (routine.activeRun?.status === 'waiting') waitingCount++
    if (routine.activeRun?.status === 'running') running.push(routine)
    if (routine.state !== 'off' && routine.unseen.failed > 0) {
      failedCount += routine.unseen.failed
      failedName ??= routine.name
    }
  }

  if (waitingCount > 0) return { kind: 'waiting', count: waitingCount, nextRunAt }
  if (running.length > 0) {
    return { kind: 'running', name: running[0]!.name, count: running.length, nextRunAt }
  }
  if (failedCount > 0) return { kind: 'failed', count: failedCount, name: failedName, nextRunAt }
  return { kind: 'idle', activeCount, nextRunAt }
}
