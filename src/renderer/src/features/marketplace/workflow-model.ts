// What the Marketplace shows of a workflow: its state, words in the interface's language, the groups
// the directory lists it under, and a step's pin as the agent menu's option values.

import type { AgentOptions } from '@shared/agent-host'
import { decodeProviderModelChoice, providerEffortOptionId } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import { modelHasNoLevels } from '@shared/effort'
import { communityDescription, communityName, type CommunityItem } from '@shared/market-community'
import type { ModelProvider } from '@shared/providers'
import { findSpeedOption, modelHasNoSpeeds } from '@shared/speed-option'
import {
  canRunWorkflowSteps,
  LEGACY_OFFICIAL,
  WORKFLOW_FILE_BYTES,
  isBackArrow,
  workflowText,
  stepName,
  type Workflow,
  type WireWorkflowEntry,
  type WorkflowOutcome,
  type WorkflowStep,
  type StepPick,
} from '@shared/workflow'
import type { AgentId, ConfigOption } from '@shared/thread'
import {
  applyFastOption,
  applyStepTier,
  fallbackFastOptionId,
  fastValueFromConfig,
  stepSpeedFromConfig,
  stepSpeedFromValues,
} from '@shared/workflow-fast'
import {
  resolveProviderChoiceEffortLabel,
  resolveProviderChoiceLabel,
  startConfig,
} from '@renderer/features/session/new-session/start-options'
import { i18n } from '@renderer/lib/i18n'
import type { OptionValues } from '@renderer/stores/agent-options'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { matchesText } from './model'

/**
 * Whether a workflow can start tasks, and if not, what stands in the way, the most pressing first: a
 * file that does not read, an approval it waits for, or problems found in it.
 */
export type WorkflowState = 'ready' | 'pending' | 'changed' | 'problems' | 'unreadable'

export function workflowState(entry: WireWorkflowEntry): WorkflowState {
  if (!entry.workflow) return 'unreadable'
  if (entry.approval === 'pending') return 'pending'
  if (entry.approval === 'changed') return 'changed'
  if (entry.problems.length > 0) return 'problems'
  return 'ready'
}

/** Whether the user still has to approve it, the only state Approve clears. */
export function awaitsApproval(entry: WireWorkflowEntry): boolean {
  return entry.approval === 'pending' || entry.approval === 'changed'
}

/**
 * Whether a new version waits beside a file the user may have edited, and they choose which to use.
 * Never on an older host, which cannot keep theirs.
 */
export function choosesVersion(entry: WireWorkflowEntry): boolean {
  return entry.pending?.keepable === true && entry.pending.edited !== false
}

/**
 * The directory's groups: the Kettu Marketplace's, with those an older host shipped with, the files
 * the user added, and theirs or an agent's.
 */
export type WorkflowGroup = 'community' | 'added' | 'yours'

export function workflowGroup(entry: WireWorkflowEntry): WorkflowGroup {
  if (entry.source === 'community' || entry.source === LEGACY_OFFICIAL) return 'community'
  return entry.source === 'github' || entry.source === 'file' ? 'added' : 'yours'
}

/**
 * The publisher named with the Kettu mark: Kettu's own on the Kettu Marketplace, or Kettu for a
 * workflow an older host shipped with; null for any other.
 */
export function kettuPublisher(entry: WireWorkflowEntry): string | null {
  if (entry.source === LEGACY_OFFICIAL) return i18n.t('marketplace:community.kettu')
  return entry.origin?.kind === 'community' && entry.origin.official ? entry.origin.handle : null
}

/** The listing of the Kettu Marketplace a workflow came from; null for any other. */
export function listingOrigin(
  entry: WireWorkflowEntry,
): Extract<WireWorkflowEntry['origin'], { kind: 'community' }> | null {
  return entry.origin?.kind === 'community' ? entry.origin : null
}

export function workflowName(
  entry: Pick<WireWorkflowEntry, 'workflow' | 'name'>,
  locale: string,
): string {
  return entry.workflow ? workflowText(entry.workflow, locale).name : entry.name
}

export function workflowDescription(
  entry: Pick<WireWorkflowEntry, 'workflow'>,
  locale: string,
): string | null {
  return entry.workflow ? workflowText(entry.workflow, locale).description.trim() || null : null
}

/** 在工作流的 locales 映射中按精确 locale -> 语言前缀顺序查找匹配的语言键。 */
function matchWorkflowLocaleKey(
  workflow: Pick<Workflow, 'locales'>,
  locale: string,
): string | null {
  const normalized = locale.trim().replace(/_/g, '-')
  const short = normalized.split('-')[0] ?? normalized
  const candidates = short && short !== normalized ? [normalized, short] : [normalized]
  for (const key of candidates) {
    if (!key) continue
    if (Object.hasOwn(workflow.locales, key)) return key
    const lower = key.toLowerCase()
    for (const candidate of Object.keys(workflow.locales)) {
      if (candidate.toLowerCase() === lower) return candidate
    }
  }
  return null
}

/**
 * 社区工作流条目的展示名称：已加载 workflow.yaml 且含目标语言翻译时优先复用 workflowName，
 * 否则按 communityName 解析 listing.locales，最后回退 workflowName 保证安装前后一致。
 */
export function communityWorkflowName(
  listing: Pick<CommunityItem, 'name' | 'locales'>,
  workflow: Workflow | null | undefined,
  locale: string,
): string {
  if (workflow) {
    const matched = matchWorkflowLocaleKey(workflow, locale)
    if (matched && workflow.locales[matched]?.name?.trim()) {
      return workflowName({ workflow, name: listing.name }, matched)
    }
    const localized = communityName(listing, locale)
    if (localized !== listing.name) return localized
    return workflowName({ workflow, name: listing.name }, locale)
  }
  return communityName(listing, locale)
}

/**
 * 社区工作流条目的展示简介：已加载 workflow.yaml 且含目标语言翻译时优先复用 workflowDescription，
 * 否则按 communityDescription 解析 listing.locales，最后回退 workflowDescription。
 */
export function communityWorkflowDescription(
  listing: Pick<CommunityItem, 'description' | 'locales'>,
  workflow: Workflow | null | undefined,
  locale: string,
): string | null {
  if (workflow) {
    const matched = matchWorkflowLocaleKey(workflow, locale)
    if (matched && workflow.locales[matched]?.description?.trim()) {
      return workflowDescription({ workflow }, matched)
    }
    const localized = communityDescription(listing, locale)
    if (localized && localized !== (listing.description.trim() || null)) return localized
    return workflowDescription({ workflow }, locale) ?? localized
  }
  return communityDescription(listing, locale)
}

/**
 * The steps in order, those an outcome starts at once taken together: Split, then Frontend and
 * Backend side by side, then Integration test.
 */
export function flowGroups(workflow: Workflow): WorkflowStep[][] {
  const together = new Map<string, string[]>()
  for (const step of workflow.steps) {
    for (const outcome of step.outcomes) {
      if (outcome.to.length < 2) continue
      for (const id of outcome.to) together.set(id, outcome.to)
    }
  }
  const placed = new Set<string>()
  const groups: WorkflowStep[][] = []
  for (const step of workflow.steps) {
    if (placed.has(step.id)) continue
    const ids = together.get(step.id) ?? [step.id]
    const group = workflow.steps.filter((s) => ids.includes(s.id) && !placed.has(s.id))
    for (const s of group) placed.add(s.id)
    groups.push(group)
  }
  return groups
}

/** The steps in order, as a row's line says them. */
export function flowLine(workflow: Workflow, locale: string): string {
  return flowGroups(workflow)
    .map((group) => group.map((step) => stepName(workflow, step.id, locale)).join(' + '))
    .join(' → ')
}

export function workflowMatches(entry: WireWorkflowEntry, query: string, locale: string): boolean {
  return matchesText(
    [
      workflowName(entry, locale),
      entry.name,
      workflowDescription(entry, locale),
      entry.workflow ? flowLine(entry.workflow, locale) : null,
      i18n.t('marketplace:kind.workflow'),
    ],
    query,
  )
}

/** Steps the person answers or reviews, which stop the task until they do. */
export function waitsForYou(step: WorkflowStep): boolean {
  return step.by === 'you' || step.youReview
}

/** Where an outcome goes: the steps it starts, or the task's end. */
export function outcomeTarget(
  workflow: Workflow,
  outcome: WorkflowOutcome,
  locale: string,
): { kind: 'end'; end: 'done' | 'dropped' } | { kind: 'steps'; names: string[] } {
  if (outcome.end) return { kind: 'end', end: outcome.end }
  return { kind: 'steps', names: outcome.to.map((id) => stepName(workflow, id, locale)) }
}

/** Every arrow that sends work back, by the step it leaves from. */
export function backArrowsOf(workflow: Workflow, step: WorkflowStep): WorkflowOutcome[] {
  return step.outcomes.filter((outcome) => isBackArrow(workflow, step.id, outcome))
}

/** The MCP servers and Skills any of its steps is handed. */
export function workflowTools(workflow: Workflow): { mcp: string[]; skills: string[] } {
  const mcp = new Set<string>()
  const skills = new Set<string>()
  for (const step of workflow.steps) {
    for (const name of step.tools.mcp) mcp.add(name)
    for (const name of step.tools.skills) skills.add(name)
  }
  return { mcp: [...mcp], skills: [...skills] }
}

/** The MCP servers and Skills its steps name that the host does not have, from its problems. */
export function missingTools(entry: WireWorkflowEntry): string[] {
  const names = new Set<string>()
  for (const problem of entry.problems) {
    const at = /^steps\[(\d+)\]\.tools\.(mcp|skills)\[(\d+)\]$/.exec(problem.at)
    const step = at ? entry.workflow?.steps[Number(at[1])] : undefined
    const name = at && step?.tools[at[2] as 'mcp' | 'skills'][Number(at[3])]
    if (name) names.add(name)
  }
  return [...names]
}

/** The repository a GitHub file URL points into, as owner/repo. */
export function githubRepo(url: string): string | null {
  try {
    const parsed = new URL(url)
    const [owner, repo] = parsed.pathname.split('/').filter(Boolean)
    if (!owner || !repo) return null
    if (parsed.hostname !== 'github.com' && parsed.hostname !== 'raw.githubusercontent.com') {
      return null
    }
    return `${owner}/${repo}`
  } catch {
    return null
  }
}

/** The page of a GitHub file, for a link: a raw URL turns into its blob page. */
export function githubPage(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.hostname !== 'raw.githubusercontent.com') return url
    const [owner, repo, ref, ...rest] = parsed.pathname.split('/').filter(Boolean)
    if (!owner || !repo || !ref) return url
    return `https://github.com/${owner}/${repo}/blob/${ref}/${rest.join('/')}`
  } catch {
    return url
  }
}

/**
 * Whether the host can fetch the text as a workflow file: a file in a GitHub repository, by its page
 * or its raw address, as the host reads them.
 */
export function isWorkflowFileUrl(text: string): boolean {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
  const parts = url.pathname.split('/').filter(Boolean)
  if (url.hostname === 'raw.githubusercontent.com') return parts.length >= 4
  return url.hostname === 'github.com' && parts.length >= 5 && parts[2] === 'blob'
}

export const WORKFLOW_FILE_KB = WORKFLOW_FILE_BYTES / 1024

// Every harness Kettu supports can run workflow steps.
export function runsSteps(agentId: AgentId): boolean {
  return canRunWorkflowSteps(agentId)
}

function modelOption(entry: AgentOptions): ConfigOption | undefined {
  return entry.config.find((o) => o.category === 'model' && o.type === 'select')
}

function levelOption(entry: AgentOptions, model: string | null): ConfigOption | undefined {
  if (modelHasNoLevels(entry.noLevels, model)) return undefined
  const own = model === null ? undefined : entry.levels[model]
  return own ?? entry.config.find((o) => o.category === 'thought_level' && o.type === 'select')
}

function speedOption(entry: AgentOptions, model: string | null): ConfigOption | undefined {
  if (model !== null && modelHasNoSpeeds(entry.noSpeeds, model)) return undefined
  return (model !== null ? entry.speeds?.[model] : undefined) ?? findSpeedOption(entry.config)
}

/** The agent menu's values for a pin: its model, effort and effective fast mode under the agent's option ids. */
export function pinValues(entry: AgentOptions | undefined, pick: StepPick): OptionValues {
  const values: OptionValues = {}
  const model = entry ? modelOption(entry) : undefined
  const modelId = model?.id ?? 'model'
  if (pick.model !== null) values[modelId] = pick.model
  const isProviderModel = Boolean(pick.model && decodeProviderModelChoice(pick.model))
  const effortId =
    (isProviderModel ? providerEffortOptionId(harnessOf(pick.agentId)) : null) ??
    (entry ? levelOption(entry, pick.model)?.id : undefined) ??
    providerEffortOptionId(harnessOf(pick.agentId))
  if (effortId && pick.effort !== null) values[effortId] = pick.effort
  if (!isProviderModel) {
    const speedOpt = entry ? speedOption(entry, pick.model) : undefined
    const speedConfig = speedOpt ? [speedOpt] : entry?.config
    const fallbackFast = fallbackFastOptionId(harnessOf(pick.agentId))
    if (pick.serviceTier) {
      applyStepTier(values, entry, pick.model, pick.serviceTier, fallbackFast)
    } else if (typeof pick.fast === 'boolean') {
      applyFastOption(values, speedConfig, pick.fast, fallbackFast)
    } else if (entry) {
      // Seed the effective speed value explicitly so AgentMenu reflects what will actually run
      // instead of falling back to an unrelated prepared session's live config.
      const effectiveFast =
        pick.fast === null
          ? fastValueFromConfig(speedOpt ? [speedOpt] : [])
          : fastValueFromConfig(startConfig(entry, values))
      applyFastOption(values, speedConfig, effectiveFast, fallbackFast)
    }
  }
  return values
}

/**
 * The pin the menu's values stand for, with the model, effort and fast mode the step would start
 * with written out, so the pin says what it runs rather than following the agent's defaults.
 */
export function pinOf(
  entry: AgentOptions | undefined,
  agentId: AgentId,
  values: OptionValues,
  model: string | null = null,
): StepPick {
  const modelOpt = entry ? modelOption(entry) : undefined
  const modelId = modelOpt?.id ?? 'model'
  const rawModel =
    typeof values[modelId] === 'string'
      ? (values[modelId] as string)
      : modelId !== 'model' && typeof values.model === 'string'
        ? (values.model as string)
        : null
  const effectiveRaw = rawModel ?? model
  const isProviderModel = Boolean(effectiveRaw && decodeProviderModelChoice(effectiveRaw))
  const fallbackFast = fallbackFastOptionId(harnessOf(agentId))
  if (!entry || isProviderModel) {
    const effortId =
      providerEffortOptionId(harnessOf(agentId)) ??
      (entry ? levelOption(entry, effectiveRaw)?.id : undefined)
    const effort =
      effortId && typeof values[effortId] === 'string' ? (values[effortId] as string) : null
    const speed = isProviderModel ? {} : stepSpeedFromValues(values, undefined, fallbackFast)
    return {
      agentId,
      model: effectiveRaw,
      effort,
      ...speed,
    }
  }
  const effectiveValues =
    effectiveRaw !== null && values[modelId] !== effectiveRaw
      ? { ...values, [modelId]: effectiveRaw }
      : values
  const config = startConfig(entry, effectiveValues)
  const chosen = config.find((o) => o.category === 'model' && o.type === 'select')?.value
  const level = config.find((o) => o.category === 'thought_level' && o.type === 'select')?.value
  return {
    agentId,
    model: typeof chosen === 'string' ? chosen : model,
    effort: typeof level === 'string' ? level : null,
    ...stepSpeedFromConfig(config),
  }
}

/** A pin's model and effort by the names the agent gives them, or their values when unknown. */
export function pinNames(
  entry: AgentOptions | undefined,
  pick: StepPick,
  providers?: readonly ModelProvider[],
): { model: string | null; effort: string | null } {
  const resolvedProviders =
    providers ?? useAgentProvidersStore.getState().byHost.__local__?.providers ?? []
  const providerModel = resolveProviderChoiceLabel(pick.model, resolvedProviders)
  if (providerModel) {
    return {
      model: providerModel.modelName,
      effort: resolveProviderChoiceEffortLabel(
        pick.agentId,
        pick.model,
        pick.effort,
        resolvedProviders,
      ),
    }
  }
  const model = entry ? modelOption(entry) : undefined
  const level = entry ? levelOption(entry, pick.model) : undefined
  const name = (option: ConfigOption | undefined, value: string | null) =>
    value === null ? null : (option?.choices?.find((c) => c.value === value)?.name ?? value)
  return { model: name(model, pick.model), effort: name(level, pick.effort) }
}
