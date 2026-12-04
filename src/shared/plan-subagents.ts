import { isActivelyRunning, type SessionSummary } from './agent-host'
import type { PlanEntry, PlanItem, ThreadEntry, ThreadState } from './thread'

const LEADING_STEP_NUMBER = /^(?:step\s+\d+\s*[:.)\-–—]\s*|\d+\s*[.)、:：\-–—]\s*)/i
const LATIN_TOKEN = /[a-z0-9]{2,}/g
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu

const SIMILARITY_UPDATE_MIN = 0.45
const SIMILARITY_NEW_TURN_MIN = 0.6
const SIMILARITY_CHILD_DISAMBIGUATE_MIN = 0.15
const SIMILARITY_FALLBACK_MIN = 0.35
const TIME_WINDOW_SLACK_MS = 2_000

/** Observed start and duration of a plan step in the local renderer window. */
export interface PlanStepTiming {
  startedAt?: number
  durationMs?: number
}

/** Result of locating the latest plan entry in a thread. */
export interface LatestPlanRef {
  entry: PlanEntry
  index: number
  /** True when no new non-steered human prompt started a separate turn after this plan. */
  ownTurn: boolean
  /** True when at least one step is currently `in_progress`. */
  hasActiveStep: boolean
}

/** Normalizes a step title or child label for matching across minor formatting changes. */
export function normalizePlanText(text: string): string {
  return text.trim().replace(LEADING_STEP_NUMBER, '').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** Extracts Latin words and CJK bigrams (with single-char fallback) for language-agnostic overlap. */
function tokensOf(normalized: string): Set<string> {
  const out = new Set<string>()
  for (const match of normalized.matchAll(LATIN_TOKEN)) {
    out.add(match[0])
  }
  for (const match of normalized.matchAll(CJK_RUN)) {
    const run = match[0]
    if (run.length <= 2) {
      out.add(run)
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        out.add(run.slice(i, i + 2))
      }
    }
  }
  return out
}

/**
 * Symmetric text similarity in `[0, 1]` combining normalized containment and Dice token overlap.
 * Handles both English words and CJK step labels cleanly without external dependencies.
 */
export function textSimilarity(a: string, b: string): number {
  const na = normalizePlanText(a)
  const nb = normalizePlanText(b)
  if (!na || !nb) return 0
  if (na === nb) return 1

  const ta = tokensOf(na)
  const tb = tokensOf(nb)
  if (ta.size === 0 || tb.size === 0) return 0

  let shared = 0
  for (const token of ta) {
    if (tb.has(token)) shared++
  }
  const dice = (2 * shared) / (ta.size + tb.size)

  const shorter = na.length <= nb.length ? na : nb
  const longer = na.length <= nb.length ? nb : na
  if (shorter.length >= 3 && longer.includes(shorter)) {
    return Math.max(dice, Math.min(0.95, 0.5 + (0.45 * shorter.length) / longer.length))
  }
  return dice
}

function dedupeIds(ids: readonly string[] | undefined, allowed?: ReadonlySet<string>): string[] {
  if (!ids || ids.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    if (typeof id !== 'string' || id === '' || seen.has(id)) continue
    if (allowed && !allowed.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

function withSessionIds(item: PlanItem, sessionIds: readonly string[]): PlanItem {
  if (sessionIds.length === 0) {
    if (item.sessionIds === undefined) return item
    return { content: item.content, priority: item.priority, status: item.status }
  }
  return { ...item, sessionIds: [...sessionIds] }
}

/** Display name for a linked subagent/child session, falling back to its description or fallback labels. */
export function subagentDisplayLabel(
  child: Pick<SessionSummary, 'title' | 'description' | 'origin'>,
  fallbackSubagent: string,
  fallbackSession: string,
): string {
  const title = child.title?.trim()
  if (title) return title
  const description = child.description?.trim()
  if (description) return description
  return child.origin === 'subagent' ? fallbackSubagent : fallbackSession
}

function isHumanTurnStart(entry: ThreadEntry | undefined): boolean {
  return entry?.kind === 'user' && !entry.steered && !entry.from && !entry.approval
}

/**
 * Finds the latest plan entry in `thread`, noting whether it belongs to the active turn and
 * whether any step is still `in_progress`.
 */
export function latestPlanInThread(thread: ThreadState): LatestPlanRef | null {
  let sawHumanPrompt = false
  for (let i = thread.order.length - 1; i >= 0; i--) {
    const entry = thread.byId[thread.order[i]!]
    if (!entry) continue
    if (entry.kind === 'plan') {
      return {
        entry,
        index: i,
        ownTurn: !sawHumanPrompt,
        hasActiveStep: entry.items.some((item) => item.status === 'in_progress'),
      }
    }
    if (isHumanTurnStart(entry)) {
      sawHumanPrompt = true
    }
  }
  return null
}

/** Returns the items of the latest plan entry carrying at least one linked session id, else null. */
export function latestPlanWithLinks(thread: ThreadState): PlanItem[] | null {
  for (let i = thread.order.length - 1; i >= 0; i--) {
    const entry = thread.byId[thread.order[i]!]
    if (entry?.kind !== 'plan') continue
    if (entry.items.some((item) => (item.sessionIds?.length ?? 0) > 0)) {
      return entry.items.map((item) =>
        item.sessionIds ? { ...item, sessionIds: [...item.sessionIds] } : { ...item },
      )
    }
  }
  return null
}

/**
 * Picks which step index a newly spawned child/subagent session should attach to, or `-1`:
 * 1. Single `in_progress` step → that step.
 * 2. Multiple `in_progress` steps → unique best text match against `childText`, else the last
 *    `in_progress` step (most recently activated).
 * 3. No `in_progress` step and `allowPendingFallback` is true → first `pending` step.
 */
export function pickPlanStepForChild(
  items: readonly PlanItem[],
  options?: { allowPendingFallback?: boolean; childText?: string | null },
): number {
  const activeIndices: number[] = []
  for (let i = 0; i < items.length; i++) {
    if (items[i]!.status === 'in_progress') activeIndices.push(i)
  }
  if (activeIndices.length === 1) return activeIndices[0]!
  if (activeIndices.length > 1) {
    const hint = options?.childText?.trim()
    if (hint) {
      let bestIndex = -1
      let bestScore = 0
      let tied = false
      for (const index of activeIndices) {
        const score = textSimilarity(items[index]!.content, hint)
        if (score > bestScore) {
          bestScore = score
          bestIndex = index
          tied = false
        } else if (score === bestScore && score > 0) {
          tied = true
        }
      }
      if (bestIndex >= 0 && !tied && bestScore >= SIMILARITY_CHILD_DISAMBIGUATE_MIN) {
        return bestIndex
      }
    }
    return activeIndices[activeIndices.length - 1]!
  }
  if (options?.allowPendingFallback) {
    return items.findIndex((item) => item.status === 'pending')
  }
  return -1
}

/**
 * Links `sessionId` to the active step of `items`, returning a new array when changed or `null`
 * when already linked or no eligible step exists.
 */
export function attachSessionToPlanItems(
  items: readonly PlanItem[],
  sessionId: string,
  options?: { allowPendingFallback?: boolean; childText?: string | null },
): PlanItem[] | null {
  if (!sessionId) return null
  for (const item of items) {
    if (item.sessionIds?.includes(sessionId)) return null
  }
  const target = pickPlanStepForChild(items, options)
  if (target < 0) return null
  return items.map((item, index) =>
    index === target ? withSessionIds(item, [...(item.sessionIds ?? []), sessionId]) : item,
  )
}

/**
 * Carries linked `sessionIds` forward from `previous` plan items into `incoming` plan items:
 * 1. Exact normalized content match (preferring identical index when duplicated).
 * 2. Greedy highest text-similarity match above mode threshold.
 * 3. Same-index fallback on equal-length in-place updates when a step was reworded.
 */
export function mergePlanStepSessions(
  previous: readonly PlanItem[],
  incoming: readonly PlanItem[],
  options: { mode: 'update' | 'new_turn'; allowedSessionIds?: ReadonlySet<string> },
): PlanItem[] {
  const { mode, allowedSessionIds } = options
  const prevLinks = previous.map((item) => dedupeIds(item.sessionIds, allowedSessionIds))
  const hasPrevLinks = prevLinks.some((ids) => ids.length > 0)
  if (!hasPrevLinks) {
    return incoming.map((item) =>
      withSessionIds(item, dedupeIds(item.sessionIds, allowedSessionIds)),
    )
  }

  const nextLinks: string[][] = incoming.map((item) =>
    dedupeIds(item.sessionIds, allowedSessionIds),
  )
  const usedPrev = new Set<number>()
  const usedNext = new Set<number>()

  const prevNorm = previous.map((item) => normalizePlanText(item.content))
  const nextNorm = incoming.map((item) => normalizePlanText(item.content))

  const mergeInto = (prevIndex: number, nextIndex: number): void => {
    const existing = nextLinks[nextIndex]!
    const seen = new Set(existing)
    for (const id of prevLinks[prevIndex]!) {
      if (!seen.has(id)) {
        seen.add(id)
        existing.push(id)
      }
    }
    usedPrev.add(prevIndex)
    usedNext.add(nextIndex)
  }

  // Pass 1: exact normalized content match, preferring identical index first.
  for (let i = 0; i < previous.length; i++) {
    if (prevLinks[i]!.length === 0 || !prevNorm[i]) continue
    if (i < incoming.length && !usedNext.has(i) && nextNorm[i] === prevNorm[i]) {
      mergeInto(i, i)
    }
  }
  for (let i = 0; i < previous.length; i++) {
    if (usedPrev.has(i) || prevLinks[i]!.length === 0 || !prevNorm[i]) continue
    for (let j = 0; j < incoming.length; j++) {
      if (usedNext.has(j) || nextNorm[j] !== prevNorm[i]) continue
      mergeInto(i, j)
      break
    }
  }

  // Pass 2: best-match text similarity for renamed or lightly edited steps.
  const threshold = mode === 'update' ? SIMILARITY_UPDATE_MIN : SIMILARITY_NEW_TURN_MIN
  const pairs: Array<{ prevIndex: number; nextIndex: number; score: number }> = []
  for (let i = 0; i < previous.length; i++) {
    if (usedPrev.has(i) || prevLinks[i]!.length === 0) continue
    for (let j = 0; j < incoming.length; j++) {
      if (usedNext.has(j)) continue
      const score = textSimilarity(previous[i]!.content, incoming[j]!.content)
      if (score >= threshold) pairs.push({ prevIndex: i, nextIndex: j, score })
    }
  }
  pairs.sort((a, b) => b.score - a.score || a.prevIndex - b.prevIndex || a.nextIndex - b.nextIndex)
  for (const pair of pairs) {
    if (usedPrev.has(pair.prevIndex) || usedNext.has(pair.nextIndex)) continue
    mergeInto(pair.prevIndex, pair.nextIndex)
  }

  // Pass 3: same-index fallback on equal-length in-place plan edits where a step was rewritten.
  if (mode === 'update' && previous.length === incoming.length) {
    for (let i = 0; i < previous.length; i++) {
      if (usedPrev.has(i) || usedNext.has(i) || prevLinks[i]!.length === 0) continue
      if (incoming[i]!.status !== 'pending' || previous[i]!.status === 'pending') {
        mergeInto(i, i)
      }
    }
  }

  return incoming.map((item, index) => withSessionIds(item, nextLinks[index]!))
}

function isChildRunning(summary: SessionSummary): boolean {
  return (
    summary.status === 'running' ||
    summary.status === 'starting' ||
    summary.status === 'awaiting_permission' ||
    isActivelyRunning(summary)
  )
}

function childMatchText(summary: SessionSummary): string {
  return [summary.title, summary.description].filter(Boolean).join(' ').trim()
}

/** Collects unique child session ids referenced inside the plan's turn in `threadState`. */
export function collectPlanTurnChildIds(
  plan: PlanEntry,
  threadState: ThreadState | null,
): string[] {
  if (!threadState) return []
  const order = threadState.order
  const planPos = order.indexOf(plan.id)

  let start = 0
  if (planPos >= 0) {
    for (let i = planPos - 1; i >= 0; i--) {
      if (isHumanTurnStart(threadState.byId[order[i]!])) {
        start = i + 1
        break
      }
    }
  }

  const allDone = plan.items.every((item) => item.status === 'completed')
  let end = order.length
  if (allDone && planPos >= 0) {
    for (let i = planPos + 1; i < order.length; i++) {
      if (isHumanTurnStart(threadState.byId[order[i]!])) {
        end = i
        break
      }
    }
  }

  const seen = new Set<string>()
  const ids: string[] = []
  for (let i = start; i < end; i++) {
    const entry = threadState.byId[order[i]!]
    if (!entry) continue
    if (entry.kind !== 'subagent' && entry.kind !== 'session_started') continue
    if (!seen.has(entry.sessionId)) {
      seen.add(entry.sessionId)
      ids.push(entry.sessionId)
    }
  }
  return ids
}

/**
 * Resolves each plan step's linked child/subagent sessions for rendering in the top-bar plan menu.
 *
 * Uses authoritative `PlanItem.sessionIds` whenever any step in the plan carries them (so steps
 * handled directly in the main session remain unlinked). Falls back to conservative live-window,
 * running-step, and high-confidence title matching only for legacy persisted plans or older hosts
 * where no step carries `sessionIds`.
 */
export function resolvePlanStepSessions({
  plan,
  threadState,
  sessionsById,
  parentSessionId,
  stepTimes,
}: {
  plan: PlanEntry
  threadState: ThreadState | null
  sessionsById: Readonly<Record<string, SessionSummary>>
  parentSessionId: string
  stepTimes?: ReadonlyArray<PlanStepTiming>
}): SessionSummary[][] {
  const stepCount = plan.items.length
  const resolved: SessionSummary[][] = Array.from({ length: stepCount }, () => [])

  const hasExplicitLinks = plan.items.some((item) => (item.sessionIds?.length ?? 0) > 0)
  if (hasExplicitLinks) {
    for (let i = 0; i < stepCount; i++) {
      const seen = new Set<string>()
      for (const id of plan.items[i]!.sessionIds ?? []) {
        if (seen.has(id)) continue
        const summary = sessionsById[id]
        if (!summary || summary.prepared) continue
        seen.add(id)
        resolved[i]!.push(summary)
      }
    }
    return resolved
  }

  // Fallback for legacy plans (created before PlanItem.sessionIds) or older remote hosts.
  const candidateIds = collectPlanTurnChildIds(plan, threadState)
  const candidateSet = new Set(candidateIds)
  const candidates: SessionSummary[] = []
  for (const id of candidateIds) {
    const summary = sessionsById[id]
    if (summary && !summary.prepared) candidates.push(summary)
  }

  // When the plan lies before loaded pages, include currently running direct children.
  if (candidates.length === 0 && plan.items.some((item) => item.status === 'in_progress')) {
    for (const summary of Object.values(sessionsById)) {
      if (
        summary.parentId === parentSessionId &&
        !summary.prepared &&
        !candidateSet.has(summary.id) &&
        isChildRunning(summary)
      ) {
        candidateSet.add(summary.id)
        candidates.push(summary)
      }
    }
    candidates.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  }

  if (candidates.length === 0) return resolved

  const assigned = new Set<string>()

  // 1. Observed step time windows from the local renderer session.
  if (stepTimes && stepTimes.length === stepCount) {
    for (const child of candidates) {
      let bestIndex = -1
      for (let i = 0; i < stepCount; i++) {
        const timing = stepTimes[i]
        if (timing?.startedAt === undefined) continue
        const start = timing.startedAt - TIME_WINDOW_SLACK_MS
        const end =
          timing.durationMs !== undefined
            ? timing.startedAt + timing.durationMs + TIME_WINDOW_SLACK_MS
            : plan.items[i]!.status === 'in_progress'
              ? Number.POSITIVE_INFINITY
              : timing.startedAt + TIME_WINDOW_SLACK_MS
        if (child.createdAt >= start && child.createdAt <= end) {
          bestIndex = i
        }
      }
      if (bestIndex >= 0) {
        resolved[bestIndex]!.push(child)
        assigned.add(child.id)
      }
    }
  }

  // 2. Actively running children link to the currently in-progress step.
  for (const child of candidates) {
    if (assigned.has(child.id) || !isChildRunning(child)) continue
    const idx = pickPlanStepForChild(plan.items, {
      allowPendingFallback: false,
      childText: childMatchText(child),
    })
    if (idx >= 0) {
      resolved[idx]!.push(child)
      assigned.add(child.id)
    }
  }

  // 3. High-confidence title/description match against started/completed steps (never pending).
  for (const child of candidates) {
    if (assigned.has(child.id)) continue
    const text = childMatchText(child)
    if (!text) continue
    let bestIndex = -1
    let bestScore = 0
    let tied = false
    for (let i = 0; i < stepCount; i++) {
      if (plan.items[i]!.status === 'pending') continue
      const score = textSimilarity(plan.items[i]!.content, text)
      if (score > bestScore) {
        bestScore = score
        bestIndex = i
        tied = false
      } else if (score === bestScore && score > 0) {
        tied = true
      }
    }
    if (bestIndex >= 0 && !tied && bestScore >= SIMILARITY_FALLBACK_MIN) {
      resolved[bestIndex]!.push(child)
      assigned.add(child.id)
    }
  }

  return resolved
}
