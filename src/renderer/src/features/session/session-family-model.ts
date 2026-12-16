import type { TFunction } from 'i18next'
import {
  hasActiveBackgroundWork,
  isActivelyRunning,
  type SessionSummary,
  type SessionUsageItem,
} from '@shared/agent-host'
import type { SessionUsage, SessionUsageCost } from '@shared/thread'
import {
  isUsageExemptWorkflowContainer,
  rollupSessionCosts,
  type CurrencyAmount,
  type SessionCostRollup,
} from '@shared/turn-usage'
import { hostAt } from '@renderer/lib/host'
import { childSummaries, hostOfSession } from '@renderer/stores/sessions'

export type { CurrencyAmount }

export type FamilyMemberStatus =
  'waiting' | 'error' | 'auth' | 'running' | 'background' | 'starting' | 'unread' | 'idle'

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

export type UsageLoadState = 'ready' | 'loading' | 'error'

export interface MemberUsageState {
  loadState: UsageLoadState
  usage: SessionUsage | null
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

/** Derives a member's live status in the same priority order as the sidebar status indicator. */
export function familyMemberStatus(
  summary: Pick<
    SessionSummary,
    'status' | 'attention' | 'permissionCount' | 'phase' | 'stillRunning'
  > &
    Partial<Pick<SessionSummary, 'origin'>>,
  isCurrent: boolean,
): FamilyMemberStatus {
  if (
    summary.permissionCount > 0 ||
    summary.status === 'awaiting_permission' ||
    summary.attention === 'permission'
  ) {
    return 'waiting'
  }
  if (summary.status === 'failed' || summary.attention === 'error') return 'error'
  if (summary.status === 'auth_required') return 'auth'
  if (isActivelyRunning(summary)) return 'running'
  if (hasActiveBackgroundWork(summary)) return 'background'
  if (summary.status === 'starting') return 'starting'
  if (!isCurrent && summary.attention === 'unread' && summary.origin !== 'subagent') return 'unread'
  return 'idle'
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
  const tok = usage?.tokens
  return (
    tok !== null &&
    tok !== undefined &&
    Number.isFinite(tok.total) &&
    Number.isFinite(tok.input) &&
    Number.isFinite(tok.output)
  )
}

/** Whether `usage` carries a valid cost figure (explicit `0` counts as known). */
export function hasKnownCost(usage: SessionUsage | null | undefined): boolean {
  const cost = usage?.cost
  return (
    cost !== null &&
    cost !== undefined &&
    Number.isFinite(cost.amount) &&
    typeof cost.currency === 'string' &&
    cost.currency.trim().length > 0
  )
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

/** Navigates to a clicked family member (using `backTo` for the direct parent) and closes the popover. */
export function selectFamilyMember(
  member: SessionFamilyMember,
  actions: {
    onClose: () => void
    backTo: (view: { kind: 'session'; sessionId: string }, open: () => void) => void
    openSession: (sessionId: string, projectPath: string) => void
  },
): void {
  actions.onClose()
  if (member.isCurrent) return
  const target = member.summary
  if (member.isDirectParent) {
    actions.backTo({ kind: 'session', sessionId: target.id }, () =>
      actions.openSession(target.id, target.projectPath),
    )
    return
  }
  actions.openSession(target.id, target.projectPath)
}

/** Number of finished sub-agents revealed initially when the folded section expands. */
export const FINISHED_PAGE_SIZE = 10

/** Minimum number of finished sub-agents required to show the inline title filter input. */
export const FINISHED_FILTER_THRESHOLD = 8

export interface FamilyMemberPartition {
  /** Root, regular sub-sessions, active/attention sub-agents, current session, and their ancestors. */
  primary: SessionFamilyMember[]
  /** Folded finished sub-agents ordered newest-finished-first (`updatedAt` descending). */
  finishedSubagents: SessionFamilyMember[]
  /** Number of non-root members currently waiting, running, starting, or working in background. */
  activeChildCount: number
}

export type FamilyTriggerTone =
  'waiting' | 'running' | 'background' | 'error' | 'subagents' | 'default'

export interface FamilyTriggerSummary {
  /** Activity aggregated over descendants only (excluding the family root). */
  childActivity: FamilyActivity
  /** Visual and wording mode for the header parent chip. */
  tone: FamilyTriggerTone
  /** Highlighted count shown as the chip's primary label. */
  primaryCount: number
  /** Total descendant count in the family (`family.childCount`). */
  totalCount: number
  /** Whether to display a subdued total alongside the active count. */
  showSubduedTotal: boolean
}

const STATUS_PRIORITY: Record<FamilyMemberStatus, number> = {
  waiting: 0,
  error: 1,
  auth: 1,
  running: 2,
  starting: 2,
  background: 3,
  unread: 4,
  idle: 5,
}

const REGULAR_IDLE_TIER = 5
const FINISHED_SUBAGENT_TIER = 6

/** Whether a member is a completed, idle sub-agent (eligible for folding unless kept in primary). */
export function isFinishedSubagent(
  member: Pick<SessionFamilyMember, 'summary' | 'isRoot' | 'status'>,
): boolean {
  return !member.isRoot && member.summary.origin === 'subagent' && member.status === 'idle'
}

function compareFinishedOrder(a: SessionFamilyMember, b: SessionFamilyMember): number {
  if (b.summary.updatedAt !== a.summary.updatedAt) {
    return b.summary.updatedAt - a.summary.updatedAt
  }
  if (b.summary.createdAt !== a.summary.createdAt) {
    return b.summary.createdAt - a.summary.createdAt
  }
  return a.summary.id.localeCompare(b.summary.id)
}

interface SubtreePriority {
  tier: number
  latestUpdatedAt: number
  latestCreatedAt: number
}

function ownMemberTier(member: SessionFamilyMember): number {
  if (isFinishedSubagent(member)) return FINISHED_SUBAGENT_TIER
  return STATUS_PRIORITY[member.status]
}

/**
 * Splits family members into:
 * - `primary`: the family root, non-subagent sub-sessions, active/attention-needing sub-agents,
 *   the currently viewed session (even when it is a finished sub-agent), and any ancestors needed
 *   to keep the visible tree intact. Active branches are ordered by urgency then recency.
 * - `finishedSubagents`: completed idle sub-agents with no primary descendants, ordered
 *   newest-finished-first (`updatedAt` descending).
 */
export function partitionFamilyMembers(
  members: readonly SessionFamilyMember[],
): FamilyMemberPartition {
  if (members.length === 0) {
    return { primary: [], finishedSubagents: [], activeChildCount: 0 }
  }

  const memberById = new Map<string, SessionFamilyMember>()
  for (const member of members) {
    memberById.set(member.summary.id, member)
  }

  const root = members.find((m) => m.isRoot) ?? members[0]!
  const primaryIds = new Set<string>()
  let activeChildCount = 0

  for (const member of members) {
    if (
      !member.isRoot &&
      (member.status === 'waiting' ||
        member.status === 'running' ||
        member.status === 'starting' ||
        member.status === 'background')
    ) {
      activeChildCount++
    }

    const directlyPrimary = member.isRoot || member.isCurrent || !isFinishedSubagent(member)
    if (!directlyPrimary) continue

    // Walk ancestors so a kept descendant never loses its parent context.
    let cursor: SessionFamilyMember | undefined = member
    while (cursor && !primaryIds.has(cursor.summary.id)) {
      primaryIds.add(cursor.summary.id)
      const parentId: string | null = cursor.summary.parentId
      cursor = parentId ? memberById.get(parentId) : undefined
    }
  }

  const finishedSubagents: SessionFamilyMember[] = []
  const primaryChildrenByParent = new Map<string, SessionFamilyMember[]>()

  for (const member of members) {
    const id = member.summary.id
    if (!primaryIds.has(id)) {
      finishedSubagents.push(member)
      continue
    }
    if (id === root.summary.id) continue
    const parentId = member.summary.parentId
    if (!parentId || !primaryIds.has(parentId)) continue
    let list = primaryChildrenByParent.get(parentId)
    if (!list) {
      list = []
      primaryChildrenByParent.set(parentId, list)
    }
    list.push(member)
  }

  finishedSubagents.sort(compareFinishedOrder)

  const priorityCache = new Map<string, SubtreePriority>()
  const computing = new Set<string>()
  const subtreePriority = (member: SessionFamilyMember): SubtreePriority => {
    const id = member.summary.id
    const cached = priorityCache.get(id)
    if (cached) return cached

    let best: SubtreePriority = {
      tier: ownMemberTier(member),
      latestUpdatedAt: member.summary.updatedAt,
      latestCreatedAt: member.summary.createdAt,
    }
    if (computing.has(id)) return best
    computing.add(id)

    const kids = primaryChildrenByParent.get(id)
    if (kids) {
      for (const child of kids) {
        const childPrio = subtreePriority(child)
        if (childPrio.tier < best.tier) {
          best = childPrio
        } else if (childPrio.tier === best.tier) {
          best = {
            tier: best.tier,
            latestUpdatedAt: Math.max(best.latestUpdatedAt, childPrio.latestUpdatedAt),
            latestCreatedAt: Math.max(best.latestCreatedAt, childPrio.latestCreatedAt),
          }
        }
      }
    }

    computing.delete(id)
    priorityCache.set(id, best)
    return best
  }

  const comparePrimarySiblings = (a: SessionFamilyMember, b: SessionFamilyMember): number => {
    const pa = subtreePriority(a)
    const pb = subtreePriority(b)
    if (pa.tier !== pb.tier) return pa.tier - pb.tier
    if (pa.tier < REGULAR_IDLE_TIER) {
      if (pb.latestUpdatedAt !== pa.latestUpdatedAt) {
        return pb.latestUpdatedAt - pa.latestUpdatedAt
      }
      if (pb.latestCreatedAt !== pa.latestCreatedAt) {
        return pb.latestCreatedAt - pa.latestCreatedAt
      }
      return a.summary.id.localeCompare(b.summary.id)
    }
    if (pa.tier === REGULAR_IDLE_TIER) {
      return compareSiblingOrder(a.summary, b.summary)
    }
    return compareFinishedOrder(a, b)
  }

  for (const kids of primaryChildrenByParent.values()) {
    if (kids.length > 1) kids.sort(comparePrimarySiblings)
  }

  const primary: SessionFamilyMember[] = []
  const visited = new Set<string>()
  const visit = (node: SessionFamilyMember): void => {
    const id = node.summary.id
    if (visited.has(id)) return
    visited.add(id)
    primary.push(node)
    const kids = primaryChildrenByParent.get(id)
    if (!kids) return
    for (const child of kids) {
      visit(child)
    }
  }
  visit(root)

  // Defensive fallback for any primary node unreachable from `root`.
  for (const member of members) {
    if (primaryIds.has(member.summary.id) && !visited.has(member.summary.id)) {
      primary.push(member)
    }
  }

  return { primary, finishedSubagents, activeChildCount }
}

/** Filters finished sub-agents by case-insensitive substring match against title or description. */
export function filterFinishedSubagents(
  finished: readonly SessionFamilyMember[],
  query: string,
  getTitle: (summary: SessionSummary) => string,
): readonly SessionFamilyMember[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return finished
  return finished.filter((member) => {
    if (getTitle(member.summary).toLowerCase().includes(normalized)) return true
    const description = member.summary.description?.toLowerCase()
    return Boolean(description && description.includes(normalized))
  })
}

/** Slices a list of finished sub-agents to the current page limit and reports remaining count. */
export function paginateFinishedSubagents(
  items: readonly SessionFamilyMember[],
  visibleLimit: number,
): { visible: readonly SessionFamilyMember[]; remainingCount: number } {
  const limit = Math.max(0, visibleLimit)
  if (items.length <= limit) {
    return { visible: items, remainingCount: 0 }
  }
  return {
    visible: items.slice(0, limit),
    remainingCount: items.length - limit,
  }
}

/**
 * Derives the header parent chip state so active/running sub-agents stand out instead of
 * emphasizing large historical finished counts.
 */
export function summarizeFamilyTrigger(family: SessionFamily): FamilyTriggerSummary {
  const children = family.members.filter((m) => !m.isRoot)
  const childActivity = summarizeFamilyActivity(children)
  const totalCount = family.childCount

  if (childActivity.waitingCount > 0) {
    return {
      childActivity,
      tone: 'waiting',
      primaryCount: childActivity.waitingCount,
      totalCount,
      showSubduedTotal: totalCount > childActivity.waitingCount,
    }
  }
  const running = childActivity.runningCount + childActivity.startingCount
  if (running > 0) {
    return {
      childActivity,
      tone: 'running',
      primaryCount: running,
      totalCount,
      showSubduedTotal: totalCount > running,
    }
  }
  if (childActivity.backgroundCount > 0) {
    return {
      childActivity,
      tone: 'background',
      primaryCount: childActivity.backgroundCount,
      totalCount,
      showSubduedTotal: totalCount > childActivity.backgroundCount,
    }
  }
  if (childActivity.errorCount > 0) {
    return {
      childActivity,
      tone: 'error',
      primaryCount: childActivity.errorCount,
      totalCount,
      showSubduedTotal: totalCount > childActivity.errorCount,
    }
  }
  if (children.length > 0 && children.every((m) => m.summary.origin === 'subagent')) {
    return {
      childActivity,
      tone: 'subagents',
      primaryCount: totalCount,
      totalCount,
      showSubduedTotal: false,
    }
  }
  return {
    childActivity,
    tone: 'default',
    primaryCount: totalCount,
    totalCount,
    showSubduedTotal: false,
  }
}

/**
 * 合并渲染端已加载的实时会话用量与后端 `sessions.usages` 拉取结果：
 * - 实时会话已有协议层实报费用时优先采用实时数据，保证流式刷新实时性；
 * - 实时会话缺少费用（如 Antigravity / Codex 未上报 `session.usage.cost`）时，
 *   保留实时 tokens 与上下文统计，并用后端估算兜底费用补全 `cost`；
 * - 实时数据本身为空且后端请求尚未返回时保持 `loading`，避免首帧误闪「无数据」。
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
    if (Object.hasOwn(liveById, id)) {
      const liveUsage = liveById[id] ?? null
      const hasFetched = Object.hasOwn(fetchedById, id)
      const fetched = hasFetched ? fetchedById[id] : undefined
      const fetchedUsage = fetched?.loadState === 'ready' ? fetched.usage : null
      if (hasKnownCost(liveUsage)) {
        merged[id] = { loadState: 'ready', usage: liveUsage }
      } else if (fetchedUsage && hasKnownCost(fetchedUsage)) {
        merged[id] = {
          loadState: 'ready',
          usage: liveUsage
            ? {
                ...liveUsage,
                cost: fetchedUsage.cost,
                tokens: hasKnownTokens(liveUsage) ? liveUsage.tokens : fetchedUsage.tokens,
              }
            : fetchedUsage,
        }
      } else if (!liveUsage && !hasFetched && loading) {
        merged[id] = { loadState: 'loading', usage: null }
      } else if (!liveUsage && fetchedUsage) {
        merged[id] = { loadState: 'ready', usage: fetchedUsage }
      } else {
        merged[id] = { loadState: 'ready', usage: liveUsage }
      }
    } else if (Object.hasOwn(fetchedById, id)) {
      merged[id] = fetchedById[id]!
    } else if (loading) {
      merged[id] = { loadState: 'loading', usage: null }
    } else {
      merged[id] = { loadState: 'ready', usage: null }
    }
  }
  return merged
}
