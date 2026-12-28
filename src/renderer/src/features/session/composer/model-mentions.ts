// Draft-scoped inline `@` agent & model assignment chips store, deduplicated keyword search
// candidates across enabled agents and custom model API providers, and per-agent permission
// mode resolution (respecting session ceiling rules and omitting modes in Bot main chats).

import { useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import type { AgentOptions, AgentStatus, DelegateTargetAgent } from '@shared/agent-host'
import {
  decodeProviderModelChoice,
  encodeProviderModelChoice,
  supportsModelProviders,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import { harnessOf, type AgentId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import {
  clampModelMentionMode,
  countModelMentionTokens,
  matchModelMentionCandidates,
  MODEL_MENTION_LIMIT,
  modelMentionToken,
  resolveTargetAgentModes as resolveSharedTargetAgentModes,
  splitModelMentionsPrompt,
  type MatchedModelMentionCandidate,
  type ModelMentionCandidate,
  type ModelMentionRef,
  type ParsedModelMentionsPrompt,
  type TargetAgentModes,
} from '@shared/model-mentions'
import { offeredProviderModels, type ModelProvider } from '@shared/providers'
import { randomId } from '@shared/random-id'
import type { ConfigOption } from '@shared/thread'
import {
  listedOrigins,
  originText,
  providerModelOrigin,
} from '@renderer/features/agents/model-origins'
import { host } from '@renderer/lib/host'
import { botPickerLevelsOn, resolveSavedModel } from '@renderer/lib/bot-ui-state'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { usableBoundProvidersFor, useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useThreadsStore } from '@renderer/stores/threads'
import { isDelegatableAgentStatus } from './delegation'
import { readDraftModelMentions, writeDraftModelMentions } from './drafts'
import { currentHostPerspective } from './host-mentions'
import { dialStops, type SelectOption } from './levels'
import { modelLists, nameParts } from './model-list'
import { isSelect } from './options'
import { addStoredRefs } from './stored-refs'

interface ModelMentionsStore {
  byDraft: Record<string, readonly ModelMentionRef[]>
}

const useModelMentionsStore = create<ModelMentionsStore>()(() => ({ byDraft: {} }))

const NONE: readonly ModelMentionRef[] = []
const MAX_STORED_MODEL_MENTIONS = 32
const TOKEN_RE = /\[\[model:([A-Za-z0-9_-]+)\]\]/g

export function draftModelMentions(draft: string): readonly ModelMentionRef[] {
  return useModelMentionsStore.getState().byDraft[draft] ?? NONE
}

/** Subscribes to a composer draft's inline agent & model assignment chips. */
export function useDraftModelMentions(draft: string): readonly ModelMentionRef[] {
  return useModelMentionsStore((s) => s.byDraft[draft] ?? NONE)
}

export function setDraftModelMentions(draft: string, items: readonly ModelMentionRef[]): void {
  useModelMentionsStore.setState((s) => {
    const byDraft = { ...s.byDraft }
    if (items.length > 0) byDraft[draft] = items
    else delete byDraft[draft]
    return { byDraft }
  })
  writeDraftModelMentions(draft, [...items])
}

/** Hydrates persisted model assignment chips once when a composer mounts or switches drafts. */
export function hydrateDraftModelMentions(draft: string): void {
  if (draft in useModelMentionsStore.getState().byDraft) return
  const saved = readDraftModelMentions(draft)
  if (saved.length > 0) {
    useModelMentionsStore.setState((s) => ({ byDraft: { ...s.byDraft, [draft]: saved } }))
  }
}

/** Restores inline model assignment chips after a failed send. */
export function restoreDraftModelMentions(draft: string, items: readonly ModelMentionRef[]): void {
  if (items.length === 0) return
  const now = draftModelMentions(draft)
  const existing = new Set(now.map((item) => item.id))
  setDraftModelMentions(draft, [...items.filter((item) => !existing.has(item.id)), ...now])
}

function nextModelTokenId(used: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const random = randomId().replace(/-/g, '').slice(0, 8)
    const id = `m${random}`
    if (!used.has(id)) return id
  }
  let n = 1
  while (used.has(`m${n}`)) n++
  return `m${n}`
}

/** Splits a sent message for editing, with ids no chip already in the draft has. */
export function splitEditableModelMentions(
  text: string,
  composerHostId: string | null = null,
): ParsedModelMentionsPrompt | null {
  return splitModelMentionsPrompt(
    text,
    `${nextModelTokenId(new Set())}_`,
    currentHostPerspective(composerHostId),
  )
}

export type AddModelMentionInput = Omit<ModelMentionRef, 'kind' | 'id'>

/**
 * Records a new inline agent & model assignment chip for `draft` and returns its token
 * (`[[model:<id>]]`), or `null` when the message has already reached `MODEL_MENTION_LIMIT` (8).
 */
export function addDraftModelMention(
  draft: string,
  currentText: string,
  input: AddModelMentionInput,
): string | null {
  const current = draftModelMentions(draft)
  const byId = new Map(current.map((item) => [item.id, item]))
  const activeCount = countModelMentionTokens(currentText, (id) => byId.get(id) ?? null)
  if (activeCount >= MODEL_MENTION_LIMIT) return null

  const used = new Set(current.map((item) => item.id))
  TOKEN_RE.lastIndex = 0
  for (const match of currentText.matchAll(TOKEN_RE)) used.add(match[1]!)
  const id = nextModelTokenId(used)
  const created: ModelMentionRef = { kind: 'model', id, ...input }
  setDraftModelMentions(
    draft,
    addStoredRefs(current, [created], currentText, TOKEN_RE, MAX_STORED_MODEL_MENTIONS),
  )
  return modelMentionToken(id)
}

/** Updates an existing inline model assignment chip in place (preserves its `[[model:<id>]]` token). */
export function updateDraftModelMention(
  draft: string,
  id: string,
  patch: Partial<AddModelMentionInput>,
): ModelMentionRef | null {
  const current = draftModelMentions(draft)
  let updated: ModelMentionRef | null = null
  const next = current.map((item) => {
    if (item.id !== id) return item
    updated = { ...item, ...patch, kind: 'model', id: item.id }
    return updated
  })
  if (!updated) return null
  setDraftModelMentions(draft, next)
  return updated
}

const isModelOption = (o: ConfigOption): o is SelectOption => o.category === 'model' && isSelect(o)

export type { TargetAgentModes }

/**
 * Resolves a target agent's selectable permission modes and ceiling under parent-ceiling rules.
 */
export function resolveTargetAgentModes(input: {
  targetAgentId: AgentId
  targetOptions: AgentOptions | undefined
  delegateRow: DelegateTargetAgent | undefined
  parentAgentId: AgentId | null
  parentConfig: readonly ConfigOption[] | null
}): TargetAgentModes {
  return resolveSharedTargetAgentModes({
    targetAgentId: input.targetAgentId,
    targetConfig: input.targetOptions?.config,
    delegateRow: input.delegateRow,
    parentAgentId: input.parentAgentId,
    parentConfig: input.parentConfig,
  })
}

/**
 * Resolves full display metadata (model name, effort label, provider info, clamped mode)
 * for a chosen `(agentId, model, effort, mode)` tuple.
 */
export function resolveModelMentionMetadata(input: {
  agent: AgentStatus
  modelId: string | null
  effort: string | null
  mode: string | null
  includeMode: boolean
  agentOptions: AgentOptions | undefined
  providers: readonly ModelProvider[]
  providerConfig: AgentProvidersConfig | undefined
  targetModes: TargetAgentModes
  targetHost?: {
    hostId: string | null
    clientHostId: string | null
    hostName: string
    hostPlatform: Platform
  } | null
}): AddModelMentionInput {
  const {
    agent,
    modelId: rawModelId,
    effort: rawEffort,
    mode: rawMode,
    includeMode,
    agentOptions,
    providers,
    providerConfig,
    targetModes,
    targetHost,
  } = input
  const harnessId = harnessOf(agent.id)
  const modelChoices = agentOptions?.config?.find(isModelOption)?.choices ?? []
  const lists = modelLists(modelChoices, rawModelId ?? undefined)

  const bound = supportsModelProviders(harnessId)
    ? usableBoundProvidersFor(harnessId, providerConfig, providers)
    : []
  const origins = listedOrigins({
    lists: providerConfig?.officialDisabled === true ? null : lists,
    account: agent.account,
    ownName: '',
    bound,
  })

  let modelId = rawModelId?.trim() || ''
  let modelName = ''
  let providerId: string | null = null
  let providerName: string | null = null

  const decoded = modelId ? decodeProviderModelChoice(modelId) : null
  if (decoded) {
    providerId = decoded.providerId
    const provider = providers.find((p) => p.id === decoded.providerId)
    providerName =
      originText(origins.get(modelId)?.named ?? providerModelOrigin(providers, decoded)) ||
      decoded.providerId
    const entry = provider?.models.find((m) => m.id === decoded.modelId)
    modelName =
      entry?.name || lists.all.find((m) => m.value === decoded.modelId)?.name || decoded.modelId
  } else {
    const resolvedValue = resolveSavedModel(agentOptions, modelId || null)
    const fallbackFirst = lists.all[0]
    if (!modelId) {
      if (resolvedValue) {
        modelId = resolvedValue
      } else if (fallbackFirst) {
        modelId = fallbackFirst.value
      } else {
        // Check bound custom providers if official list is empty
        const firstProv = bound[0]
        const firstProvModel = firstProv && offeredProviderModels(firstProv.provider)[0]
        if (firstProv && firstProvModel) {
          providerId = firstProv.provider.id
          modelId = encodeProviderModelChoice(firstProv.provider.id, firstProvModel.id)
          providerName = originText(origins.get(modelId)?.named) || firstProv.provider.name
          modelName = firstProvModel.name || firstProvModel.id
        } else {
          modelId = 'default'
          modelName = agent.name
        }
      }
    }
    if (!modelName) {
      const matched = lists.all.find((m) => m.value === modelId)
      modelName = matched ? nameParts(matched).name : modelId
      providerName = originText(origins.get(modelId)?.named) || null
    }
  }

  let effort: string | null = rawEffort ?? null
  let effortLabel: string | null = null
  const effortOpt = botPickerLevelsOn(agentOptions, decoded ? undefined : modelId)
  if (effortOpt) {
    const dial = dialStops(effortOpt, effort ?? (effortOpt.value as string | undefined))
    const activeStop = dial.stops.find((s) => s.value === (effort ?? dial.shown))
    if (activeStop) {
      effort = activeStop.value
      effortLabel = activeStop.isDefault ? null : activeStop.name
    } else if (effort) {
      effortLabel = effort
    }
  } else if (effort) {
    effortLabel = effort
  }

  const clampedMode = includeMode
    ? clampModelMentionMode(rawMode, targetModes.allowedModes, targetModes.inheritedMode)
    : null

  return {
    agentId: agent.id,
    agentName: agent.name,
    harnessId,
    modelId,
    modelName,
    ...(effort ? { effort } : {}),
    ...(effortLabel ? { effortLabel } : {}),
    ...(clampedMode ? { mode: clampedMode.id, modeLabel: clampedMode.name } : {}),
    ...(providerId ? { providerId } : {}),
    ...(providerName ? { providerName } : {}),
    ...(targetHost?.hostId
      ? {
          hostId: targetHost.hostId,
          clientHostId: targetHost.clientHostId,
          hostName: targetHost.hostName,
          hostPlatform: targetHost.hostPlatform,
        }
      : {}),
  }
}

const NO_AGENTS: readonly AgentStatus[] = []
const NO_DELEGATE_ROWS: readonly DelegateTargetAgent[] = []
const NO_CANDIDATES: readonly MatchedModelMentionCandidate[] = []

/**
 * Loads authoritative per-agent permission modes when inside an existing session (via
 * `sessions.delegateAgents`), and provides the list of enabled assignable agents on `hostId`.
 */
export function useModelAssignAgents({
  sessionId,
  hostId,
  enabled,
}: {
  sessionId: string | null
  hostId: string | null
  enabled: boolean
}): {
  agents: readonly AgentStatus[]
  delegateById: ReadonlyMap<AgentId, DelegateTargetAgent>
} {
  const hostAgents = useAgentsStore((s) => (enabled ? agentsOn(s, hostId) : null))
  const [delegateState, setDelegateState] = useState<{
    sessionId: string
    rows: readonly DelegateTargetAgent[]
  } | null>(null)

  useEffect(() => {
    if (!enabled || !sessionId) return
    let cancelled = false
    host('sessions.delegateAgents', { sessionId })
      .then((res) => {
        if (cancelled) return
        setDelegateState({
          sessionId,
          rows: res.canDelegate ? res.agents : NO_DELEGATE_ROWS,
        })
      })
      .catch(() => {
        // Keep local fallback modes from AgentOptions if RPC transiently fails.
      })
    return () => {
      cancelled = true
    }
  }, [enabled, sessionId])

  const agents = useMemo<readonly AgentStatus[]>(() => {
    if (!enabled || !hostAgents) return NO_AGENTS
    const out: AgentStatus[] = []
    for (const id of hostAgents.order) {
      const status = hostAgents.byId[id]
      if (!status || !isDelegatableAgentStatus(status)) continue
      out.push(status)
    }
    return out
  }, [enabled, hostAgents])

  const delegateById = useMemo(() => {
    const map = new Map<AgentId, DelegateTargetAgent>()
    if (delegateState && delegateState.sessionId === sessionId) {
      for (const row of delegateState.rows) map.set(row.id, row)
    }
    return map
  }, [delegateState, sessionId])

  return { agents, delegateById }
}

/**
 * Dynamically matches non-empty `@query` keywords against enabled agents and their cached models
 * (including custom model API providers). Always returns at most 1 row per `agent × model`
 * (never expanding effort levels). Returns an empty list on empty query.
 */
export function useModelMentionCandidates({
  hostId,
  agents,
  query,
  enabled,
}: {
  hostId: string | null
  agents: readonly AgentStatus[]
  query: string | null
  enabled: boolean
}): readonly MatchedModelMentionCandidate[] {
  const active = enabled && query !== null && query.trim().length > 0 && agents.length > 0
  const hostOptions = useAgentOptionsStore((s) => (active ? optionsOn(s, hostId) : null))
  const { providers: hostProviders, configs: hostProviderConfigs } = useHostModelProviders(hostId)

  return useMemo(() => {
    if (!active || !query) return NO_CANDIDATES
    const candidates: ModelMentionCandidate[] = []

    for (const status of agents) {
      const harnessId = harnessOf(status.id)
      const opts = hostOptions?.[status.id]
      const providerConfig = hostProviderConfigs[status.id]
      const officialDisabled =
        supportsModelProviders(harnessId) && providerConfig?.officialDisabled === true
      const ready = status.state === 'ready'

      const modelChoices = !officialDisabled
        ? (opts?.config?.find(isModelOption)?.choices ?? [])
        : []
      const lists = modelLists(modelChoices, undefined)

      const bound = supportsModelProviders(harnessId)
        ? usableBoundProvidersFor(harnessId, providerConfig, hostProviders)
        : []
      const origins = listedOrigins({ lists, account: status.account, ownName: '', bound })

      let addedForAgent = 0
      for (const model of lists.all) {
        const effortOpt = botPickerLevelsOn(opts, model.value)
        const dial = effortOpt ? dialStops(effortOpt, effortOpt.value as string | undefined) : null
        const defaultStop = dial?.stops.find((s) => s.value === dial.shown)
        candidates.push({
          agentId: status.id,
          agentName: status.name,
          harnessId,
          harnessName: status.harnessName,
          modelId: model.value,
          modelName: nameParts(model).name,
          providerName: originText(origins.get(model.value)?.named) || null,
          defaultEffort: defaultStop && !defaultStop.isDefault ? defaultStop.value : null,
          defaultEffortLabel: defaultStop && !defaultStop.isDefault ? defaultStop.name : null,
          aliases: model.choice.description ? [model.choice.description] : undefined,
          ready,
        })
        addedForAgent++
      }

      for (const { provider } of bound) {
        for (const provModel of offeredProviderModels(provider)) {
          const modelId = encodeProviderModelChoice(provider.id, provModel.id)
          candidates.push({
            agentId: status.id,
            agentName: status.name,
            harnessId,
            harnessName: status.harnessName,
            modelId,
            modelName: provModel.name || provModel.id,
            providerId: provider.id,
            providerName: originText(origins.get(modelId)?.named) || provider.name,
            ready,
          })
          addedForAgent++
        }
      }

      // If an agent has not cached models yet, still keep the agent searchable by name.
      if (addedForAgent === 0) {
        candidates.push({
          agentId: status.id,
          agentName: status.name,
          harnessId,
          harnessName: status.harnessName,
          modelId: 'default',
          modelName: status.name,
          ready,
        })
      }
    }

    return matchModelMentionCandidates(candidates, query, 10)
  }, [active, agents, hostOptions, hostProviders, hostProviderConfigs, query])
}

/** Reads the current session's live config options (or New session's cached options) for ceiling calculation. */
export function useParentPermissionContext({
  sessionId,
  agentId,
  hostId,
}: {
  sessionId: string | null
  agentId: AgentId | null
  hostId: string | null
}): { parentAgentId: AgentId | null; parentConfig: readonly ConfigOption[] | null } {
  const sessionConfig = useThreadsStore((s) =>
    sessionId ? (s.replicas[sessionId]?.state?.session.config ?? null) : null,
  )
  const sessionAgentId = useThreadsStore((s) =>
    sessionId ? (s.replicas[sessionId]?.state?.session.agentId ?? null) : null,
  )
  const cachedOptions = useAgentOptionsStore((s) =>
    !sessionId && agentId ? optionsOn(s, hostId)[agentId] : undefined,
  )
  const picks = useAgentOptionsStore((s) => {
    if (sessionId || !agentId) return undefined
    const key = `${hostId ?? ''}\0${agentId}`
    return s.picks[key]
  })

  return useMemo(() => {
    if (sessionId) {
      return { parentAgentId: sessionAgentId ?? agentId, parentConfig: sessionConfig }
    }
    if (!agentId || !cachedOptions?.config) {
      return { parentAgentId: agentId, parentConfig: null }
    }
    if (!picks || Object.keys(picks).length === 0) {
      return { parentAgentId: agentId, parentConfig: cachedOptions.config }
    }
    return {
      parentAgentId: agentId,
      parentConfig: cachedOptions.config.map((opt) =>
        opt.id in picks ? { ...opt, value: picks[opt.id]! } : opt,
      ),
    }
  }, [sessionId, sessionAgentId, sessionConfig, agentId, cachedOptions, picks])
}
