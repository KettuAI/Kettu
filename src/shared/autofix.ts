import type { PullRequest } from './git'

export const AUTOFIX_FAILURES_MIN = 1
export const AUTOFIX_FAILURES_MAX = 20
export const AUTOFIX_MAX_FAILURES = 3

export const AUTOFIX_PHASES = ['idle', 'watching', 'fixing', 'pushed', 'halted'] as const

export type AutoFixPhase = (typeof AUTOFIX_PHASES)[number]

export type AutoFixFailureKind = 'typecheck' | 'lint' | 'test' | 'build' | 'unknown'

export interface AutoFixWatch {
  prUrl: string
  projectPath: string
  owner: string
  repo: string
  number: number
  headBranch: string
  baseBranch: string
  phase: AutoFixPhase
  lastHeadSha: string | null
  lastReviewId: string | null
  lastTriggerDigest: string | null
  pushedSha: string | null
  failCount: number
  attemptCount: number
  haltReason: string | null
  summary: string | null
  sessionId: string | null
  worktreeIsolated: boolean
  updatedAt: number
}

export interface AutoFixFailedCheckLog {
  name: string
  url: string | null
  runId: string | null
  kind: AutoFixFailureKind
  summary: string
  logExcerpt: string
}

export interface AutoFixReviewComment {
  id: string
  author: string | null
  body: string
  createdAt: number | null
}

export interface AutoFixReviewThread {
  id: string
  path: string | null
  line: number | null
  startLine: number | null
  isOutdated: boolean
  comments: AutoFixReviewComment[]
}

export interface AutoFixReviewEntry {
  id: string
  author: string | null
  state: string
  body: string
  submittedAt: number | null
}

export interface AutoFixContext {
  prUrl: string
  headOid: string | null
  isCrossRepository?: boolean
  reviewContextLoaded?: boolean
  latestReviews: AutoFixReviewEntry[]
  reviewThreads: AutoFixReviewThread[]
  issueComments: AutoFixReviewComment[]
  failedCheckLogs: AutoFixFailedCheckLog[]
  collectedAt: number
}

export interface AutoFixToggleParams {
  projectPath: string
  pr: PullRequest
  enabled?: boolean
}

export interface AutoFixRetryParams {
  prUrl: string
}

export interface AutoFixSnapshotParams {
  projectPath?: string
}

/** Strict backend & UI admission gate for PR AutoFix. */
export function isAutoFixEligible(
  pr: Pick<PullRequest, 'state' | 'checks' | 'review' | 'crossRepository'> | null | undefined,
): boolean {
  if (!pr || pr.state !== 'open' || pr.crossRepository === true) return false
  if (pr.checks.state === 'pending' || pr.checks.state === 'failing') return true
  if (pr.review === 'changes_requested') return true
  if (pr.checks.runs.length > 0 && pr.review === 'review_required') return true
  return false
}

export function isAutoFixActivePhase(phase: AutoFixPhase | null | undefined): boolean {
  return phase != null && phase !== 'idle'
}

export function sanitizeAutoFixSummary(
  text: string | null | undefined,
  maxLength = 140,
): string | null {
  if (!text) return null
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return null
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`
}
