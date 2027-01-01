import {
  CheckmarkCircle01Icon,
  CheckmarkCircle02Icon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  Layers01Icon,
  Loading03Icon,
  RadioButtonIcon,
  UnavailableIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { SessionOutputs, SessionPullRequest, SessionSummary } from '@shared/agent-host'
import {
  BOARD_STATUS_DEFAULT_LIMIT,
  STATUS_PRIORITY_TIER,
  clampBoardStatusLimit,
  compareBoardStatusItems,
  partitionBoardStatusItems,
  type BoardStatusExtension,
  type BoardStatusTone,
  type StatusPriorityTier,
} from '@shared/board'
import {
  githubReferenceOf,
  type GitHubReference,
  type Issue,
  type PullRequest,
  type PullRequestStack,
} from '@shared/git'

export type PrDisplayStatus =
  | 'draft'
  | 'checking'
  | 'review'
  | 'ready'
  | 'failed'
  | 'rejected'
  | 'conflict'
  | 'merged'
  | 'closed'

export type IssueDisplayStatus =
  'open' | 'todo' | 'in_progress' | 'in_review' | 'completed' | 'not_planned' | 'duplicate'

export type StackDisplayStatus = 'open' | 'closed'

export type ClassifiedStatus = (
  | { kind: 'pull'; stateKey: PrDisplayStatus }
  | { kind: 'issue'; stateKey: IssueDisplayStatus }
  | { kind: 'stack'; stateKey: StackDisplayStatus }
) & {
  priorityTier: StatusPriorityTier
  /** Visual tone for the right-aligned status label. */
  tone: BoardStatusTone
  /** Optional override tone for the left 22x22 icon tile when distinct from the label tone. */
  markTone?: BoardStatusTone
  icon: IconSvgElement
  /** True when the icon tile should show a small attention/error badge dot. */
  badgeDot?: boolean
  /** True when the icon itself should spin (e.g. Issue in-progress arc). */
  spin?: boolean
}

export interface BoardStatusEntry {
  key: string
  reference: GitHubReference
  summaryPr: SessionPullRequest | null
  pr: PullRequest | null
  issue: Issue | null
  stack: PullRequestStack | null
  classified: ClassifiedStatus
  priorityTier: StatusPriorityTier
  updatedAt: number
  /** Linked to the session on purpose, rather than found in what was said or on its branch. */
  linked: boolean
  /** Reserved extension contract for AutoFix trailing triggers and plugin subother lines. */
  extension?: BoardStatusExtension
}

/** Canonical deduplication key matching GitHub PR/Issue aliases across casing. */
export function boardReferenceKey(
  ref: Pick<GitHubReference, 'kind' | 'owner' | 'repo' | 'number'>,
): string {
  const scope = ref.kind === 'stack' ? 'stack:' : ''
  return `${scope}${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase()
}

/** Classifies a pull request into one of the 9 display states and bounded priority tiers. */
export function classifyPullRequest(
  pr: PullRequest | null,
  summaryPr: SessionPullRequest | null = null,
): ClassifiedStatus {
  const state = pr?.state ?? summaryPr?.state ?? 'open'
  if (state === 'merged') {
    return {
      kind: 'pull',
      stateKey: 'merged',
      priorityTier: STATUS_PRIORITY_TIER.SETTLED,
      tone: 'merged',
      icon: GitMergeIcon,
    }
  }
  if (state === 'closed') {
    return {
      kind: 'pull',
      stateKey: 'closed',
      priorityTier: STATUS_PRIORITY_TIER.SETTLED,
      tone: 'danger',
      icon: GitPullRequestClosedIcon,
    }
  }
  if (state === 'draft') {
    return {
      kind: 'pull',
      stateKey: 'draft',
      priorityTier: STATUS_PRIORITY_TIER.OPEN_BACKLOG,
      tone: 'draft',
      icon: GitPullRequestDraftIcon,
    }
  }

  // Open PR: always keeps the green Open PR icon (matching GitHub & pr-icon.tsx);
  // right-aligned status labels convey fine-grained CI/review/conflict state.
  const checksState = pr?.checks.state ?? (summaryPr?.failing ? 'failing' : 'none')
  if (checksState === 'failing') {
    return {
      kind: 'pull',
      stateKey: 'failed',
      priorityTier: STATUS_PRIORITY_TIER.ATTENTION,
      tone: 'danger',
      markTone: 'success',
      icon: GitPullRequestIcon,
      badgeDot: true,
    }
  }
  if (pr?.review === 'changes_requested') {
    return {
      kind: 'pull',
      stateKey: 'rejected',
      priorityTier: STATUS_PRIORITY_TIER.ATTENTION,
      tone: 'reject',
      markTone: 'success',
      icon: GitPullRequestIcon,
      badgeDot: true,
    }
  }
  if (pr?.mergeable === 'conflicting') {
    return {
      kind: 'pull',
      stateKey: 'conflict',
      priorityTier: STATUS_PRIORITY_TIER.ATTENTION,
      tone: 'reject',
      markTone: 'success',
      icon: GitPullRequestIcon,
      badgeDot: true,
    }
  }
  if (checksState === 'pending') {
    return {
      kind: 'pull',
      stateKey: 'checking',
      priorityTier: STATUS_PRIORITY_TIER.LIVE_ACTION,
      tone: 'info',
      markTone: 'success',
      icon: GitPullRequestIcon,
    }
  }
  if (
    pr?.review === 'approved' ||
    (pr && pr.review !== 'review_required' && pr.mergeable === 'clean' && checksState === 'passing')
  ) {
    return {
      kind: 'pull',
      stateKey: 'ready',
      priorityTier: STATUS_PRIORITY_TIER.LIVE_ACTION,
      tone: 'success',
      markTone: 'success',
      icon: GitPullRequestIcon,
    }
  }
  return {
    kind: 'pull',
    stateKey: 'review',
    priorityTier: STATUS_PRIORITY_TIER.LIVE_ACTION,
    tone: 'warn',
    markTone: 'success',
    icon: GitPullRequestIcon,
  }
}

/**
 * Classifies a GitHub issue strictly from its native GitHub state, stateReason and planningStatus:
 * Backlog / Open, Todo, In progress, In review, Done (completed), Not planned, Duplicate.
 * Leading marks keep GitHub's 3-color palette (green open, purple done, gray/red closed).
 */
export function classifyIssue(issue: Issue | null): ClassifiedStatus {
  const planning = issue?.planningStatus?.trim().toLowerCase() ?? ''

  if (issue?.state === 'completed' || planning === 'done') {
    return {
      kind: 'issue',
      stateKey: 'completed',
      priorityTier: STATUS_PRIORITY_TIER.SETTLED,
      tone: 'merged',
      markTone: 'merged',
      icon: CheckmarkCircle01Icon,
    }
  }
  if (issue?.state === 'not_planned') {
    if (issue.stateReason === 'duplicate' || planning === 'duplicate') {
      return {
        kind: 'issue',
        stateKey: 'duplicate',
        priorityTier: STATUS_PRIORITY_TIER.SETTLED,
        tone: 'draft',
        markTone: 'draft',
        icon: UnavailableIcon,
      }
    }
    return {
      kind: 'issue',
      stateKey: 'not_planned',
      priorityTier: STATUS_PRIORITY_TIER.SETTLED,
      tone: 'draft',
      markTone: 'draft',
      icon: UnavailableIcon,
    }
  }

  // Open issue (or metadata still loading): always keeps the green Open Issue mark.
  if (planning === 'in review' || planning === 'in_review') {
    return {
      kind: 'issue',
      stateKey: 'in_review',
      priorityTier: STATUS_PRIORITY_TIER.LIVE_ACTION,
      tone: 'verify',
      markTone: 'success',
      icon: CheckmarkCircle02Icon,
    }
  }
  if (planning === 'in progress' || planning === 'in_progress') {
    return {
      kind: 'issue',
      stateKey: 'in_progress',
      priorityTier: STATUS_PRIORITY_TIER.LIVE_ACTION,
      tone: 'warn',
      markTone: 'success',
      icon: Loading03Icon,
      spin: true,
    }
  }
  if (planning === 'todo') {
    return {
      kind: 'issue',
      stateKey: 'todo',
      priorityTier: STATUS_PRIORITY_TIER.OPEN_BACKLOG,
      tone: 'info',
      markTone: 'success',
      icon: RadioButtonIcon,
    }
  }
  return {
    kind: 'issue',
    stateKey: 'open',
    priorityTier: STATUS_PRIORITY_TIER.OPEN_BACKLOG,
    tone: 'info',
    markTone: 'success',
    icon: RadioButtonIcon,
  }
}

/** Classifies a GitHub pull request stack reference. */
export function classifyStack(stack: PullRequestStack | null): ClassifiedStatus {
  const closed = stack?.state === 'closed'
  return {
    kind: 'stack',
    stateKey: closed ? 'closed' : 'open',
    priorityTier: closed ? STATUS_PRIORITY_TIER.SETTLED : STATUS_PRIORITY_TIER.OPEN_BACKLOG,
    tone: closed ? 'draft' : 'info',
    markTone: closed ? 'draft' : 'success',
    icon: Layers01Icon,
  }
}

export interface CollectStatusInput {
  summary: SessionSummary | undefined
  outputs: SessionOutputs | null
  threadRefs?: readonly string[]
  branchPr: PullRequest | null
  pullRequestByUrl: (url: string) => PullRequest | undefined
  issueByUrl: (url: string) => Issue | undefined
  stackByUrl: (url: string) => PullRequestStack | undefined
  limit?: number
}

export interface BoardStatusPartition {
  all: BoardStatusEntry[]
  visible: BoardStatusEntry[]
  folded: BoardStatusEntry[]
  liveCount: number
  attentionCount: number
  backlogCount: number
  settledCount: number
  foldedHasAttention: boolean
}

/**
 * Collects unique GitHub PR/Issue/Stack references for a session, enriches them from the Git store,
 * ranks them by bounded 4-tier priority `(priorityTier DESC, updatedAt DESC)`, and partitions them
 * into top-level visible rows (default 8) and the `+N` folded drawer.
 */
export function collectBoardStatus({
  summary,
  outputs,
  threadRefs = [],
  branchPr,
  pullRequestByUrl,
  issueByUrl,
  stackByUrl,
  limit = BOARD_STATUS_DEFAULT_LIMIT,
}: CollectStatusInput): BoardStatusPartition {
  const dismissed = new Set<string>()
  for (const url of summary?.dismissedReferences ?? []) {
    const ref = githubReferenceOf(url)
    if (ref) dismissed.add(boardReferenceKey(ref))
  }

  const seen = new Map<
    string,
    { ref: GitHubReference; summaryPr: SessionPullRequest | null; order: number }
  >()
  let seq = 0

  const add = (url: string, summaryPr: SessionPullRequest | null = null) => {
    const ref = githubReferenceOf(url)
    if (!ref) return
    const key = boardReferenceKey(ref)
    if (dismissed.has(key)) return
    const existing = seen.get(key)
    if (existing) {
      if (!existing.summaryPr && summaryPr) existing.summaryPr = summaryPr
      return
    }
    seen.set(key, { ref, summaryPr, order: seq++ })
  }

  const linkedKeys = new Set<string>()
  for (const link of [...(summary?.links ?? [])].reverse()) {
    const ref = githubReferenceOf(link.url)
    if (!ref) continue
    linkedKeys.add(boardReferenceKey(ref))
    const summaryPr = summary?.prs?.find((pr) => pr.url === link.url) ?? null
    add(link.url, summaryPr)
  }
  for (const pr of summary?.prs ?? []) add(pr.url, pr)
  if (summary?.pr) {
    const ref = githubReferenceOf(summary.pr.url)
    if (ref?.kind === 'pull') {
      add(summary.pr.url, {
        url: summary.pr.url,
        owner: ref.owner,
        repo: ref.repo,
        number: summary.pr.number,
        state: summary.pr.state,
        failing: false,
      })
    }
  }
  if (branchPr) {
    add(branchPr.url, {
      url: branchPr.url,
      owner: branchPr.owner,
      repo: branchPr.repo,
      number: branchPr.number,
      state: branchPr.state,
      failing: branchPr.checks.state === 'failing',
    })
  }
  for (const url of threadRefs) add(url, null)
  for (const url of outputs?.references ?? []) add(url, null)

  const entries: BoardStatusEntry[] = []
  // 尚未从 GitHub 拉到时间戳的引用使用与会话活跃时间无关的固定低权重（按首次出现顺序递减），
  // 避免每次发送普通消息更新 summary.updatedAt 时触发状态列表重排并挤出前 8 条。
  const fallbackBase = seen.size

  for (const [key, { ref, summaryPr, order }] of seen) {
    const pr =
      ref.kind !== 'stack'
        ? (pullRequestByUrl(ref.url) ?? (branchPr?.url === ref.url ? branchPr : undefined) ?? null)
        : null
    const issue = !pr && ref.kind === 'issue' ? (issueByUrl(ref.url) ?? null) : null
    const stack = ref.kind === 'stack' ? (stackByUrl(ref.url) ?? null) : null

    const classified = pr
      ? classifyPullRequest(pr, summaryPr)
      : stack || ref.kind === 'stack'
        ? classifyStack(stack)
        : issue || ref.kind === 'issue'
          ? classifyIssue(issue)
          : classifyPullRequest(null, summaryPr)

    const fallbackAt = Math.max(0, fallbackBase - order)
    const updatedAt = pr
      ? pr.updatedAt || pr.mergedAt || pr.closedAt || pr.createdAt || fallbackAt
      : issue
        ? issue.closedAt || issue.createdAt || fallbackAt
        : stack
          ? stack.updatedAt || stack.createdAt || fallbackAt
          : fallbackAt

    entries.push({
      key,
      reference: pr ? { ...ref, kind: 'pull', url: pr.url } : ref,
      summaryPr,
      pr,
      issue,
      stack,
      classified,
      priorityTier: classified.priorityTier,
      updatedAt,
      linked: linkedKeys.has(key),
    })
  }

  // Linked ones come first, settled or not, as their own group; what the session only found
  // fills the room they leave.
  const cap = clampBoardStatusLimit(limit)
  const linked = entries.filter((item) => item.linked).sort(compareBoardStatusItems)
  const pinned = linked.slice(0, cap)
  // The partition never takes fewer than its least room, so what overflows the room is cut here.
  const rest = partitionBoardStatusItems(
    entries.filter((item) => !item.linked),
    cap,
  )
  const room = cap - pinned.length
  const visible = [...pinned, ...rest.visible.slice(0, room)]
  const folded = [...linked.slice(cap), ...rest.visible.slice(room), ...rest.folded]
  let liveCount = 0
  let attentionCount = 0
  let backlogCount = 0
  let settledCount = 0
  for (const item of entries) {
    if (item.priorityTier === STATUS_PRIORITY_TIER.LIVE_ACTION) liveCount++
    else if (item.priorityTier === STATUS_PRIORITY_TIER.ATTENTION) attentionCount++
    else if (item.priorityTier === STATUS_PRIORITY_TIER.OPEN_BACKLOG) backlogCount++
    else settledCount++
  }

  return {
    all: [...visible, ...folded],
    visible,
    folded,
    liveCount,
    attentionCount,
    backlogCount,
    settledCount,
    foldedHasAttention: folded.some((item) => item.priorityTier === STATUS_PRIORITY_TIER.ATTENTION),
  }
}
