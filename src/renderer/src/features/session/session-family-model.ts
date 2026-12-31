import type { TFunction } from 'i18next'
import type { SessionSummary, SessionUsageItem } from '@shared/agent-host'
import { effectiveContextWindow } from '@shared/context'
import {
  FINISHED_FILTER_THRESHOLD,
  FINISHED_PAGE_SIZE,
  archivableFinishedCount,
  currentAndAncestorIds,
  familyMemberStatus,
  filterFinishedSubagents,
  isActiveFamilyMemberStatus,
  isFinishedFamilyMember,
  isFinishedSubagent,
  paginateFinishedSubagents,
  partitionFamilyMembers,
  type FamilyMemberStatus,
} from '@shared/session-family-finished'
import { subagentRunning } from '@shared/session-groups'
import type { SessionUsage, SessionUsageCost } from '@shared/thread'
import {
  hasKnownSessionTokens,
  hasValidSessionCost,
  isUsageExemptWorkflowContainer,
  mergeMemberUsageSource,
  rollupSessionCosts,
  type CurrencyAmount,
  type MemberUsageState,
  type SessionCostRollup,
  type UsageLoadState,
} from '@shared/turn-usage'
import { hostAt } from '@renderer/lib/host'
import { childSummaries, hostOfSession } from '@renderer/stores/sessions'

export type { CurrencyAmount, FamilyMemberStatus, MemberUsageState, UsageLoadState }
export {
  FINISHED_FILTER_THRESHOLD,
  FINISHED_PAGE_SIZE,
  archivableFinishedCount,
  currentAndAncestorIds,
  familyMemberStatus,
  filterFinishedSubagents,
  isActiveFamilyMemberStatus,
  isFinishedFamilyMember,
  isFinishedSubagent,
  paginateFinishedSubagents,
  partitionFamilyMembers,
}

export interface SessionFamilyMember {
  summary: SessionSummary
  /** Nesting depth under the family root (0 for root, 1 for direct children, etc.). */
  depth: number
  isRoot: boolean
  isCurrent: boolean
  isDirectParent: boolean
  status: FamilyMemberStatus
}

export interface FamilyActivity {
  waitingCount: number
  errorCount: number
  runningCount: number
  backgroundCount: number
  startingCount: number
  hasActive: boolean
}

export interface SessionFamily {
  root: SessionSummary
  current: SessionSummary
  /** Direct parent of `current` when present in the store; null for root sessions. */
  parent: SessionSummary | null
  members: SessionFamilyMember[]
  /** Number of descendants under the family root (`members.length - 1`). */
  childCount: number
  activity: FamilyActivity
}

export interface FamilyUsageRollup {
  memberCount: number
  loadingCount: number
  errorCount: number
  tokens: {
    /** Sum of known `tokens.total`, or null when no member has known token data. */
    total: number | null
    /** Sum of known total input (`input + cacheRead + cacheWrite`), or null when none. */
    input: number | null
    /** Sum of known `tokens.output`, or null when none. */
    output: number | null
    /** Sum of known `tokens.cacheRead`, or null when no member reported cache reads. */
    cacheRead: number | null
    /** Sum of known `tokens.cacheWrite`, or null when no member reported cache writes. */
    cacheWrite: number | null
    knownCount: number
    missingCount: number
    partial: boolean
  }
  cost: SessionCostRollup
  /** Settled members missing both token totals and cost data. */
  missingBothCount: number
  /** True when the exact same settled subset is missing both tokens and cost. */
  sameMissingSet: boolean
}

/** Aggregates active/waiting/error counts across family members. */
export function summarizeFamilyActivity(
  members: readonly Pick<SessionFamilyMember, 'status'>[],
): FamilyActivity {
  let waitingCount = 0
  let errorCount = 0
  let runningCount = 0
  let backgroundCount = 0
  let startingCount = 0
  for (const member of members) {
    switch (member.status) {
      case 'waiting':
        waitingCount++
        break
      case 'error':
        errorCount++
        break
      case 'running':
        runningCount++
        break
      case 'background':
        backgroundCount++
        break
      case 'starting':
        startingCount++
        break
      default:
        break
    }
  }
  return {
    waitingCount,
    errorCount,
    runningCount,
    backgroundCount,
    startingCount,
    hasActive: waitingCount > 0 || runningCount > 0 || backgroundCount > 0 || startingCount > 0,
  }
}

function compareSiblingOrder(a: SessionSummary, b: SessionSummary): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id.localeCompare(b.id)
}

const EMPTY_FAMILY_MEMBERS: readonly SessionSummary[] = Object.freeze([])

/**
 * Selects only the summaries belonging to `currentId`'s family (or a shared empty array for
 * standalone sessions). Used with `useShallow` so unrelated session updates do not re-render
 * `SessionHeader`.
 */
export function selectSessionFamilyMembers(
  byId: Readonly<Record<string, SessionSummary>>,
  currentId: string,
): readonly SessionSummary[] {
  const current = byId[currentId]
  if (!current) return EMPTY_FAMILY_MEMBERS

  const hasParent = Boolean(current.parentId && byId[current.parentId])
  if (!hasParent && childSummaries(byId, current.id).length === 0) return EMPTY_FAMILY_MEMBERS

  const ancestors = new Set<string>([current.id])
  let root = current
  while (root.parentId && byId[root.parentId] && !ancestors.has(root.parentId)) {
    root = byId[root.parentId]!
    ancestors.add(root.id)
  }

  const rootArchived = root.archivedAt !== null
  const includeMember = (candidate: SessionSummary): boolean => {
    if (candidate.prepared && candidate.id !== current.id) return false
    if (!rootArchived && candidate.archivedAt !== null && !ancestors.has(candidate.id)) {
      return false
    }
    return true
  }

  const out: SessionSummary[] = []
  const visited = new Set<string>()
  const visit = (node: SessionSummary): void => {
    if (visited.has(node.id)) return
    visited.add(node.id)
    out.push(node)
    const rawKids = childSummaries(byId, node.id)
    if (rawKids.length === 0) return
    const kids = rawKids.length > 1 ? [...rawKids].sort(compareSiblingOrder) : rawKids
    for (const child of kids) {
      if (includeMember(child)) visit(child)
    }
  }
  visit(root)

  return out.length <= 1 ? EMPTY_FAMILY_MEMBERS : out
}

/** Builds a `SessionFamily` from the pre-selected family member summaries. */
export function buildSessionFamily(
  summaries: readonly SessionSummary[],
  currentId: string,
): SessionFamily | null {
  if (summaries.length <= 1) return null
  const byId: Record<string, SessionSummary> = {}
  for (const item of summaries) byId[item.id] = item
  const current = byId[currentId]
  if (!current) return null

  const root = summaries[0]!
  const childrenByParent = new Map<string, SessionSummary[]>()
  for (const candidate of summaries) {
    if (!candidate.parentId || !(candidate.parentId in byId)) continue
    let list = childrenByParent.get(candidate.parentId)
    if (!list) {
      list = []
      childrenByParent.set(candidate.parentId, list)
    }
    list.push(candidate)
  }
  for (const list of childrenByParent.values()) {
    if (list.length > 1) list.sort(compareSiblingOrder)
  }

  const members: SessionFamilyMember[] = []
  const visited = new Set<string>()
  const visit = (node: SessionSummary, depth: number): void => {
    if (visited.has(node.id)) return
    visited.add(node.id)
    const isCurrent = node.id === current.id
    members.push({
      summary: node,
      depth,
      isRoot: node.id === root.id,
      isCurrent,
      isDirectParent: current.parentId === node.id,
      status: familyMemberStatus(node, isCurrent),
    })
    const kids = childrenByParent.get(node.id)
    if (!kids) return
    for (const child of kids) {
      visit(child, depth + 1)
    }
  }
  visit(root, 0)

  if (members.length <= 1) return null

  const parent = current.parentId ? (byId[current.parentId] ?? null) : null
  return {
    root,
    current,
    parent,
    members,
    childCount: members.length - 1,
    activity: summarizeFamilyActivity(members),
  }
}

/**
 * Resolves the session family containing `currentId`: walks up `parentId` to the root, then lists
 * the root and its descendants in creation order (DFS). Returns null for standalone sessions.
 */
export function resolveSessionFamily(
  byId: Readonly<Record<string, SessionSummary>>,
  currentId: string,
): SessionFamily | null {
  const members = selectSessionFamilyMembers(byId, currentId)
  return buildSessionFamily(members, currentId)
}

/** Whether `usage` carries valid numeric token totals (explicit `0` counts as known). */
export function hasKnownTokens(usage: SessionUsage | null | undefined): boolean {
  return hasKnownSessionTokens(usage)
}

/** Whether `usage` carries a valid cost figure (explicit `0` counts as known). */
export function hasKnownCost(usage: SessionUsage | null | undefined): boolean {
  return hasValidSessionCost(usage?.cost)
}

/** 判断会话费用是否来自内置价目表估算兜底（未携带 `source` 的旧数据兼容视为实报）。 */
export function isEstimatedCost(usage: SessionUsage | null | undefined): boolean {
  return hasKnownCost(usage) && usage?.cost?.source === 'estimated'
}

/** 判断会话估算费用是否仅覆盖部分轮次/模型（存在无定价轮次或模型）。 */
export function isPartialEstimatedCost(usage: SessionUsage | null | undefined): boolean {
  return isEstimatedCost(usage) && usage?.cost?.partial === true
}

/** 格式化单会话费用：估算兜底标 `≈ ` 前缀，协议层实报直接展示金额。 */
export function formatMemberCost(
  cost: SessionUsageCost,
  formatMoney: (amount: number, currency: string) => string,
): string {
  const formatted = formatMoney(cost.amount, cost.currency)
  return cost.source === 'estimated' ? `\u2248 ${formatted}` : formatted
}

/** 格式化同组各币种总费用：仅对包含估算兜底的币种加 `≈ ` 前缀，纯实报币种不加前缀。 */
export function formatFamilyCostTotals(
  totals: readonly CurrencyAmount[],
  formatMoney: (amount: number, currency: string) => string,
): string {
  return totals
    .map((item) => {
      const formatted = formatMoney(item.amount, item.currency)
      return item.estimated ? `\u2248 ${formatted}` : formatted
    })
    .join(' + ')
}

/** 生成同组费用卡片副标题，清晰区分「实报 + 估算混合」与「全部按价目表估算」口径；纯实报返回 null。 */
export function familyCostRollupSubtitle(
  t: TFunction<'session'>,
  cost: FamilyUsageRollup['cost'],
): string | null {
  if (cost.estimatedCount <= 0) return null
  if (cost.reportedCount > 0) {
    return t('sessionFamily.usage.costSourceMixed', {
      reported: cost.reportedCount,
      estimated: cost.estimatedCount,
    })
  }
  return t('sessionFamily.usage.costSourceEstimatedOnly')
}

/** 生成面板底部的估算口径提示语，以及部分轮次/模型无定价时的补充说明。 */
export function familyEstimatedCostNotes(
  t: TFunction<'session'>,
  cost: FamilyUsageRollup['cost'],
): { estimated: string | null; partialEstimated: string | null } {
  return {
    estimated: cost.estimatedCount > 0 ? t('sessionFamily.usage.estimatedNote') : null,
    partialEstimated:
      cost.partialEstimatedCount > 0
        ? t('sessionFamily.usage.partialEstimatedNote', { count: cost.partialEstimatedCount })
        : null,
  }
}

/** 生成同组用量顶部缺失或加载状态说明文案。 */
export function familyRollupNotice(
  t: TFunction<'session'>,
  rollup: FamilyUsageRollup,
): string | null {
  if (rollup.loadingCount > 0) {
    return t('sessionFamily.usage.loading', { count: rollup.loadingCount })
  }
  const tokensMissing = rollup.tokens.missingCount
  const costMissing = rollup.cost.missingCount
  if (tokensMissing === 0 && costMissing === 0) return null

  const noTokensAtAll = rollup.tokens.knownCount === 0
  const noCostAtAll = rollup.cost.knownCount === 0
  if (noTokensAtAll && noCostAtAll) {
    if (rollup.errorCount === rollup.memberCount) {
      return t('sessionFamily.usage.loadFailed')
    }
    return t('sessionFamily.usage.allUnavailable')
  }

  if (rollup.sameMissingSet && tokensMissing > 0) {
    return t('sessionFamily.usage.missingBoth', { count: tokensMissing })
  }
  if (tokensMissing > 0 && costMissing === 0) {
    return t('sessionFamily.usage.missingTokens', { count: tokensMissing })
  }
  if (costMissing > 0 && tokensMissing === 0) {
    return t('sessionFamily.usage.missingCost', { count: costMissing })
  }
  return t('sessionFamily.usage.missingMixed', {
    tokensCount: tokensMissing,
    costCount: costMissing,
  })
}

/** 生成单行会话用量悬浮提示文本，清晰标明实报金额与内置价目表估算口径。 */
export function formatMemberUsageTooltip(
  t: TFunction<'session'>,
  usageState: MemberUsageState,
  formatters: {
    exactCount: (n: number) => string
    money: (amount: number, currency: string) => string
  },
): string | undefined {
  if (usageState.loadState === 'loading') return t('sessionFamily.usage.loadingRow')
  if (usageState.loadState === 'error') return t('sessionFamily.usage.rowLoadFailed')
  const usage = usageState.usage
  const tokOk = hasKnownTokens(usage)
  const costOk = hasKnownCost(usage)
  const context = tokOk || costOk ? null : contextShare(usage)
  if (context !== null && usage) {
    return t('sessionFamily.usage.rowContext', {
      used: formatters.exactCount(usage.used),
      size: formatters.exactCount(effectiveContextWindow(usage)),
    })
  }
  if (!tokOk && !costOk) return t('sessionFamily.usage.rowUnavailable')

  const parts: string[] = []
  if (tokOk && usage?.tokens) {
    const input = sessionTotalInput(usage) ?? usage.tokens.input
    parts.push(
      t('sessionFamily.usage.rowTokensDetail', {
        total: formatters.exactCount(usage.tokens.total),
        input: formatters.exactCount(input),
        output: formatters.exactCount(usage.tokens.output),
      }),
    )
  } else {
    parts.push(t('sessionFamily.usage.tokensUnavailable'))
  }
  if (costOk && usage?.cost) {
    const formattedCost = formatMemberCost(usage.cost, formatters.money)
    if (isPartialEstimatedCost(usage)) {
      parts.push(t('sessionFamily.usage.rowCostEstimatedPartial', { cost: formattedCost }))
    } else if (isEstimatedCost(usage)) {
      parts.push(t('sessionFamily.usage.rowCostEstimated', { cost: formattedCost }))
    } else {
      parts.push(formattedCost)
    }
  } else {
    parts.push(t('sessionFamily.usage.costUnavailable'))
  }
  return parts.join(' \u00b7 ')
}

/** How full a session's context is, from 0 to 1; null while its size is unknown. */
export function contextShare(usage: SessionUsage | null | undefined): number | null {
  const cap = effectiveContextWindow(usage)
  return usage && usage.used > 0 && cap > 0 ? Math.min(1, usage.used / cap) : null
}

/** Total input tokens of a session (`input + cacheRead + cacheWrite`), matching per-session UI. */
export function sessionTotalInput(usage: SessionUsage): number | null {
  if (!hasKnownTokens(usage) || !usage.tokens) return null
  return usage.tokens.input + (usage.tokens.cacheRead ?? 0) + (usage.tokens.cacheWrite ?? 0)
}

/**
 * Rolls up verifiable tokens and cost across all members of a session family.
 * Missing or failed member data is tracked explicitly and NEVER treated as zero.
 */
export function rollupFamilyUsage(
  members: readonly Pick<SessionFamilyMember, 'summary'>[],
  usageById: Readonly<Record<string, MemberUsageState>>,
): FamilyUsageRollup {
  let loadingCount = 0
  let errorCount = 0

  let tokensKnown = 0
  let tokensMissing = 0
  let totalTokens = 0
  let totalInput = 0
  let totalOutput = 0
  let cacheReadKnown = 0
  let totalCacheRead = 0
  let cacheWriteKnown = 0
  let totalCacheWrite = 0

  const settledCosts: (SessionUsageCost | null | undefined)[] = []
  let missingBoth = 0

  const subagentChildrenByParent = new Map<string, Pick<SessionFamilyMember, 'summary'>[]>()
  for (const member of members) {
    if (member.summary.origin !== 'subagent' || !member.summary.parentId) continue
    let list = subagentChildrenByParent.get(member.summary.parentId)
    if (!list) {
      list = []
      subagentChildrenByParent.set(member.summary.parentId, list)
    }
    list.push(member)
  }

  for (const member of members) {
    const entry = usageById[member.summary.id] ?? { loadState: 'ready', usage: null }
    if (entry.loadState === 'loading') {
      loadingCount++
      continue
    }
    if (entry.loadState === 'error') {
      errorCount++
      tokensMissing++
      settledCosts.push(null)
      missingBoth++
      continue
    }

    const usage = entry.usage
    if (isUsageExemptWorkflowContainer(member.summary, usage, subagentChildrenByParent)) {
      continue
    }
    const tokOk = hasKnownTokens(usage)
    const costOk = hasKnownCost(usage)

    if (tokOk && usage?.tokens) {
      const tok = usage.tokens
      tokensKnown++
      totalTokens += tok.total
      totalInput += tok.input + (tok.cacheRead ?? 0) + (tok.cacheWrite ?? 0)
      totalOutput += tok.output
      if (tok.cacheRead !== null && Number.isFinite(tok.cacheRead)) {
        cacheReadKnown++
        totalCacheRead += tok.cacheRead
      }
      if (tok.cacheWrite !== null && Number.isFinite(tok.cacheWrite)) {
        cacheWriteKnown++
        totalCacheWrite += tok.cacheWrite
      }
    } else {
      tokensMissing++
    }

    settledCosts.push(costOk ? usage?.cost : null)

    if (!tokOk && !costOk) {
      missingBoth++
    }
  }

  const cost = rollupSessionCosts(settledCosts)

  return {
    memberCount: members.length,
    loadingCount,
    errorCount,
    tokens: {
      total: tokensKnown > 0 ? totalTokens : null,
      input: tokensKnown > 0 ? totalInput : null,
      output: tokensKnown > 0 ? totalOutput : null,
      cacheRead: cacheReadKnown > 0 ? totalCacheRead : null,
      cacheWrite: cacheWriteKnown > 0 ? totalCacheWrite : null,
      knownCount: tokensKnown,
      missingCount: tokensMissing,
      partial: tokensKnown > 0 && tokensMissing > 0,
    },
    cost,
    missingBothCount: missingBoth,
    sameMissingSet: tokensMissing === cost.missingCount && tokensMissing === missingBoth,
  }
}

export type FamilyUsageFetcher = (
  hostId: string | null,
  sessionIds: string[],
) => Promise<{ sessions: SessionUsageItem[] }>

const defaultFetcher: FamilyUsageFetcher = (hostId, sessionIds) =>
  hostAt(hostId, 'sessions.usages', { sessionIds })

/**
 * Fetches live or stored usages for every member in the family, grouped by host so both local and
 * remote hosts work. Any host failure marks only that host's members as `error` rather than zero.
 */
export async function fetchFamilyUsages(
  members: readonly Pick<SessionFamilyMember, 'summary'>[],
  fetcher: FamilyUsageFetcher = defaultFetcher,
): Promise<Record<string, MemberUsageState>> {
  const byHost = new Map<string | null, string[]>()
  for (const member of members) {
    const hostId = hostOfSession(member.summary)
    let list = byHost.get(hostId)
    if (!list) {
      list = []
      byHost.set(hostId, list)
    }
    list.push(member.summary.id)
  }

  const out: Record<string, MemberUsageState> = {}
  await Promise.all(
    [...byHost].map(async ([hostId, sessionIds]) => {
      try {
        const { sessions } = await fetcher(hostId, sessionIds)
        const returned = new Map<string, SessionUsage | null>()
        for (const item of sessions) {
          returned.set(item.sessionId, item.usage)
        }
        for (const id of sessionIds) {
          out[id] = { loadState: 'ready', usage: returned.get(id) ?? null }
        }
      } catch {
        for (const id of sessionIds) {
          out[id] = { loadState: 'error', usage: null }
        }
      }
    }),
  )
  return out
}

/** Navigates to a clicked family member (going back to the direct parent) and closes the popover. */
export function selectFamilyMember(
  member: SessionFamilyMember,
  actions: {
    onClose: () => void
    back: (session: SessionSummary) => void
    open: (session: SessionSummary) => void
  },
): void {
  actions.onClose()
  if (member.isCurrent) return
  if (member.isDirectParent) actions.back(member.summary)
  else actions.open(member.summary)
}

export interface FamilyMemberPartition {
  /** Root, active children (running/waiting/starting/background), current session, and their ancestors. */
  primary: SessionFamilyMember[]
  /** Folded finished/inactive non-root members ordered newest-finished-first (`updatedAt` descending). */
  finished: SessionFamilyMember[]
  /** Number of non-root members currently waiting, running, starting, or working in background. */
  activeChildCount: number
}

export type FamilyTriggerTone =
  'waiting' | 'running' | 'background' | 'error' | 'subagents' | 'default'

export interface FamilyTriggerSummary {
  /** Visual and wording mode for the header parent chip. */
  tone: FamilyTriggerTone
  /** The count its tone speaks of: those waiting, running, in the background or failed, or all. */
  primaryCount: number
  /** The sub-agents of the root that run now, as many as its row in the sidebar counts. */
  runningSubagents: number
  /** The number beside the chip's icon: those sub-agents, else the sub-sessions that run. */
  running: number
}

/** The sub-agents of the family's root with those they started, but not a sub-session's own. */
function rootSubagents(family: SessionFamily): SessionSummary[] {
  const under = new Set([family.root.id])
  const found: SessionSummary[] = []
  // Parents come before their children.
  for (const { summary } of family.members) {
    if (summary.origin !== 'subagent' || !summary.parentId || !under.has(summary.parentId)) continue
    under.add(summary.id)
    found.push(summary)
  }
  return found
}

/** What the header's chip says of the root's sub-agents and sub-sessions: first what needs a look. */
export function summarizeFamilyTrigger(family: SessionFamily): FamilyTriggerSummary {
  const children = family.members.filter((m) => !m.isRoot)
  const activity = summarizeFamilyActivity(children)
  const runningSubagents = rootSubagents(family).filter(subagentRunning).length
  const running = runningSubagents || children.filter((m) => subagentRunning(m.summary)).length
  const says = (tone: FamilyTriggerTone, primaryCount: number): FamilyTriggerSummary => ({
    tone,
    primaryCount,
    runningSubagents,
    running,
  })
  if (activity.waitingCount > 0) return says('waiting', activity.waitingCount)
  const active = activity.runningCount + activity.startingCount
  if (active > 0) return says('running', running || active)
  if (activity.backgroundCount > 0) return says('background', activity.backgroundCount)
  if (activity.errorCount > 0) return says('error', activity.errorCount)
  const onlySubagents = children.every((m) => m.summary.origin === 'subagent')
  return says(onlySubagents ? 'subagents' : 'default', family.childCount)
}

/**
 * 合并渲染端已加载的实时会话用量与后端 `sessions.usages` 拉取结果：
 * - 单会话的 Token 与费用严格来自同一完整快照，绝不把实时 Token 与不同统计范围的后端估算费用混拼；
 * - 区分智能体显式实报的零费用与 OpenCode 协议层零占位（允许回退到后端估算或在无定价时展示缺失）；
 * - 实时副本缺少可信费用且后端估算仍在加载时保持 `loading`，避免首帧误闪「无费用/无数据」。
 */
export function mergeFamilyUsageSources(
  members: readonly Pick<SessionFamilyMember, 'summary'>[],
  liveById: Readonly<Record<string, SessionUsage | null>>,
  fetchedById: Readonly<Record<string, MemberUsageState>>,
  loading: boolean,
): Record<string, MemberUsageState> {
  const merged: Record<string, MemberUsageState> = {}
  for (const member of members) {
    const id = member.summary.id
    const hasLive = Object.hasOwn(liveById, id)
    const hasFetched = Object.hasOwn(fetchedById, id)
    merged[id] = mergeMemberUsageSource({
      agentId: member.summary.agentId,
      hasLive,
      liveUsage: hasLive ? liveById[id] : undefined,
      hasFetched,
      fetched: hasFetched ? fetchedById[id] : undefined,
      loading,
    })
  }
  return merged
}

/** How many run, by name when they are sub-agents. */
export function runningText(t: TFunction<'session'>, summary: FamilyTriggerSummary): string {
  return summary.runningSubagents > 0
    ? t('sessionFamily.activity.subagentsRunning', { count: summary.runningSubagents })
    : t('sessionFamily.activity.running', { count: summary.running })
}

/** What the chip of a session with others under it says. */
export function parentChipText(t: TFunction<'session'>, summary: FamilyTriggerSummary): string {
  switch (summary.tone) {
    case 'waiting':
      return t('sessionFamily.activity.waiting', { count: summary.primaryCount })
    case 'running':
      return runningText(t, summary)
    case 'background':
      return t('sessionFamily.activity.active', { count: summary.primaryCount })
    case 'error':
      return t('sessionFamily.activity.error', { count: summary.primaryCount })
    case 'subagents':
      return t('sessionFamily.subagentCount', { count: summary.primaryCount })
    case 'default':
      return t('sessionFamily.subSessionCount', { count: summary.primaryCount })
  }
}
