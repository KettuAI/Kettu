import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { resolveAgentProviderState } from '@shared/agent-availability'
import {
  decodeProviderModelChoice,
  encodeProviderModelChoice,
  isKettuManagedModelChoice,
} from '@shared/agent-providers'
import { offeredProviderModels, type ModelProvider } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import {
  canRunWorkflowSteps,
  isInAutoModelPool,
  type AutoModelCandidate,
  type StepPick,
  type Workflow,
  type WorkflowSettings,
} from '@shared/workflow'
import {
  listedOrigins,
  providerModelOrigin,
  type ListedOrigin,
  type NamedModel,
} from '@renderer/features/agents/model-origins'
import {
  modelLists,
  nameParts,
  resolveProviderModelName,
} from '@renderer/features/session/composer/model-list'
import { agentKey, optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import {
  clearedBoundProvidersFor,
  usableBoundProvidersFor,
  useHostModelProviders,
} from '@renderer/stores/agent-providers'
import { agentsOn, menuAgents, useAgentsStore } from '@renderer/stores/agents'
import { hostScope, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { useHostWorkflows } from '@renderer/stores/workflows'

const EMPTY_CUSTOM_MODELS: Partial<Record<AgentId, string[]>> = {}

export type PoolCandidateStatus = 'ok' | 'disabled' | 'removed' | 'not_allowed' | 'model_missing'

export interface CandidateModelEntry {
  value: string
  /** The model's name alone. */
  name: string
  /** Where it comes from, for its row in the agent's list and after its name in one line. */
  origin?: Pick<ListedOrigin, 'line' | 'named'>
  custom: boolean
}

export interface AgentPoolCatalog {
  agentId: AgentId
  name: string
  allowed: boolean
  byDefault: boolean
  disabled: boolean
  officialDisabled: boolean
  removed: boolean
  reading: boolean
  models: CandidateModelEntry[]
  /** The bound providers whose models the user unticked. */
  cleared?: ModelProvider[]
}

export interface AutoPoolPreflight {
  usableCount: number
  unavailable: { candidate: AutoModelCandidate; status: Exclude<PoolCandidateStatus, 'ok'> }[]
  pinConflicts: { stepId: string; stepName: string; agentId: AgentId; model: string | null }[]
  reviewConflict: boolean
}

/** Collects enabled/step-capable agents, their Auto permissions, and selectable models on `hostId`. */
export function useAutoPoolCatalog(hostId: string | null): {
  catalog: AgentPoolCatalog[]
  settings: WorkflowSettings | null
  statusOf: (candidate: AutoModelCandidate) => PoolCandidateStatus
  modelLabel: (agentId: AgentId, model: string) => NamedModel
} {
  const { t } = useTranslation('composer')
  const { settings } = useHostWorkflows(hostId)
  const scope = hostId === null ? LOCAL_SCOPE : hostScope(hostId)
  const { order, byId } = useAgentsStore(useShallow((s) => agentsOn(s, hostId)))
  const options = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const firstReads = useAgentOptionsStore((s) => s.firstReads)
  const hostProviderState = useHostModelProviders(hostId)
  const { providers: hostProviders, configs: hostProviderConfigs } = hostProviderState
  const customModels = scope.useSettingsStore(
    (s) => s.settings.workflow.customModels ?? EMPTY_CUSTOM_MODELS,
  )

  const catalog = useMemo<AgentPoolCatalog[]>(() => {
    const allowedMap = new Map(
      (settings?.agents ?? []).map((entry) => [
        entry.agentId,
        { allowed: entry.allowed, byDefault: entry.byDefault },
      ]),
    )
    const stepAgents = menuAgents(order, byId).filter(
      (agent) => !agent.uninstalled && agent.id !== 'fake-agent' && canRunWorkflowSteps(agent.id),
    )
    return stepAgents.map((agent) => {
      const apiKey = agent.account?.kind === 'api_key' || agent.apiKey?.set === true
      const perm = allowedMap.get(agent.id) ?? { allowed: !apiKey, byDefault: !apiKey }
      const entry = options[agent.id]
      const providerConfig = hostProviderConfigs[agent.id]
      const { officialDisabled } = resolveAgentProviderState(agent, hostProviderState)
      const modelOpt = entry?.config.find((o) => o.category === 'model' && o.type === 'select')
      const own = officialDisabled
        ? []
        : (modelOpt?.choices ?? []).filter((choice) => !isKettuManagedModelChoice(choice))
      const lists = modelLists(own, undefined)
      const bound = usableBoundProvidersFor(agent.harnessId, providerConfig, hostProviders)
      const origins = listedOrigins({
        lists,
        account: agent.account,
        ownName: t('providers.officialGroup'),
        bound,
      })
      const originOf = (value: string) => {
        const origin = origins.get(value)
        return origin ? { origin } : {}
      }
      const discovered: CandidateModelEntry[] = own.map((choice) => {
        const read = lists.all.find(({ value }) => value === choice.value)
        return {
          value: choice.value,
          name: read ? nameParts(read).name : choice.name || choice.value,
          ...originOf(read ? choice.value : (choice.shownAs ?? choice.value)),
          custom: false,
        }
      })
      const providerEntries: CandidateModelEntry[] = []
      for (const { provider, binding } of bound) {
        const candidates = offeredProviderModels(provider)
        const list =
          candidates.length > 0
            ? candidates
            : binding.mainModel?.trim()
              ? [{ id: binding.mainModel.trim(), name: binding.mainModel.trim() }]
              : []
        for (const m of list) {
          const value = encodeProviderModelChoice(provider.id, m.id)
          providerEntries.push({
            value,
            name: resolveProviderModelName(m.id, m.name, lists.all),
            ...originOf(value),
            custom: false,
          })
        }
      }
      const saved = (customModels[agent.id] ?? [])
        .map((id) => id.trim())
        .filter(
          (id) =>
            id.length > 0 &&
            !discovered.some((m) => m.value === id) &&
            !providerEntries.some((m) => m.value === id),
        )
      const customEntries: CandidateModelEntry[] = [...new Set(saved)].map((value) => ({
        value,
        name: value,
        custom: true,
      }))
      return {
        agentId: agent.id,
        name: agent.name,
        allowed: perm.allowed,
        byDefault: perm.byDefault,
        disabled: agent.disabled === true,
        officialDisabled,
        removed: false,
        reading: !officialDisabled && firstReads[agentKey(hostId, agent.id)]?.reading === true,
        models: [...customEntries, ...discovered, ...providerEntries],
        cleared: clearedBoundProvidersFor(agent.harnessId, providerConfig, hostProviders),
      }
    })
  }, [
    settings,
    order,
    byId,
    options,
    firstReads,
    hostId,
    customModels,
    hostProviders,
    hostProviderConfigs,
    hostProviderState,
    t,
  ])

  const statusOf = useMemo(() => {
    const byAgent = new Map(catalog.map((item) => [item.agentId, item]))
    return (candidate: AutoModelCandidate): PoolCandidateStatus => {
      const status = byId[candidate.agentId]
      if (!status || status.uninstalled || status.state === 'not-installed') return 'removed'
      if (status.disabled) return 'disabled'
      const item = byAgent.get(candidate.agentId)
      if (!item) return 'removed'
      if (!item.allowed) return 'not_allowed'
      const entry = options[candidate.agentId]
      const modelOpt = entry?.config.find((o) => o.category === 'model' && o.type === 'select')
      const hasKnownCatalog =
        item.models.length > 0 ||
        (modelOpt?.choices?.length ?? 0) > 0 ||
        (customModels[candidate.agentId]?.length ?? 0) > 0
      if (hasKnownCatalog && !item.models.some((m) => m.value === candidate.model)) {
        return 'model_missing'
      }
      return 'ok'
    }
  }, [catalog, byId, options, customModels])

  const modelLabel = useMemo(() => {
    const map = new Map<string, NamedModel>()
    for (const item of catalog) {
      for (const m of item.models) {
        map.set(`${item.agentId}\0${m.value}`, { origin: m.origin?.named ?? null, name: m.name })
      }
    }
    return (agentId: AgentId, model: string) => {
      const known = map.get(`${agentId}\0${model}`)
      if (known) return known
      const decoded = decodeProviderModelChoice(model)
      if (decoded) {
        const provider = hostProviders.find((p) => p.id === decoded.providerId)
        const entry = provider?.models.find((m) => m.id === decoded.modelId)
        return {
          origin: providerModelOrigin(hostProviders, decoded),
          name: resolveProviderModelName(decoded.modelId, entry?.name),
        }
      }
      return { origin: null, name: model }
    }
  }, [catalog, hostProviders])

  return { catalog, settings, statusOf, modelLabel }
}

/** Evaluates pre-launch availability and conflicts for a restricted Auto candidate pool. */
export function computeAutoPoolPreflight(params: {
  pool: readonly AutoModelCandidate[] | null
  statusOf: (candidate: AutoModelCandidate) => PoolCandidateStatus
  workflow?: Workflow | null
  workflowPins?: Record<string, StepPick>
  draftPins?: Record<string, StepPick>
}): AutoPoolPreflight {
  const { pool, statusOf, workflow, workflowPins, draftPins } = params
  if (pool === null) {
    return {
      usableCount: Number.POSITIVE_INFINITY,
      unavailable: [],
      pinConflicts: [],
      reviewConflict: false,
    }
  }
  let usableCount = 0
  const unavailable: AutoPoolPreflight['unavailable'] = []
  for (const candidate of pool) {
    const status = statusOf(candidate)
    if (status === 'ok') usableCount += 1
    else unavailable.push({ candidate, status })
  }
  const pinConflicts: AutoPoolPreflight['pinConflicts'] = []
  if (workflow) {
    for (const step of workflow.steps) {
      if (step.by !== 'agent') continue
      const pin = draftPins?.[step.id] ?? workflowPins?.[step.id] ?? null
      if (!pin) continue
      if (pin.model !== null && !isInAutoModelPool(pool, pin.agentId, pin.model)) {
        pinConflicts.push({
          stepId: step.id,
          stepName: step.name,
          agentId: pin.agentId,
          model: pin.model,
        })
      }
    }
  }
  const hasReview =
    workflow?.steps.some((step) => step.by === 'agent' && step.reviewOf.length > 0) ?? false
  const reviewConflict = hasReview && usableCount > 0 && usableCount < 2
  return { usableCount, unavailable, pinConflicts, reviewConflict }
}
