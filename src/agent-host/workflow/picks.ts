// Who does a step: the facts an agent picks from, the checks a pick must pass, and whether a pinned
// or kept person can start now. Kettu checks only what can be told right or wrong, never whether a
// pick is a good one, and never picks itself.

import type { AgentAccount, PlanLimit, RoleSuggests } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import { carriedEffort } from '@shared/effort'
import {
  isInAutoModelPool,
  WORKFLOW_STEP_HARNESSES,
  type AutoModelCandidate,
  type BlockedReason,
  type CheckLine,
  type CustomModelTier,
  type PickCheck,
  type PoolCandidateDiagnostic,
  type WorkflowStep,
  type StepPick,
  type StepTools,
} from '@shared/workflow'
import type { AgentId, HarnessId } from '@shared/thread'
import type { ModelNote } from '../catalog'
import { t } from '../i18n'
import type { TaskRecord } from './model'

/** Every harness Kettu supports can run workflow steps. */
export const STEP_HARNESSES: ReadonlySet<HarnessId> = new Set(WORKFLOW_STEP_HARNESSES)

export interface WorkflowModel {
  value: string
  name: string
  modelId?: string
  note: ModelNote | null
  /** The efforts it offers; null when it offers none or they are not known. */
  efforts: string[] | null
  /** 是否为用户手填保存的自定义/中转模型。 */
  custom?: boolean
  /** Of a provider that came with being added, which Auto uses only when the user allows it. */
  byDefault?: boolean
  /** 用户给自定义模型标注的能力档位，供 Auto 模式按复杂度挑选用。 */
  tier?: CustomModelTier
}

/** An agent as the engine sees it when it checks or offers it. */
export interface WorkflowAgent {
  id: AgentId
  name: string
  harness: HarnessId
  disabled: boolean
  /** Removed from Kettu or not installed. */
  missing: boolean
  account: Pick<AgentAccount, 'kind' | 'label' | 'tier'> | null
  /** Paid by the token through an API key, which Auto leaves alone unless allowed. */
  apiKey: boolean
  /** Its sessions get Kettu's MCP server, which a step reports through. */
  kettu: boolean
  /** The models it lists, or null before Kettu has read them. */
  models: WorkflowModel[] | null
  /** Concrete default model resolved when a pick omits model (remembered valid model or agent default). */
  defaultModel?: string | null
  /** The efforts it offers when it lists no models, or null for none. */
  efforts: string[] | null
  /** Its plan limits that hold back `model`. */
  limits(model: string | null): PlanLimit[]
  /**
   * The Skills and MCP servers a step's session of it can be handed, by name: the host's that are
   * installed and on, whichever agents they go to otherwise.
   */
  skills: ReadonlySet<string>
  mcp: ReadonlySet<string>
}

/** The tools a step names that its session could not be handed. */
export function missingTools(agent: WorkflowAgent, tools: StepTools): string[] {
  return [
    ...tools.mcp.filter((name) => !agent.mcp.has(name)),
    ...tools.skills.filter((name) => !agent.skills.has(name)),
  ]
}

/** A step's role and what it suggests, for whoever picks the step's agent. */
export interface RoleHint {
  name: string
  suggests: RoleSuggests
}

export interface PickFacts {
  steps: {
    id: string
    name: string
    prompt: string
    hint: string | null
    tools: StepTools
    /** What the step's role suggests; a hint for the pick, never a pin. */
    role?: RoleHint
    reviews: { stepId: string; name: string; agentId: AgentId; model: string | null }[]
  }[]
  task: {
    text: string
    /** The starting/main session agent, model and effort inherited when a pick omits them. */
    inherited?: StepPick | null
    /** Locked `(Agent, Model)` candidate pool when Auto is restricted for this task. */
    candidatePool?: AutoModelCandidate[]
  }
  agents: {
    id: AgentId
    name: string
    harness: HarnessId
    billing: 'subscription' | 'api_key' | 'other'
    account: string | null
    models: {
      value: string
      name: string
      rank: number | null
      price: { input: number; output: number } | null
      note: string | null
      efforts: string[] | null
    }[]
    efforts: string[] | null
    limits: { label: string; usedPercent: number | null; resetsAt: number | null }[]
  }[]
  history: {
    stepId: string
    agentId: AgentId
    model: string | null
    effort: string | null
    runs: number
    medianMinutes: number | null
    sentBack: number
  }[]
}

/** A limit window that is used up now. */
export function reachedLimit(limits: readonly PlanLimit[], now: number): PlanLimit | null {
  return (
    limits.find(
      (limit) =>
        limit.state === 'reached' &&
        !limit.extraUsage &&
        (limit.resetsAt === null || limit.resetsAt > now),
    ) ?? null
  )
}

/** 判断某模型是否为未出现在官方静态目录中的自定义/中转透传模型。 */
function isCustomPassthroughModel(agent: WorkflowAgent | undefined, model: string | null): boolean {
  if (!model || model.trim() === '') return false
  if (!agent || agent.models === null) return true
  const found = agent.models.find((m) => m.value === model)
  return !found || found.custom === true
}

export function effortsOf(agent: WorkflowAgent, model: string | null): string[] | null {
  if (agent.models === null || model === null) return agent.efforts
  const entry = agent.models.find((m) => m.value === model)
  if (!entry || entry.custom) return agent.efforts
  return entry.efforts ?? agent.efforts
}

/**
 * 解析步骤的最终选模型配置（相对发起会话继承值与目标 Agent）：
 * - 步骤显式指定的模型（`pick.model !== null`，含自定义/中转模型 ID）始终原样保留；
 * - 未指定模型（`pick.model === null`）时：同 Agent 直接继承 `inherited.model`（包含自定义/中转模型，
 *   不再因不在静态目录里被丢弃）；跨 Agent 时仅当目标目录显式列出该模型（避免跨 harness 的 `default` 冲突）才继承；
 * - 未指定思考深度（`pick.effort === null`）且沿用继承模型时：已知目录模型按 `carriedEffort` 兼容映射，
 *   自定义透传模型或尚未读取目录时直接保留 `inherited.effort`。
 */
export function resolveStepPick(
  pick: StepPick,
  inherited: StepPick | null,
  agent: WorkflowAgent | undefined,
): StepPick {
  if (!inherited) return { ...pick }
  const sameAgent = pick.agentId === inherited.agentId
  const sameHarness = harnessOf(pick.agentId) === harnessOf(inherited.agentId)

  let model = pick.model
  let inheritedModelApplied = false
  if (model === null && inherited.model !== null && inherited.model.trim() !== '') {
    if (sameAgent) {
      // 同 Agent 无条件继承发起会话模型（含自定义/中转模型 ID）。
      model = inherited.model
      inheritedModelApplied = true
    } else if (
      agent?.models !== null &&
      agent?.models !== undefined &&
      (inherited.model !== 'default' || sameHarness) &&
      agent.models.some((m) => m.value === inherited.model)
    ) {
      model = inherited.model
      inheritedModelApplied = true
    }
  }

  let effort = pick.effort
  const matchesInheritedModel =
    inheritedModelApplied ||
    (sameAgent && inherited.model !== null && model === inherited.model) ||
    (sameAgent && inherited.model === null && model === null)
  if (effort === null && inherited.effort !== null && matchesInheritedModel) {
    const passthrough = isCustomPassthroughModel(agent, model)
    const offeredEfforts = agent ? effortsOf(agent, model) : null
    if (!passthrough && offeredEfforts !== null && offeredEfforts.length > 0) {
      effort = carriedEffort(offeredEfforts, inherited.effort)
    } else if (
      sameAgent &&
      (passthrough || !agent || (agent.models === null && agent.efforts === null))
    ) {
      effort = inherited.effort
    }
  }

  const fast =
    pick.fast !== undefined || pick.serviceTier
      ? pick.fast
      : sameAgent && typeof inherited.fast === 'boolean'
        ? inherited.fast
        : undefined

  return {
    agentId: pick.agentId,
    model,
    effort,
    ...(fast !== undefined ? { fast } : {}),
    ...(pick.serviceTier ? { serviceTier: pick.serviceTier } : {}),
    ...(pick.host !== undefined ? { host: pick.host } : {}),
    ...(pick.project !== undefined ? { project: pick.project } : {}),
    ...(pick.permissionMode !== undefined ? { permissionMode: pick.permissionMode } : {}),
  }
}

/** 校验给定选模型方案当前是否被阻塞（返回 null 表示可直接运行）。 */
export function blockedFor(
  agent: WorkflowAgent | undefined,
  pick: StepPick,
  step: WorkflowStep,
  now: number,
  options?: { ignorePlanLimits?: boolean },
): BlockedReason | null {
  const unusable = (why: Extract<BlockedReason, { kind: 'unusable' }>['why']): BlockedReason => ({
    kind: 'unusable',
    agentId: pick.agentId,
    why,
  })
  if (!agent || agent.missing) return unusable('removed')
  if (agent.disabled) return unusable('disabled')
  if (!STEP_HARNESSES.has(agent.harness)) return unusable('harness')
  const missing = missingTools(agent, step.tools)
  if (missing.length > 0) return { kind: 'tools', missing }
  // 非空自定义/中转模型 ID 全链路透传放行，仅拦截空白非法值。
  if (pick.model !== null && pick.model.trim() === '') return unusable('model')
  const passthrough = isCustomPassthroughModel(agent, pick.model)
  if (!passthrough) {
    const efforts = effortsOf(agent, pick.model)
    if (efforts !== null && pick.effort !== null && !efforts.includes(pick.effort)) {
      return unusable('effort')
    }
  }
  if (!options?.ignorePlanLimits) {
    const reached = reachedLimit(agent.limits(pick.model), now)
    if (reached) return { kind: 'limit', agentId: pick.agentId, resetsAt: reached.resetsAt }
  }
  return null
}

/** The latest done round of each step a review step reviews: who did it. */
export function reviewed(
  task: TaskRecord,
  step: WorkflowStep,
): { stepId: string; agentId: AgentId; model: string | null }[] {
  return step.reviewOf.flatMap((stepId) => {
    const round = task.rounds.findLast(
      (r) =>
        r.stepId === stepId &&
        r.by !== null &&
        (r.state !== 'stopped' || r.startedAt !== null || r.outcome !== null),
    )
    return round?.by ? [{ stepId, agentId: round.by.agentId, model: round.by.model }] : []
  })
}

export interface PickInput {
  step: string
  agent: string
  model: string | null
  effort: string | null
  reason: string
}

/** Returns the effective locked Auto candidate pool for a task, or null when unrestricted. */
export function effectiveAutoPool(
  task: Pick<TaskRecord, 'stepModel' | 'autoPool'>,
): readonly AutoModelCandidate[] | null {
  if (task.stepModel?.mode === 'auto' && task.stepModel.pool !== undefined) {
    return task.stepModel.pool
  }
  return task.autoPool ?? null
}

/**
 * The Auto candidate pool that holds for who does `step`, or null when none does. It holds for what
 * Auto chooses: every step of an Auto task, and in other tasks a step with a role, unless the user
 * fixed its model by a pin or by locking the task to one.
 */
export function poolForStep(
  task: Pick<TaskRecord, 'stepModel' | 'autoPool'>,
  step: WorkflowStep,
  autoModeTask: boolean,
  pinned: boolean,
): readonly AutoModelCandidate[] | null {
  if (!autoModeTask) {
    if (step.role === undefined || pinned || task.stepModel?.mode === 'locked') return null
  }
  return effectiveAutoPool(task)
}

/**
 * Resolves omitted model/effort through inherited session values and the agent's concrete default
 * model so pool validation can never be bypassed by `model: null` or default-model fallback.
 */
export function resolveConcretePick(
  pick: StepPick,
  inherited: StepPick | null,
  agent: WorkflowAgent | undefined,
): StepPick {
  const resolved = resolveStepPick(pick, inherited, agent)
  if (resolved.model !== null) return resolved
  const fallbackModel = agent?.defaultModel?.trim() || null
  if (!fallbackModel) return resolved
  let effort = resolved.effort
  if (effort !== null && agent && !isCustomPassthroughModel(agent, fallbackModel)) {
    const offered = effortsOf(agent, fallbackModel)
    if (offered !== null) {
      effort = offered.length > 0 ? carriedEffort(offered, effort) : null
    }
  }
  return { ...resolved, model: fallbackModel, effort }
}

export interface EvaluatedPoolCandidate {
  candidate: AutoModelCandidate
  agent: WorkflowAgent
  pick: StepPick
}

export interface PoolEvaluation {
  usable: EvaluatedPoolCandidate[]
  issues: PoolCandidateDiagnostic[]
}

/** Evaluates every `(Agent, Model)` pair in a restricted Auto pool for `step` at `now`. */
export function evaluateAutoModelPool(
  pool: readonly AutoModelCandidate[],
  step: WorkflowStep,
  agents: readonly WorkflowAgent[],
  allowed: (agent: WorkflowAgent) => boolean,
  now: number,
  options?: { ignorePlanLimits?: boolean },
): PoolEvaluation {
  const usable: EvaluatedPoolCandidate[] = []
  const issues: PoolCandidateDiagnostic[] = []
  for (const candidate of pool) {
    const agent = agents.find((a) => a.id === candidate.agentId)
    if (!agent || agent.missing) {
      issues.push({ agentId: candidate.agentId, model: candidate.model, why: 'removed' })
      continue
    }
    if (agent.disabled) {
      issues.push({ agentId: candidate.agentId, model: candidate.model, why: 'disabled' })
      continue
    }
    if (!STEP_HARNESSES.has(agent.harness)) {
      issues.push({ agentId: candidate.agentId, model: candidate.model, why: 'harness' })
      continue
    }
    if (!allowed(agent)) {
      issues.push({ agentId: candidate.agentId, model: candidate.model, why: 'not_allowed' })
      continue
    }
    const model = candidate.model.trim()
    if (!model || (agent.models !== null && !agent.models.some((entry) => entry.value === model))) {
      issues.push({ agentId: candidate.agentId, model: candidate.model, why: 'model' })
      continue
    }
    const missing = missingTools(agent, step.tools)
    if (missing.length > 0) {
      issues.push({
        agentId: candidate.agentId,
        model,
        why: 'tools',
        missingTools: missing,
      })
      continue
    }
    if (!options?.ignorePlanLimits) {
      const reached = reachedLimit(agent.limits(model), now)
      if (reached) {
        issues.push({
          agentId: candidate.agentId,
          model,
          why: 'limit',
          resetsAt: reached.resetsAt,
        })
        continue
      }
    }
    usable.push({
      candidate: { agentId: agent.id, model },
      agent,
      pick: { agentId: agent.id, model, effort: null },
    })
  }
  return { usable, issues }
}

export function poolUnavailableReason(
  pool: readonly AutoModelCandidate[],
  issues: PoolCandidateDiagnostic[],
): Extract<BlockedReason, { kind: 'pool_unavailable' }> {
  return { kind: 'pool_unavailable', empty: pool.length === 0, issues }
}

export type CrossReviewPickResult =
  | { kind: 'keep' }
  | { kind: 'switched_agent'; pick: StepPick; agentName: string }
  | { kind: 'switched_model'; pick: StepPick; agentName: string; model: string }
  | { kind: 'same_model'; scope: 'pool' | 'auto' }

/** Picks the best usable `(Agent, Model)` from a restricted pool for `step`. */
export function selectPoolCandidate(params: {
  pool: readonly AutoModelCandidate[]
  step: WorkflowStep
  agents: readonly WorkflowAgent[]
  allowed: (agent: WorkflowAgent) => boolean
  now: number
  ignorePlanLimits: boolean
  preferred?: StepPick | null
  exclude?: readonly { agentId: AgentId; model: string | null }[]
}): StepPick | null {
  const {
    pool,
    step,
    agents,
    allowed,
    now,
    ignorePlanLimits,
    preferred = null,
    exclude = [],
  } = params
  const evaluation = evaluateAutoModelPool(pool, step, agents, allowed, now, { ignorePlanLimits })
  const usable =
    exclude.length > 0
      ? evaluation.usable.filter(
          (entry) => !exclude.some((done) => sameModelTarget(done, entry.pick, agents)),
        )
      : evaluation.usable
  if (usable.length === 0) return null
  const chosen =
    (preferred && preferred.model !== null
      ? usable.find(
          (u) => u.candidate.agentId === preferred.agentId && u.candidate.model === preferred.model,
        )
      : undefined) ??
    (preferred ? usable.find((u) => u.candidate.agentId === preferred.agentId) : undefined) ??
    usable.find((u) => !u.agent.apiKey) ??
    usable[0]!
  let effort: string | null = null
  if (
    preferred &&
    preferred.effort !== null &&
    preferred.agentId === chosen.candidate.agentId &&
    preferred.model === chosen.candidate.model
  ) {
    const offered = effortsOf(chosen.agent, chosen.candidate.model)
    effort =
      offered !== null
        ? offered.length > 0
          ? carriedEffort(offered, preferred.effort)
          : null
        : preferred.effort
  }
  return {
    agentId: chosen.candidate.agentId,
    model: chosen.candidate.model,
    effort,
  }
}

/** Whether `step` enforces cross-review separation for `task` (neither locked nor explicitly shared). */
export function enforcesCrossReview(task: TaskRecord, step: WorkflowStep): boolean {
  return (
    step.reviewOf.length > 0 &&
    task.stepModel?.mode !== 'locked' &&
    !task.allowSharedReviewSteps?.includes(step.id)
  )
}

/** Whether `pick` collides with any reviewed step's latest execution on `task`. */
export function collidesWithReviewed(
  task: TaskRecord,
  step: WorkflowStep,
  pick: { agentId: AgentId; model: string | null },
  agents: readonly WorkflowAgent[],
): boolean {
  return (
    enforcesCrossReview(task, step) &&
    reviewed(task, step).some((done) => sameModelTarget(done, pick, agents))
  )
}

/** Localized reason when cross-review avoidance switches a review step away from `previousAgentId`. */
export function crossReviewSwitchReason(
  previousAgentId: AgentId,
  chosen: StepPick,
  agents: readonly WorkflowAgent[],
): string {
  const agentName = agents.find((a) => a.id === chosen.agentId)?.name ?? chosen.agentId
  return chosen.agentId !== previousAgentId
    ? t('tasks.crossReviewSwitched', { agent: agentName })
    : t('tasks.crossReviewSwitchedModel', { agent: agentName, model: chosen.model ?? '' })
}

/** Whether a previous/held/retry pick inside an Auto candidate pool remains directly usable. */
export function isPoolPickUsable(params: {
  agent: WorkflowAgent | undefined
  concrete: StepPick
  step: WorkflowStep
  pool: readonly AutoModelCandidate[]
  allowed: boolean
  now?: number
  ignorePlanLimits?: boolean
}): boolean {
  const { agent, concrete, step, pool, allowed, now, ignorePlanLimits } = params
  return (
    agent !== undefined &&
    !agent.disabled &&
    !agent.missing &&
    STEP_HARNESSES.has(agent.harness) &&
    allowed &&
    isInAutoModelPool(pool, concrete.agentId, concrete.model) &&
    (agent.models === null || agent.models.some((m) => m.value === concrete.model)) &&
    (now === undefined || blockedFor(agent, concrete, step, now, { ignorePlanLimits }) === null)
  )
}

/** Whether two picks target the same concrete `(agentId, model)` pair, resolving omitted defaults. */
export function sameModelTarget(
  a: { agentId: AgentId; model: string | null },
  b: { agentId: AgentId; model: string | null },
  agents: readonly WorkflowAgent[],
  options?: { conservativeOnUnknownDefault?: boolean },
): boolean {
  if (a.agentId !== b.agentId) return false
  const norm = (value: string | null): string | null => value?.trim() || null
  const rawA = norm(a.model)
  const rawB = norm(b.model)
  if (rawA === rawB) return true
  const agent = agents.find((entry) => entry.id === a.agentId)
  const defaultModel =
    agent?.defaultModel?.trim() ||
    (agent?.models && agent.models.length === 1 ? agent.models[0]!.value.trim() || null : null)
  const modelA = rawA ?? defaultModel
  const modelB = rawB ?? defaultModel
  if (modelA === null || modelB === null) {
    return options?.conservativeOnUnknownDefault === true
  }
  return modelA === modelB
}

/**
 * Whether an automatic plan-limit account handoff to `(agentId, model)` stays inside `task`'s
 * policy: blocks `locked` tasks, enforces `autoPick` / pool / cross-review for `auto` and `follow`.
 */
export function allowsAutoFallbackTarget(params: {
  task: TaskRecord
  step: WorkflowStep
  autoModeTask: boolean
  agentId: AgentId
  model: string
  agents: readonly WorkflowAgent[]
  allowed: (agent: WorkflowAgent) => boolean
}): boolean {
  const { task, step, autoModeTask, agentId, model, agents, allowed } = params
  if (task.stepModel?.mode === 'locked') return false

  const crossReview = enforcesCrossReview(task, step)
  const enforcePool = autoModeTask || step.role !== undefined || crossReview
  const pool = effectiveAutoPool(task)
  if (enforcePool && pool !== null && !isInAutoModelPool(pool, agentId, model)) return false

  const agent = agents.find((a) => a.id === agentId)
  if (!agent || agent.disabled || agent.missing || !STEP_HARNESSES.has(agent.harness)) {
    return false
  }
  if (!allowed(agent)) return false

  if (
    crossReview &&
    reviewed(task, step).some((done) =>
      sameModelTarget(done, { agentId, model }, agents, {
        conservativeOnUnknownDefault: true,
      }),
    )
  ) {
    return false
  }
  return true
}

/**
 * Picks an alternative reviewer strictly inside Auto's allowed scope when a review step's default
 * pick collides with the model that completed a reviewed step. Uses the task/settings candidate
 * pool when set, otherwise falls back to Settings' allowed Auto agents.
 */
export function pickCrossReviewAlternative(params: {
  task: TaskRecord
  step: WorkflowStep
  basePick: StepPick
  inherited: StepPick
  agents: readonly WorkflowAgent[]
  allowed: (agent: WorkflowAgent) => boolean
  now: number
  pool: readonly AutoModelCandidate[] | null
}): CrossReviewPickResult {
  const { task, step, basePick, inherited, agents, allowed, now, pool } = params
  if (step.reviewOf.length === 0) return { kind: 'keep' }
  const reviewedDone = reviewed(task, step)
  if (!reviewedDone.some((done) => sameModelTarget(done, basePick, agents))) return { kind: 'keep' }

  const ignorePlanLimits = task.ignorePlanLimits === true
  if (pool !== null) {
    const evaluation = evaluateAutoModelPool(pool, step, agents, allowed, now, { ignorePlanLimits })
    const distinct = evaluation.usable.filter(
      (entry) => !reviewedDone.some((done) => sameModelTarget(done, entry.pick, agents)),
    )
    const chosen =
      distinct.find((entry) => entry.agent.id !== basePick.agentId && !entry.agent.apiKey) ??
      distinct.find((entry) => entry.agent.id !== basePick.agentId) ??
      distinct.find((entry) => !entry.agent.apiKey) ??
      distinct[0]
    if (chosen) {
      return {
        kind: 'switched_model',
        pick: chosen.pick,
        agentName: chosen.agent.name,
        model: chosen.candidate.model,
      }
    }
    return { kind: 'same_model', scope: 'pool' }
  }

  const eligible = agents.filter(
    (agent) =>
      !agent.disabled && !agent.missing && STEP_HARNESSES.has(agent.harness) && allowed(agent),
  )
  const candidates = [
    ...eligible.filter((agent) => !agent.apiKey),
    ...eligible.filter((agent) => agent.apiKey),
  ]
  for (const candidate of candidates) {
    if (candidate.id === basePick.agentId) continue
    const pick = resolveStepPick(
      { agentId: candidate.id, model: null, effort: null },
      inherited,
      candidate,
    )
    if (
      !reviewedDone.some((done) => sameModelTarget(done, pick, agents)) &&
      blockedFor(candidate, pick, step, now, { ignorePlanLimits }) === null
    ) {
      return { kind: 'switched_agent', pick, agentName: candidate.name }
    }
  }
  for (const candidate of candidates) {
    for (const m of candidate.models ?? []) {
      if (m.byDefault) continue
      const pick: StepPick = { agentId: candidate.id, model: m.value, effort: null }
      if (
        !reviewedDone.some((done) => sameModelTarget(done, pick, agents)) &&
        blockedFor(candidate, pick, step, now, { ignorePlanLimits }) === null
      ) {
        return { kind: 'switched_model', pick, agentName: candidate.name, model: m.value }
      }
    }
  }
  return { kind: 'same_model', scope: 'auto' }
}

/** Picks an initial local Auto agent for the first step when no candidate pool is set. */
export function pickFirstAutoAgent(
  step: WorkflowStep,
  agents: readonly WorkflowAgent[],
  allowed: (agent: WorkflowAgent) => boolean,
  now: number,
  ignorePlanLimits: boolean,
): WorkflowAgent | undefined {
  const pool = agents.filter(
    (a) =>
      !a.disabled &&
      !a.missing &&
      STEP_HARNESSES.has(a.harness) &&
      allowed(a) &&
      blockedFor(a, { agentId: a.id, model: null, effort: null }, step, now, {
        ignorePlanLimits,
      }) === null,
  )
  return pool.find((a) => !a.apiKey) ?? pool[0]
}

/**
 * Checks one pick. `allowed` says whether Auto may pick an agent; `inherited` is the task's
 * starting/main session pick used to fill omitted model/effort when offered by the chosen agent;
 * `pool` restricts Auto strictly to those `(agentId, model)` pairs when non-null.
 */
export function checkPick(
  pick: PickInput,
  step: WorkflowStep,
  task: TaskRecord,
  agents: readonly WorkflowAgent[],
  allowed: (agent: WorkflowAgent) => boolean,
  now: number,
  inherited: StepPick | null = null,
  pool: readonly AutoModelCandidate[] | null = null,
): { lines: CheckLine<PickCheck>[]; reviewShared: boolean; resolved: StepPick } {
  const lines: CheckLine<PickCheck>[] = []
  const line = (check: PickCheck, ok: boolean, detail: string | null = null) =>
    lines.push({ check, ok, detail: ok ? null : detail })
  const raw: StepPick = {
    agentId: pick.agent as AgentId,
    model: pick.model,
    effort: pick.effort,
  }
  const agent = agents.find((a) => a.id === pick.agent)
  if (!agent || agent.missing) {
    line('agent', false, `No agent "${pick.agent}" is installed; pick one the facts list.`)
    return { lines, reviewShared: false, resolved: raw }
  }
  if (agent.disabled) {
    line('agent', false, `${agent.name} is turned off in Settings.`)
    return { lines, reviewShared: false, resolved: raw }
  }
  if (!STEP_HARNESSES.has(agent.harness)) {
    line('agent', false, `${agent.name} cannot do workflow steps.`)
    return { lines, reviewShared: false, resolved: raw }
  }
  line('agent', true)
  line('allowed', allowed(agent), `The user does not let Auto pick ${agent.name}.`)
  const resolved =
    pool !== null
      ? resolveConcretePick(raw, inherited, agent)
      : resolveStepPick(raw, inherited, agent)
  const matchesInherited =
    inherited !== null && agent.id === inherited.agentId && pick.model === inherited.model
  if (pool !== null) {
    const agentPoolModels = pool.filter((c) => c.agentId === agent.id).map((c) => c.model)
    if (resolved.model === null) {
      line(
        'model',
        false,
        agentPoolModels.length > 0
          ? `This task restricts Auto to a candidate pool; specify one of ${agent.name}'s allowed models: ${agentPoolModels.join(', ')}.`
          : `${agent.name} has no models in this task's Auto candidate pool.`,
      )
    } else if (!isInAutoModelPool(pool, agent.id, resolved.model)) {
      const allowedPairs = pool.map((c) => `${c.agentId}:${c.model}`).join(', ')
      line(
        'model',
        false,
        `${agent.name} with "${resolved.model}" is not in this task's Auto candidate pool` +
          (allowedPairs ? ` (allowed: ${allowedPairs}).` : ' (candidate pool is empty).'),
      )
    } else if (agent.models !== null && !agent.models.some((m) => m.value === resolved.model)) {
      const listed = agent.models.map((m) => m.value)
      line('model', false, `${agent.name} lists these models: ${listed.join(', ')}.`)
    } else {
      line('model', true)
    }
  } else if (pick.model === null) {
    // Omitting model inherits the starting session model or falls back to the agent's own default.
    line('model', true)
  } else if (matchesInherited) {
    // Allow Auto to explicitly reuse the starting session's custom/gateway model.
    line('model', true)
  } else if (agent.models === null) {
    line('model', false, `Kettu does not know ${agent.name}'s models yet; leave model out.`)
  } else {
    const listed = agent.models.map((m) => m.value)
    line(
      'model',
      listed.includes(pick.model),
      `${agent.name} lists these models: ${listed.join(', ')}.`,
    )
  }
  const passthrough = isCustomPassthroughModel(agent, resolved.model)
  const efforts = effortsOf(agent, resolved.model)
  if (pick.effort === null || passthrough) {
    // Omitted effort or custom passthrough model is passed through directly.
    line('effort', true)
  } else if (efforts === null || efforts.length === 0) {
    line('effort', false, `${agent.name} offers no effort here; leave effort out.`)
  } else {
    line(
      'effort',
      efforts.includes(pick.effort),
      `The efforts offered here are: ${efforts.join(', ')}; or leave effort out.`,
    )
  }
  // Steps without Kettu MCP fall back to structured text reporting, so no agent is blocked on MCP.
  line('tools', true)
  const reached = task.ignorePlanLimits ? null : reachedLimit(agent.limits(resolved.model), now)
  line(
    'limit',
    reached === null,
    reached
      ? `${agent.name}'s ${reached.label} limit is used up` +
          (reached.resetsAt ? ` until ${new Date(reached.resetsAt).toISOString()}.` : '.')
      : null,
  )
  let reviewShared = false
  const reviewedDone = reviewed(task, step)
  const same = reviewedDone.filter(
    (done) => done.agentId === agent.id && done.model === resolved.model,
  )
  if (same.length > 0) {
    if (pool !== null) {
      if (task.allowSharedReviewSteps?.includes(step.id)) {
        reviewShared = true
        line('review', true)
      } else {
        const evaluation = evaluateAutoModelPool(pool, step, agents, allowed, now, {
          ignorePlanLimits: task.ignorePlanLimits === true,
        })
        const distinct = evaluation.usable.filter(
          (entry) =>
            !reviewedDone.some(
              (done) =>
                done.agentId === entry.candidate.agentId && done.model === entry.candidate.model,
            ),
        )
        const detail =
          distinct.length > 0
            ? `${agent.name} with ${resolved.model ?? 'its default model'} did the step this one reviews; ` +
              `pick another candidate in the Auto pool: ${distinct.map((d) => `${d.agent.id}:${d.candidate.model}`).join(', ')}.`
            : `${agent.name} with ${resolved.model ?? 'its default model'} did the step this one reviews, ` +
              "and no other usable candidate exists in this task's Auto candidate pool."
        line('review', false, detail)
      }
    } else {
      // Unrestricted Auto exception: share only when no other allowed agent and model may do it.
      const others = agents.some(
        (candidate) =>
          allowed(candidate) &&
          !candidate.disabled &&
          !candidate.missing &&
          STEP_HARNESSES.has(candidate.harness) &&
          missingTools(candidate, step.tools).length === 0 &&
          (candidate.models ?? [{ value: null as string | null, byDefault: false }]).some(
            (model) =>
              !model.byDefault &&
              (task.ignorePlanLimits ||
                reachedLimit(candidate.limits(model.value), now) === null) &&
              !reviewedDone.some(
                (done) => done.agentId === candidate.id && done.model === model.value,
              ),
          ),
      )
      reviewShared = !others
      line(
        'review',
        reviewShared,
        `${agent.name} with ${resolved.model ?? 'its default model'} did the step this one reviews; ` +
          'pick another agent, or another model when no other agent is allowed.',
      )
    }
  } else {
    line('review', true)
  }
  return { lines, reviewShared, resolved }
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

/** Who did this workflow's step on this host before: runs, median time and times sent back. */
export function historyOf(
  tasks: Iterable<TaskRecord>,
  workflowId: string,
  stepId: string,
): PickFacts['history'] {
  const groups = new Map<
    string,
    { agentId: AgentId; model: string | null; effort: string | null; ms: number[]; back: number }
  >()
  for (const task of tasks) {
    if (task.workflowId !== workflowId) continue
    const rounds = task.rounds.filter((round) => round.stepId === stepId)
    rounds.forEach((round, i) => {
      if (!round.by || round.startedAt === null || round.endedAt === null) return
      if (round.state !== 'done') return
      const key = JSON.stringify([round.by.agentId, round.by.model, round.by.effort])
      const group = groups.get(key) ?? {
        agentId: round.by.agentId,
        model: round.by.model,
        effort: round.by.effort,
        ms: [],
        back: 0,
      }
      group.ms.push(round.endedAt - round.startedAt)
      if (rounds[i + 1]?.sentBack) group.back++
      groups.set(key, group)
    })
  }
  return [...groups.values()].map((group) => {
    const ms = median(group.ms)
    return {
      stepId,
      agentId: group.agentId,
      model: group.model,
      effort: group.effort,
      runs: group.ms.length,
      medianMinutes: ms === null ? null : Math.round(ms / 6_000) / 10,
      sentBack: group.back,
    }
  })
}

/** The facts the reporting agent picks from. */
export function factsFor(
  task: TaskRecord,
  steps: readonly WorkflowStep[],
  agents: readonly WorkflowAgent[],
  allowed: (agent: WorkflowAgent) => boolean,
  history: (stepId: string) => PickFacts['history'],
  roles: ReadonlyMap<string, RoleHint> = new Map(),
  inherited: StepPick | null = null,
  pool: readonly AutoModelCandidate[] | null = null,
): PickFacts {
  const modelsForAgent = (agent: WorkflowAgent): PickFacts['agents'][number]['models'] => {
    const formatModel = (model: WorkflowModel) => {
      const tierNote = model.tier
        ? `Custom model (${model.tier} tier)`
        : model.custom
          ? 'Custom model'
          : null
      const note = [model.note?.note ?? null, tierNote].filter(Boolean).join(' · ') || null
      return {
        value: model.value,
        name: model.name,
        rank: model.note?.rank ?? null,
        price: model.note?.price ?? null,
        note,
        efforts: model.efforts,
      }
    }
    if (pool === null) {
      return (agent.models ?? []).filter((model) => !model.byDefault).map(formatModel)
    }
    const allowedModels = pool.filter((c) => c.agentId === agent.id).map((c) => c.model)
    if (allowedModels.length === 0) return []
    if (agent.models === null) {
      return allowedModels.map((value) => ({
        value,
        name: value,
        rank: null,
        price: null,
        note: 'Allowed Auto pool model',
        efforts: agent.efforts,
      }))
    }
    const byValue = new Map(agent.models.map((m) => [m.value, m]))
    return allowedModels.flatMap((value) => {
      const found = byValue.get(value)
      return found ? [formatModel(found)] : []
    })
  }
  const offered = agents
    .filter(
      (agent) =>
        !agent.disabled && !agent.missing && STEP_HARNESSES.has(agent.harness) && allowed(agent),
    )
    .map((agent) => ({ agent, models: modelsForAgent(agent) }))
    .filter(({ models }) => pool === null || models.length > 0)
  const shownInherited =
    inherited !== null &&
    (pool === null ||
      (inherited.model !== null && isInAutoModelPool(pool, inherited.agentId, inherited.model)))
      ? { ...inherited }
      : undefined
  return {
    steps: steps.map((step) => ({
      id: step.id,
      name: step.name,
      prompt: step.prompt,
      hint: step.hint,
      tools: structuredClone(step.tools),
      ...(step.role !== undefined && roles.has(step.role) ? { role: roles.get(step.role)! } : {}),
      reviews: reviewed(task, step).map((done) => ({
        ...done,
        name: task.workflow.steps.find((s) => s.id === done.stepId)?.name ?? done.stepId,
      })),
    })),
    task: {
      text: task.text,
      ...(shownInherited ? { inherited: shownInherited } : {}),
      ...(pool !== null ? { candidatePool: pool.map((c) => ({ ...c })) } : {}),
    },
    agents: offered.map(({ agent, models }) => ({
      id: agent.id,
      name: agent.name,
      harness: agent.harness,
      billing: agent.apiKey
        ? 'api_key'
        : agent.account?.kind === 'account'
          ? 'subscription'
          : 'other',
      account: agent.account
        ? [agent.account.label, agent.account.tier].filter(Boolean).join(' ')
        : null,
      models,
      efforts: agent.efforts,
      limits: agent.limits(null).map((limit) => ({
        label: limit.label,
        usedPercent: limit.usedPercent,
        resetsAt: limit.resetsAt,
      })),
    })),
    history: steps.flatMap((step) => history(step.id)),
  }
}
