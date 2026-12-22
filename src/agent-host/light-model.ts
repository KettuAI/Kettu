// Which agent and model the requests Kettu makes itself go to: session titles, branch names,
// outline titles, commit messages, problem report drafts and thinking summary translations, as
// the user's setting says.

import type { LightModel } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { translate, type HostKey } from './i18n'
import { LocalizedError } from './localized-error'
import type { ModelPick } from './outline-titles'
import type { HiddenRuntime } from './reports'
import { answersForOthers } from './side-chat'

export interface LightTarget {
  agentId: AgentId
  model: ModelPick
}

/**
 * Where a request for the task of `agentId` goes, its session using `model` (null without one):
 * that agent and its small model, that agent and that model, or the pinned agent and model
 * whatever the task's agent. Null when nothing is pinned and the task has no agent.
 */
export function lightTarget(
  setting: LightModel,
  agentId: AgentId,
  model: string | null,
): LightTarget
export function lightTarget(
  setting: LightModel,
  agentId: AgentId | null,
  model: string | null,
): LightTarget | null
export function lightTarget(
  setting: LightModel,
  agentId: AgentId | null,
  model: string | null,
): LightTarget | null {
  if (setting.mode === 'pinned') {
    return { agentId: setting.agentId, model: { small: false, model: setting.model, pinned: true } }
  }
  if (agentId === null) return null
  return { agentId, model: { small: setting.mode === 'small', model } }
}

const UNUSABLE_LIGHT_STATES = new Set(['not-installed', 'node-missing', 'node-outdated'])

/** Minimal agent registry surface needed to inspect lightweight task candidates. */
export interface LightAgentInspector {
  has(agentId: AgentId): boolean
  isDisabled?(agentId: AgentId): boolean
  status?(agentId: AgentId):
    | {
        registered?: boolean
        uninstalled?: boolean
        hidden?: boolean
        state?: string
        version?: string | null
      }
    | undefined
  runtime(agentId: AgentId): HiddenRuntime | null
}

/** Snapshot of an agent's usability and hidden-session capability for lightweight tasks. */
export interface LightAgentCandidateInfo {
  agentId: AgentId
  /** Whether the agent is registered, enabled, installed, visible, and runnable. */
  usable: boolean
  /** Known CLI or protocol version (`--version` or `initialize`), or null if unknown. */
  version: string | null
  /** Runtime hidden-session cleanup capability when running, or null if not started yet. */
  runtimeHiddenSessions: boolean | null
}

/** Inspects an agent's usability, version, and runtime hidden-session support consistently. */
export function inspectLightAgent(
  agents: LightAgentInspector,
  agentId: AgentId,
): LightAgentCandidateInfo | null {
  if (!agents.has(agentId) || agents.isDisabled?.(agentId)) return null
  const status = agents.status?.(agentId)
  const usable =
    status === undefined ||
    (status.registered !== false &&
      !status.uninstalled &&
      !status.hidden &&
      (status.state === undefined || !UNUSABLE_LIGHT_STATES.has(status.state)))
  const runtime = agents.runtime(agentId)
  return {
    agentId,
    usable,
    version: status?.version ?? null,
    runtimeHiddenSessions: runtime ? runtime.connection.hiddenSessions : null,
  }
}

/** Whether a candidate supports opening and removing hidden sessions without leaving history. */
export function supportsHiddenCandidate(info: LightAgentCandidateInfo): boolean {
  if (info.runtimeHiddenSessions !== null) return info.runtimeHiddenSessions
  return answersForOthers(info.agentId, info.version)
}

/** Why a pinned lightweight model target fell back to another available candidate. */
export type PinnedLightFallbackReason =
  'unavailable' | 'unsupported' | 'ensure-ready-failed' | 'model-unavailable'

/** Fallback provenance recorded when a pinned lightweight model could not be used. */
export interface PinnedLightFallback {
  agentId: AgentId
  model: string
  reason: PinnedLightFallbackReason
}

/** Formats the original pinned source label when displaying a manual-action fallback attribution. */
export function formatLightFallbackFrom(
  fallback: PinnedLightFallback,
  targetAgentId: AgentId,
  agentName: (agentId: AgentId) => string,
): string {
  const pinnedName = agentName(fallback.agentId)
  if (fallback.agentId === targetAgentId && fallback.model !== '') {
    return `${pinnedName} · ${fallback.model}`
  }
  return pinnedName
}

/** Static candidate resolution result for a hidden lightweight task. */
export type HiddenLightTargetResolution =
  | {
      kind: 'targets'
      targets: LightTarget[]
      /** Usable agents skipped statically because they do not support traceless hidden sessions. */
      skippedUnsupported: AgentId[]
      /** Populated when a pinned target was already skipped statically in favor of fallbacks. */
      pinnedFallback: PinnedLightFallback | null
    }
  | { kind: 'pinned-unavailable'; agentId: AgentId; skippedAgents: AgentId[] }
  | { kind: 'pinned-unsupported'; agentId: AgentId; skippedAgents: AgentId[] }
  | { kind: 'no-hidden-agent'; skippedAgents: AgentId[] }
  | { kind: 'no-agent' }

export interface ResolveHiddenLightTargetsInput {
  setting: LightModel
  /** Preferred agent (e.g. active session's agent or project's default agent), or null. */
  preferredAgentId: AgentId | null
  /** Model of the preferred session (reused only when that preferred agent is chosen). */
  preferredModel?: string | null
  /** Additional fallback candidate agent IDs in priority order. */
  candidates: readonly AgentId[]
  /** Inspects an agent's usability, known version, and runtime hidden-session capability. */
  inspect(agentId: AgentId): LightAgentCandidateInfo | null
}

/**
 * Resolves ordered candidates for a hidden lightweight task:
 * - In `pinned` mode, tries the pinned agent/model first when statically usable and hidden-capable,
 *   and prepares fallback candidates from `[preferredAgentId, ...candidates]` using `{ mode: 'small' }`
 *   so an unavailable or broken pinned agent falls back automatically without burning a session's
 *   expensive primary model tier.
 * - In automatic modes (`small` / `session`), tries the preferred agent first and skips agents that
 *   are unavailable or lack traceless hidden-session removal.
 */
export function resolveHiddenLightTargets(
  input: ResolveHiddenLightTargetsInput,
): HiddenLightTargetResolution {
  const buildFallbackTargets = (
    excludeAgentId: AgentId | null,
    fallbackSetting: LightModel,
  ): { targets: LightTarget[]; skippedUnsupported: AgentId[] } => {
    const ordered: AgentId[] = []
    const seen = new Set<AgentId>()
    const pushUnique = (agentId: AgentId | null): void => {
      if (agentId === null || agentId === excludeAgentId || seen.has(agentId)) return
      seen.add(agentId)
      ordered.push(agentId)
    }
    pushUnique(input.preferredAgentId)
    for (const candidate of input.candidates) pushUnique(candidate)

    const targets: LightTarget[] = []
    const skippedUnsupported: AgentId[] = []
    for (const agentId of ordered) {
      const info = input.inspect(agentId)
      if (!info || !info.usable) continue
      if (!supportsHiddenCandidate(info)) {
        skippedUnsupported.push(agentId)
        continue
      }
      const model = agentId === input.preferredAgentId ? (input.preferredModel ?? null) : null
      targets.push(lightTarget(fallbackSetting, agentId, model))
    }
    return { targets, skippedUnsupported }
  }

  if (input.setting.mode === 'pinned') {
    const { agentId, model } = input.setting
    const info = input.inspect(agentId)
    // Prefer the lightweight/small model tier whenever falling back away from a pinned light model.
    const fallbackSetting: LightModel = { mode: 'small' }

    if (!info || !info.usable) {
      const fallback = buildFallbackTargets(agentId, fallbackSetting)
      if (fallback.targets.length > 0) {
        return {
          kind: 'targets',
          targets: fallback.targets,
          skippedUnsupported: fallback.skippedUnsupported,
          pinnedFallback: { agentId, model, reason: 'unavailable' },
        }
      }
      return { kind: 'pinned-unavailable', agentId, skippedAgents: fallback.skippedUnsupported }
    }

    if (!supportsHiddenCandidate(info)) {
      const fallback = buildFallbackTargets(agentId, fallbackSetting)
      const skippedUnsupported = [...new Set([agentId, ...fallback.skippedUnsupported])]
      if (fallback.targets.length > 0) {
        return {
          kind: 'targets',
          targets: fallback.targets,
          skippedUnsupported,
          pinnedFallback: { agentId, model, reason: 'unsupported' },
        }
      }
      return { kind: 'pinned-unsupported', agentId, skippedAgents: skippedUnsupported }
    }

    const fallback = buildFallbackTargets(null, fallbackSetting)
    const fallbackTargets = [...fallback.targets]
    // Ensure `light.noModel` on the pinned agent can still degrade to that agent's own small model
    // even when `preferredAgentId` and `candidates` did not include it.
    if (!fallbackTargets.some((candidate) => candidate.agentId === agentId)) {
      const samePreferredModel =
        agentId === input.preferredAgentId ? (input.preferredModel ?? null) : null
      fallbackTargets.push(lightTarget(fallbackSetting, agentId, samePreferredModel))
    }
    return {
      kind: 'targets',
      targets: [{ agentId, model: { small: false, model, pinned: true } }, ...fallbackTargets],
      skippedUnsupported: fallback.skippedUnsupported,
      pinnedFallback: null,
    }
  }

  const resolved = buildFallbackTargets(null, input.setting)
  if (resolved.targets.length > 0) {
    return {
      kind: 'targets',
      targets: resolved.targets,
      skippedUnsupported: resolved.skippedUnsupported,
      pinnedFallback: null,
    }
  }
  if (resolved.skippedUnsupported.length > 0) {
    return { kind: 'no-hidden-agent', skippedAgents: resolved.skippedUnsupported }
  }
  return { kind: 'no-agent' }
}

/** Structured failure categories when no lightweight target can run. */
export type HiddenLightRunFailureKind =
  'no-agent' | 'no-hidden-agent' | 'pinned-unavailable' | 'pinned-unsupported'

/** Thrown when no usable hidden-session-capable agent is available for a lightweight task. */
export class HiddenLightTargetError extends Error {
  readonly kind: HiddenLightRunFailureKind
  readonly agentId: AgentId | null
  readonly skippedAgents: readonly AgentId[]
  override readonly cause: unknown

  constructor(
    kind: HiddenLightRunFailureKind,
    options?: { agentId?: AgentId | null; skippedAgents?: readonly AgentId[]; cause?: unknown },
  ) {
    super(kind, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'HiddenLightTargetError'
    this.kind = kind
    this.agentId = options?.agentId ?? null
    this.skippedAgents = options?.skippedAgents ?? []
    this.cause = options?.cause
  }
}

/** Thrown when a selected lightweight agent fails during prompt execution. */
export class HiddenLightExecutionError extends Error {
  readonly agentId: AgentId
  override readonly cause: unknown

  constructor(agentId: AgentId, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'HiddenLightExecutionError'
    this.agentId = agentId
    this.cause = cause
  }
}

export interface RunHiddenLightTaskInput<T> extends ResolveHiddenLightTargetsInput {
  ensureReady(agentId: AgentId): Promise<HiddenRuntime>
  agentName(agentId: AgentId): string
  log(message: string): void
  run(runtime: HiddenRuntime, target: LightTarget): Promise<T>
}

export interface RunHiddenLightTaskResult<T> {
  target: LightTarget
  value: T
  /** Non-null when a pinned lightweight model could not be used and fell back to `target`. */
  fallback: PinnedLightFallback | null
}

/**
 * Resolves and runs a hidden lightweight task with unified fallback handling:
 * - If a pinned target is statically unavailable, lacks hidden-session removal, fails
 *   `ensureReady`, or no longer offers its pinned model (`light.noModel`), logs a warning and
 *   falls back through the ordered small-model candidates.
 * - In automatic mode, candidates that fail `ensureReady` or lack hidden-session removal at
 *   runtime also fall through to the next candidate.
 * - Throws `HiddenLightTargetError` when no usable lightweight target succeeds, or
 *   `HiddenLightExecutionError` when a started candidate fails while running the prompt itself.
 */
export async function runHiddenLightTask<T>(
  input: RunHiddenLightTaskInput<T>,
): Promise<RunHiddenLightTaskResult<T>> {
  const resolved = resolveHiddenLightTargets(input)
  if (resolved.kind === 'no-agent') {
    throw new HiddenLightTargetError('no-agent')
  }
  if (resolved.kind === 'no-hidden-agent') {
    throw new HiddenLightTargetError('no-hidden-agent', {
      skippedAgents: resolved.skippedAgents,
    })
  }
  if (resolved.kind === 'pinned-unavailable') {
    throw new HiddenLightTargetError('pinned-unavailable', {
      agentId: resolved.agentId,
      skippedAgents: resolved.skippedAgents,
    })
  }
  if (resolved.kind === 'pinned-unsupported') {
    throw new HiddenLightTargetError('pinned-unsupported', {
      agentId: resolved.agentId,
      skippedAgents: resolved.skippedAgents,
    })
  }

  let fallback: PinnedLightFallback | null = resolved.pinnedFallback
  if (fallback !== null) {
    const pinnedName = input.agentName(fallback.agentId)
    input.log(
      fallback.reason === 'unsupported'
        ? `${pinnedName}: pinned lightweight model does not support traceless hidden sessions; falling back to another lightweight agent`
        : `${pinnedName}: pinned lightweight model is unavailable; falling back to another lightweight agent`,
    )
  }

  const failedAgents = new Set<AgentId>()
  const skippedRuntime: AgentId[] = []
  let firstEnsureError: { agentId: AgentId; error: unknown } | null = null
  let pinnedEnsureError: { agentId: AgentId; error: unknown } | null = null
  let pinnedUnsupportedRuntime = false
  let pinnedModelError: { agentId: AgentId; error: unknown } | null = null

  for (const target of resolved.targets) {
    if (failedAgents.has(target.agentId)) continue
    const isPinnedTarget = target.model.pinned === true
    let runtime: HiddenRuntime
    try {
      runtime = await input.ensureReady(target.agentId)
    } catch (error) {
      failedAgents.add(target.agentId)
      if (!firstEnsureError) firstEnsureError = { agentId: target.agentId, error }
      const detail = error instanceof Error ? error.message : String(error)
      if (isPinnedTarget) {
        pinnedEnsureError = { agentId: target.agentId, error }
        fallback = {
          agentId: target.agentId,
          model: target.model.model ?? '',
          reason: 'ensure-ready-failed',
        }
        input.log(
          `${input.agentName(target.agentId)}: pinned lightweight model could not be started (${detail}); falling back to another lightweight agent`,
        )
      } else {
        input.log(
          `${input.agentName(target.agentId)}: lightweight agent could not be started (${detail}); trying next lightweight agent`,
        )
      }
      continue
    }

    if (!runtime.connection.hiddenSessions) {
      failedAgents.add(target.agentId)
      skippedRuntime.push(target.agentId)
      if (isPinnedTarget) {
        pinnedUnsupportedRuntime = true
        fallback = {
          agentId: target.agentId,
          model: target.model.model ?? '',
          reason: 'unsupported',
        }
        input.log(
          `${input.agentName(target.agentId)}: pinned lightweight model cannot remove hidden sessions without a trace at runtime; falling back to another lightweight agent`,
        )
      } else {
        input.log(
          `${input.agentName(target.agentId)}: hidden sessions cannot be removed without a trace at runtime; trying next lightweight agent`,
        )
      }
      continue
    }

    try {
      const value = await input.run(runtime, target)
      return { target, value, fallback }
    } catch (error) {
      if (error instanceof LocalizedError && error.key === 'light.noRemoval') {
        failedAgents.add(target.agentId)
        skippedRuntime.push(target.agentId)
        if (isPinnedTarget) {
          pinnedUnsupportedRuntime = true
          fallback = {
            agentId: target.agentId,
            model: target.model.model ?? '',
            reason: 'unsupported',
          }
          input.log(
            `${input.agentName(target.agentId)}: pinned lightweight model does not support hidden session removal; falling back to another lightweight agent`,
          )
        } else {
          input.log(
            `${input.agentName(target.agentId)}: hidden session removal unsupported; trying next lightweight agent`,
          )
        }
        continue
      }
      if (isPinnedTarget && error instanceof LocalizedError && error.key === 'light.noModel') {
        pinnedModelError = { agentId: target.agentId, error }
        fallback = {
          agentId: target.agentId,
          model: target.model.model ?? '',
          reason: 'model-unavailable',
        }
        input.log(
          `${input.agentName(target.agentId)}: pinned lightweight model "${target.model.model ?? ''}" is unavailable; falling back to another lightweight model`,
        )
        continue
      }
      throw new HiddenLightExecutionError(target.agentId, error)
    }
  }

  const skippedAgents = [...new Set([...resolved.skippedUnsupported, ...skippedRuntime])]
  if (input.setting.mode === 'pinned') {
    if (pinnedEnsureError) {
      throw new HiddenLightTargetError('pinned-unavailable', {
        agentId: input.setting.agentId,
        skippedAgents,
        cause: pinnedEnsureError.error,
      })
    }
    if (pinnedUnsupportedRuntime || resolved.pinnedFallback?.reason === 'unsupported') {
      throw new HiddenLightTargetError('pinned-unsupported', {
        agentId: input.setting.agentId,
        skippedAgents,
      })
    }
    if (resolved.pinnedFallback?.reason === 'unavailable') {
      throw new HiddenLightTargetError('pinned-unavailable', {
        agentId: input.setting.agentId,
        skippedAgents,
      })
    }
    if (pinnedModelError) {
      throw new HiddenLightTargetError('pinned-unavailable', {
        agentId: input.setting.agentId,
        skippedAgents,
        cause: pinnedModelError.error,
      })
    }
  }
  if (firstEnsureError) {
    throw new HiddenLightExecutionError(firstEnsureError.agentId, firstEnsureError.error)
  }
  throw new HiddenLightTargetError('no-hidden-agent', { skippedAgents })
}

/** Localized error keys for lightweight tasks when no usable agent can run them. */
export interface HiddenLightErrorKeys {
  noAgent: HostKey
  singleNoHidden: HostKey
  noHiddenAgent: HostKey
  pinnedNoHidden: HostKey
  pinnedUnavailable: HostKey
  pinnedUnavailableReason: HostKey
}

/** Localized error keys for Git commit message generation. */
export const COMMIT_MESSAGE_ERROR_KEYS: HiddenLightErrorKeys = {
  noAgent: 'git.commitMessageNoAgent',
  singleNoHidden: 'git.commitMessageSingleNoHidden',
  noHiddenAgent: 'git.commitMessageNoHiddenAgent',
  pinnedNoHidden: 'git.commitMessagePinnedNoHidden',
  pinnedUnavailable: 'git.commitMessagePinnedUnavailable',
  pinnedUnavailableReason: 'git.commitMessagePinnedUnavailableReason',
}

/** Localized error keys for the publish page's listing text. */
export const MARKET_LISTING_ERROR_KEYS: HiddenLightErrorKeys = {
  noAgent: 'marketPublish.writeNoAgent',
  singleNoHidden: 'marketPublish.writeSingleNoHidden',
  noHiddenAgent: 'marketPublish.writeNoHiddenAgent',
  pinnedNoHidden: 'marketPublish.writePinnedNoHidden',
  pinnedUnavailable: 'marketPublish.writePinnedUnavailable',
  pinnedUnavailableReason: 'marketPublish.writePinnedUnavailableReason',
}

/** Localized error keys for Git pull request drafting. */
export const PULL_REQUEST_DRAFT_ERROR_KEYS: HiddenLightErrorKeys = {
  noAgent: 'git.draftNoAgent',
  singleNoHidden: 'git.draftSingleNoHidden',
  noHiddenAgent: 'git.draftNoHiddenAgent',
  pinnedNoHidden: 'git.draftPinnedNoHidden',
  pinnedUnavailable: 'git.draftPinnedUnavailable',
  pinnedUnavailableReason: 'git.draftPinnedUnavailableReason',
}

/** Localized error keys for problem report drafting. */
export const REPORT_DRAFT_ERROR_KEYS: HiddenLightErrorKeys = {
  noAgent: 'report.draftNoAgent',
  singleNoHidden: 'report.draftSingleNoHidden',
  noHiddenAgent: 'report.draftNoHiddenAgent',
  pinnedNoHidden: 'report.draftPinnedNoHidden',
  pinnedUnavailable: 'report.draftPinnedUnavailable',
  pinnedUnavailableReason: 'report.draftPinnedUnavailableReason',
}

/** Localized error keys for thinking summary translation. */
export const THOUGHT_TRANSLATION_ERROR_KEYS: HiddenLightErrorKeys = {
  noAgent: 'thought.translateNoAgent',
  singleNoHidden: 'thought.translateSingleNoHidden',
  noHiddenAgent: 'thought.translateNoHiddenAgent',
  pinnedNoHidden: 'thought.translatePinnedNoHidden',
  pinnedUnavailable: 'thought.translatePinnedUnavailable',
  pinnedUnavailableReason: 'thought.translatePinnedUnavailableReason',
}

/** Localized error keys for translating a Marketplace listing's description. */
export const LISTING_TRANSLATION_ERROR_KEYS: HiddenLightErrorKeys = {
  noAgent: 'thought.listingNoAgent',
  singleNoHidden: 'thought.listingSingleNoHidden',
  noHiddenAgent: 'thought.listingNoHiddenAgent',
  pinnedNoHidden: 'thought.listingPinnedNoHidden',
  pinnedUnavailable: 'thought.listingPinnedUnavailable',
  pinnedUnavailableReason: 'thought.listingPinnedUnavailableReason',
}

/** Localized error keys for manual session title regeneration. */
export const SESSION_TITLE_ERROR_KEYS: HiddenLightErrorKeys = {
  noAgent: 'session.title.noAgent',
  singleNoHidden: 'session.title.singleNoHidden',
  noHiddenAgent: 'session.title.noHiddenAgent',
  pinnedNoHidden: 'session.title.pinnedNoHidden',
  pinnedUnavailable: 'session.title.pinnedUnavailable',
  pinnedUnavailableReason: 'session.title.pinnedUnavailableReason',
}

/** Formats a `HiddenLightTargetError` into a localized user-facing message pointing to Settings. */
export function formatHiddenLightTargetError(
  error: HiddenLightTargetError,
  keys: HiddenLightErrorKeys,
  agentName: (agentId: AgentId) => string,
): string {
  switch (error.kind) {
    case 'no-agent':
      return translate({ key: keys.noAgent })
    case 'pinned-unavailable': {
      const agent = error.agentId ? agentName(error.agentId) : ''
      const reason =
        error.cause === undefined
          ? ''
          : error.cause instanceof Error
            ? error.cause.message
            : String(error.cause)
      if (reason.trim() !== '') {
        return translate({
          key: keys.pinnedUnavailableReason,
          params: { agent, reason },
        })
      }
      return translate({
        key: keys.pinnedUnavailable,
        params: { agent },
      })
    }
    case 'pinned-unsupported':
      return translate({
        key: keys.pinnedNoHidden,
        params: { agent: error.agentId ? agentName(error.agentId) : '' },
      })
    case 'no-hidden-agent':
      if (error.skippedAgents.length === 1) {
        return translate({
          key: keys.singleNoHidden,
          params: { agent: agentName(error.skippedAgents[0]!) },
        })
      }
      return translate({ key: keys.noHiddenAgent })
  }
}
