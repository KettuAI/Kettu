// Shared model for native harness goals (e.g. Kimi Code CreateGoal/GetGoal/UpdateGoal/goal.update).
// Used across agent-host, storage, session tools, and renderer without Node.js or DOM globals.

export const SESSION_GOAL_STATUSES = ['active', 'paused', 'blocked', 'complete'] as const
export type SessionGoalStatus = (typeof SESSION_GOAL_STATUSES)[number]

export const SESSION_GOAL_ACTORS = ['user', 'model', 'runtime', 'system'] as const
export type SessionGoalActor = (typeof SESSION_GOAL_ACTORS)[number]

export const SESSION_GOAL_ACTIONS = ['pause', 'resume', 'cancel'] as const
export type SessionGoalAction = (typeof SESSION_GOAL_ACTIONS)[number]

export interface SessionGoalCriterion {
  text: string
  /** Reported completion status when provided by the harness; omitted when only plain text exists. */
  completed?: boolean
}

export interface SessionGoalBudget {
  tokenBudget: number | null
  turnBudget: number | null
  wallClockBudgetMs: number | null
  remainingTokens: number | null
  remainingTurns: number | null
  remainingWallClockMs: number | null
  tokenBudgetReached: boolean
  turnBudgetReached: boolean
  wallClockBudgetReached: boolean
  overBudget: boolean
}

export interface SessionGoal {
  goalId: string | null
  objective: string
  /** Raw completion criterion string reported by the harness. */
  completionCriterion: string | null
  /** Optional structured criteria items when parsed or explicitly reported. */
  criteria?: SessionGoalCriterion[]
  status: SessionGoalStatus
  turnsUsed: number
  tokensUsed: number
  wallClockMs: number
  /** Epoch ms when the current active interval started, used for live elapsed display. */
  wallClockResumedAt?: number | null
  budget: SessionGoalBudget
  terminalReason: string | null
  actor: SessionGoalActor | null
  /** True when inherited/imported from an older session and kept paused pending user confirmation. */
  inherited?: true
  /** Epoch ms when the goal state was last observed or updated. */
  updatedAt?: number
}

export function isSessionGoalStatus(value: unknown): value is SessionGoalStatus {
  return value === 'active' || value === 'paused' || value === 'blocked' || value === 'complete'
}

export function isSessionGoalActor(value: unknown): value is SessionGoalActor {
  return value === 'user' || value === 'model' || value === 'runtime' || value === 'system'
}

export function isSessionGoalAction(value: unknown): value is SessionGoalAction {
  return value === 'pause' || value === 'resume' || value === 'cancel'
}

export function isActiveSessionGoal(goal: SessionGoal | null | undefined): boolean {
  return goal?.status === 'active'
}

export function computeGoalBudget(
  limits: {
    tokenBudget?: number | null
    turnBudget?: number | null
    wallClockBudgetMs?: number | null
  },
  used: {
    tokensUsed: number
    turnsUsed: number
    wallClockMs: number
  },
): SessionGoalBudget {
  const tokenBudget = positiveOrNull(limits.tokenBudget)
  const turnBudget = positiveOrNull(limits.turnBudget)
  const wallClockBudgetMs = positiveOrNull(limits.wallClockBudgetMs)
  const tokenBudgetReached = tokenBudget !== null && used.tokensUsed >= tokenBudget
  const turnBudgetReached = turnBudget !== null && used.turnsUsed >= turnBudget
  const wallClockBudgetReached = wallClockBudgetMs !== null && used.wallClockMs >= wallClockBudgetMs
  return {
    tokenBudget,
    turnBudget,
    wallClockBudgetMs,
    remainingTokens: tokenBudget === null ? null : Math.max(0, tokenBudget - used.tokensUsed),
    remainingTurns: turnBudget === null ? null : Math.max(0, turnBudget - used.turnsUsed),
    remainingWallClockMs:
      wallClockBudgetMs === null ? null : Math.max(0, wallClockBudgetMs - used.wallClockMs),
    tokenBudgetReached,
    turnBudgetReached,
    wallClockBudgetReached,
    overBudget: tokenBudgetReached || turnBudgetReached || wallClockBudgetReached,
  }
}

export function goalElapsedMs(goal: SessionGoal, now: number): number {
  const base = nonNegNumber(goal.wallClockMs)
  if (
    goal.status === 'active' &&
    typeof goal.wallClockResumedAt === 'number' &&
    Number.isFinite(goal.wallClockResumedAt) &&
    now > goal.wallClockResumedAt
  ) {
    return base + (now - goal.wallClockResumedAt)
  }
  return base
}

/**
 * Splits a plain-text completion criterion string into displayable criteria rows.
 * Only sets `completed` when explicit markdown checkbox markers (`[x]` / `[ ]`) are present;
 * otherwise leaves `completed` undefined so the UI knows per-criterion progress is unreported.
 */
export function parseGoalCriteria(
  completionCriterion: string | null | undefined,
): SessionGoalCriterion[] {
  if (!completionCriterion) return []
  const trimmed = completionCriterion.trim()
  if (!trimmed) return []
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const out: SessionGoalCriterion[] = []
  for (const line of lines) {
    const check = /^(?:[-*+]\s+|\d+[.)]\s+)?\[([ xX])\]\s+(.+)$/.exec(line)
    if (check) {
      out.push({ text: check[2]!.trim(), completed: check[1]!.toLowerCase() === 'x' })
      continue
    }
    const stripped = line.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '').trim()
    if (stripped) out.push({ text: stripped })
  }
  return out
}

/** Whether every criterion item carries an explicit reported completion boolean. */
export function hasPerCriterionProgress(criteria: readonly SessionGoalCriterion[]): boolean {
  return criteria.length > 0 && criteria.every((item) => typeof item.completed === 'boolean')
}

export function cloneSessionGoal(goal: SessionGoal): SessionGoal {
  return {
    ...goal,
    budget: { ...goal.budget },
    ...(goal.criteria ? { criteria: goal.criteria.map((item) => ({ ...item })) } : {}),
  }
}

export function parseStoredSessionGoal(value: unknown): { goal?: SessionGoal } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const raw = value as Record<string, unknown>
  const objective = typeof raw.objective === 'string' ? raw.objective.trim() : ''
  if (!objective || !isSessionGoalStatus(raw.status)) return {}
  const turnsUsed = nonNegNumber(raw.turnsUsed)
  const tokensUsed = nonNegNumber(raw.tokensUsed)
  const wallClockMs = nonNegNumber(raw.wallClockMs)
  const rawBudget =
    typeof raw.budget === 'object' && raw.budget !== null
      ? (raw.budget as Record<string, unknown>)
      : {}
  const budget = computeGoalBudget(
    {
      tokenBudget: numOrNull(rawBudget.tokenBudget),
      turnBudget: numOrNull(rawBudget.turnBudget),
      wallClockBudgetMs: numOrNull(rawBudget.wallClockBudgetMs),
    },
    { tokensUsed, turnsUsed, wallClockMs },
  )
  const completionCriterion =
    typeof raw.completionCriterion === 'string' && raw.completionCriterion.trim() !== ''
      ? raw.completionCriterion.trim()
      : null
  const criteria = parseStoredCriteria(raw.criteria)
  const goalId = typeof raw.goalId === 'string' && raw.goalId.trim() !== '' ? raw.goalId : null
  const terminalReason =
    typeof raw.terminalReason === 'string' && raw.terminalReason.trim() !== ''
      ? raw.terminalReason.trim()
      : null
  const actor = isSessionGoalActor(raw.actor) ? raw.actor : null
  const wallClockResumedAt =
    typeof raw.wallClockResumedAt === 'number' &&
    Number.isFinite(raw.wallClockResumedAt) &&
    raw.wallClockResumedAt > 0
      ? raw.wallClockResumedAt
      : null
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
      ? raw.updatedAt
      : undefined
  return {
    goal: {
      goalId,
      objective,
      completionCriterion,
      ...(criteria.length > 0 ? { criteria } : {}),
      status: raw.status,
      turnsUsed,
      tokensUsed,
      wallClockMs,
      ...(wallClockResumedAt !== null ? { wallClockResumedAt } : {}),
      budget,
      terminalReason,
      actor,
      ...(raw.inherited === true ? { inherited: true as const } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    },
  }
}

function parseStoredCriteria(value: unknown): SessionGoalCriterion[] {
  if (!Array.isArray(value)) return []
  const out: SessionGoalCriterion[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const text = typeof rec.text === 'string' ? rec.text.trim() : ''
    if (!text) continue
    out.push(typeof rec.completed === 'boolean' ? { text, completed: rec.completed } : { text })
  }
  return out
}

function nonNegNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function positiveOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}
