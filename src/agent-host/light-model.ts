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

/** 参与后台轻量隐藏任务筛选的智能体快照信息。 */
export interface LightAgentCandidateInfo {
  agentId: AgentId
  /** 是否已启用且可用（已添加、未卸载、未隐藏、未禁用、可启动）。 */
  usable: boolean
  /** 已知版本号（来自 `--version` 或 `initialize`），未知时为 null。 */
  version: string | null
  /** 若智能体当前已运行，其连接是否支持隐藏会话无痕清理；未运行时为 null。 */
  runtimeHiddenSessions: boolean | null
}

/** 后台轻量隐藏任务目标的静态候选解析结果。 */
export type HiddenLightTargetResolution =
  | {
      kind: 'targets'
      targets: LightTarget[]
      /** 静态预过滤阶段跳过的、已知不支持临时会话无痕清理的可用智能体。 */
      skippedUnsupported: AgentId[]
    }
  | { kind: 'pinned-unavailable'; agentId: AgentId }
  | { kind: 'pinned-unsupported'; agentId: AgentId }
  | { kind: 'no-hidden-agent'; skippedAgents: AgentId[] }
  | { kind: 'no-agent' }

export interface ResolveHiddenLightTargetsInput {
  setting: LightModel
  /** 首选智能体（如默认智能体或最近会话智能体），可为 null。 */
  preferredAgentId: AgentId | null
  /** 首选智能体关联的会话模型（仅当最终命中该首选智能体时沿用）。 */
  preferredModel?: string | null
  /** 其他按优先级排列的候选智能体列表。 */
  candidates: readonly AgentId[]
  /** 查询智能体的可用性、已知版本及运行时隐藏会话清理能力。 */
  inspect(agentId: AgentId): LightAgentCandidateInfo | null
}

function supportsHiddenCandidate(info: LightAgentCandidateInfo): boolean {
  if (info.runtimeHiddenSessions !== null) return info.runtimeHiddenSessions
  return answersForOthers(info.agentId, info.version)
}

/**
 * 为依赖无痕清理隐藏会话的后台轻量任务解析有序候选列表：
 * - `pinned` 模式严格使用用户固定智能体，不静默切换到其他智能体；
 * - 自动模式优先尝试支持无痕清理的首选智能体，跳过不支持的智能体并按序回退到其他可用候选。
 */
export function resolveHiddenLightTargets(
  input: ResolveHiddenLightTargetsInput,
): HiddenLightTargetResolution {
  if (input.setting.mode === 'pinned') {
    const { agentId, model } = input.setting
    const info = input.inspect(agentId)
    if (!info || !info.usable) {
      return { kind: 'pinned-unavailable', agentId }
    }
    if (!supportsHiddenCandidate(info)) {
      return { kind: 'pinned-unsupported', agentId }
    }
    return {
      kind: 'targets',
      targets: [{ agentId, model: { small: false, model, pinned: true } }],
      skippedUnsupported: [],
    }
  }

  const ordered: AgentId[] = []
  const seen = new Set<AgentId>()
  const pushUnique = (agentId: AgentId | null): void => {
    if (agentId === null || seen.has(agentId)) return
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
    targets.push(lightTarget(input.setting, agentId, model))
  }

  if (targets.length > 0) {
    return { kind: 'targets', targets, skippedUnsupported }
  }
  if (skippedUnsupported.length > 0) {
    return { kind: 'no-hidden-agent', skippedAgents: skippedUnsupported }
  }
  return { kind: 'no-agent' }
}

/** 无可用后台轻量目标时的结构化失败类别。 */
export type HiddenLightRunFailureKind =
  'no-agent' | 'no-hidden-agent' | 'pinned-unavailable' | 'pinned-unsupported'

/** 表示因缺少支持临时会话无痕清理的智能体而未执行后台轻量任务。 */
export class HiddenLightTargetError extends Error {
  readonly kind: HiddenLightRunFailureKind
  readonly agentId: AgentId | null
  readonly skippedAgents: readonly AgentId[]

  constructor(
    kind: HiddenLightRunFailureKind,
    options?: { agentId?: AgentId | null; skippedAgents?: readonly AgentId[] },
  ) {
    super(kind)
    this.name = 'HiddenLightTargetError'
    this.kind = kind
    this.agentId = options?.agentId ?? null
    this.skippedAgents = options?.skippedAgents ?? []
  }
}

/** 表示选中有效智能体后在准备或执行过程中发生真实失败，并记录实际执行的智能体 ID。 */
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
}

/**
 * 解析并执行依赖临时会话无痕清理的后台轻量任务：
 * 自动模式下若候选在启动初始化后才确认不支持无痕清理（例如旧版 Antigravity），
 * 会记录日志并继续回退尝试下一个候选；若全部候选均不支持，则抛出 `HiddenLightTargetError`。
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
    throw new HiddenLightTargetError('pinned-unavailable', { agentId: resolved.agentId })
  }
  if (resolved.kind === 'pinned-unsupported') {
    throw new HiddenLightTargetError('pinned-unsupported', { agentId: resolved.agentId })
  }

  const isPinned = input.setting.mode === 'pinned'
  const skippedRuntime: AgentId[] = []

  for (const target of resolved.targets) {
    let runtime: HiddenRuntime
    try {
      runtime = await input.ensureReady(target.agentId)
    } catch (error) {
      throw new HiddenLightExecutionError(target.agentId, error)
    }
    if (!runtime.connection.hiddenSessions) {
      if (isPinned) {
        throw new HiddenLightTargetError('pinned-unsupported', { agentId: target.agentId })
      }
      skippedRuntime.push(target.agentId)
      input.log(
        `${input.agentName(target.agentId)}: hidden sessions cannot be removed without a trace at runtime; trying next lightweight agent`,
      )
      continue
    }
    try {
      const value = await input.run(runtime, target)
      return { target, value }
    } catch (error) {
      if (error instanceof LocalizedError && error.key === 'light.noRemoval') {
        if (isPinned) {
          throw new HiddenLightTargetError('pinned-unsupported', { agentId: target.agentId })
        }
        skippedRuntime.push(target.agentId)
        input.log(
          `${input.agentName(target.agentId)}: hidden session removal unsupported; trying next lightweight agent`,
        )
        continue
      }
      throw new HiddenLightExecutionError(target.agentId, error)
    }
  }

  const skippedAgents = [...new Set([...resolved.skippedUnsupported, ...skippedRuntime])]
  throw new HiddenLightTargetError('no-hidden-agent', { skippedAgents })
}

/** 各类后台轻量任务缺少支持智能体时对应的本地化文案键集合。 */
export interface HiddenLightErrorKeys {
  noAgent: HostKey
  singleNoHidden: HostKey
  noHiddenAgent: HostKey
  pinnedNoHidden: HostKey
  pinnedUnavailable: HostKey
}

/** Git 提交信息生成缺少支持临时会话无痕清理的智能体时对应的文案键集合。 */
export const COMMIT_MESSAGE_ERROR_KEYS: HiddenLightErrorKeys = {
  noAgent: 'git.commitMessageNoAgent',
  singleNoHidden: 'git.commitMessageSingleNoHidden',
  noHiddenAgent: 'git.commitMessageNoHiddenAgent',
  pinnedNoHidden: 'git.commitMessagePinnedNoHidden',
  pinnedUnavailable: 'git.commitMessagePinnedUnavailable',
}

/** PR 草稿生成缺少支持临时会话无痕清理的智能体时对应的文案键集合。 */
export const PULL_REQUEST_DRAFT_ERROR_KEYS: HiddenLightErrorKeys = {
  noAgent: 'git.draftNoAgent',
  singleNoHidden: 'git.draftSingleNoHidden',
  noHiddenAgent: 'git.draftNoHiddenAgent',
  pinnedNoHidden: 'git.draftPinnedNoHidden',
  pinnedUnavailable: 'git.draftPinnedUnavailable',
}

/** 问题报告起草缺少支持临时会话无痕清理的智能体时对应的文案键集合。 */
export const REPORT_DRAFT_ERROR_KEYS: HiddenLightErrorKeys = {
  noAgent: 'report.draftNoAgent',
  singleNoHidden: 'report.draftSingleNoHidden',
  noHiddenAgent: 'report.draftNoHiddenAgent',
  pinnedNoHidden: 'report.draftPinnedNoHidden',
  pinnedUnavailable: 'report.draftPinnedUnavailable',
}

/** 将 `HiddenLightTargetError` 转换为面向用户的清晰、无误导本地化提示文案。 */
export function formatHiddenLightTargetError(
  error: HiddenLightTargetError,
  keys: HiddenLightErrorKeys,
  agentName: (agentId: AgentId) => string,
): string {
  switch (error.kind) {
    case 'no-agent':
      return translate({ key: keys.noAgent })
    case 'pinned-unavailable':
      return translate({
        key: keys.pinnedUnavailable,
        params: { agent: error.agentId ? agentName(error.agentId) : '' },
      })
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
