// Derives the cache baseline, active selection, picker tags, and revert actions for a side chat.

import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { ModelProvider } from '@shared/providers'
import { sameSessionProvider } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import { canAskBeforeEdit, canHoldSideReadOnly } from '@shared/side-sessions'
import type {
  AgentId,
  ConfigOption,
  SessionProviderView,
  ThreadEntry,
  ThreadState,
} from '@shared/thread'
import { namedModelText, ownModelName } from '@renderer/features/agents/model-origins'
import type { SelectOption } from '@renderer/features/session/composer/levels'
import { isSelect } from '@renderer/features/session/composer/options'
import { resolveProviderModelName } from '@renderer/features/session/composer/model-list'
import { host } from '@renderer/lib/host'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import {
  setPendingSwitch,
  setProviderSwitch,
  useAgentSwitchStore,
} from '@renderer/stores/agent-switch'
import { agentName } from '@renderer/stores/agents'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useSideWindow } from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'
import { useSideChat } from './side-context'

const NO_CONFIG: readonly ConfigOption[] = []

type TurnEndEntry = Extract<ThreadEntry, { kind: 'turn_end' }>

export interface SideMainModelTag {
  agentId: AgentId
  modelId: string
  providerId: string | null
  label: string
}

export interface SideTooLongContext {
  agentId: AgentId
  used: number
  label: string
}

export type SideBannerState =
  | {
      kind: 'model'
      tokens: number | null
      selectedName: string
      heldName: string
    }
  | {
      kind: 'takeover'
      agentId: AgentId
      targetName: string
      hostId: string | null
      providerId: string | null
      providerModelId: string | null
      cannotHold: 'ask' | 'no-ask' | null
    }
  | {
      kind: 'role'
      action: 'set' | 'clear'
      roleTitle: string
    }

interface TargetSnapshot {
  agentId: AgentId
  provider: SessionProviderView | null
  modelId: string | null
}

function modelOptOf(config: readonly ConfigOption[]): SelectOption | undefined {
  const option = config.find((item) => item.category === 'model')
  return isSelect(option) ? option : undefined
}

function modelValueOf(config: readonly ConfigOption[], fallback?: string | null): string | null {
  const opt = modelOptOf(config)
  if (opt && typeof opt.value === 'string' && opt.value.trim() !== '') return opt.value
  return fallback && fallback.trim() !== '' ? fallback : null
}

function latestTurnEndOf(state: ThreadState | null | undefined): TurnEndEntry | null {
  if (!state) return null
  for (let i = state.order.length - 1; i >= 0; i--) {
    const entry = state.byId[state.order[i]!]
    if (entry?.kind === 'turn_end') return entry
  }
  return null
}

function hasConversationEntries(state: ThreadState | null | undefined): boolean {
  if (!state) return false
  return state.order.some((id) => {
    const kind = state.byId[id]?.kind
    return kind === 'user' || kind === 'agent'
  })
}

function resolveModelLabel(params: {
  agentId: AgentId
  providerId: string | null
  modelId: string | null
  hostId: string | null
  hostProviders: readonly ModelProvider[]
  config?: readonly ConfigOption[]
}): string {
  const { agentId, providerId, modelId, hostId, hostProviders, config } = params
  if (!modelId) return agentName(agentId, hostId)
  const cached = optionsOn(useAgentOptionsStore.getState(), hostId)[agentId]?.config ?? NO_CONFIG
  const choices = modelOptOf(config && config.length > 0 ? config : cached)?.choices ?? []
  if (providerId) {
    const entry = hostProviders
      .find((provider) => provider.id === providerId)
      ?.models.find((model) => model.id === modelId)
    return resolveProviderModelName(modelId, entry?.name ?? ownModelName(choices, modelId)?.name)
  }
  const named = ownModelName(choices, modelId)
  return named ? namedModelText({ origin: named.origin, name: named.name }) : modelId
}

/** Whether a blank side chat currently differs from its main conversation's agent, provider, or model. */
export function useSideBlankChanged(mainId: string, sideId: string): boolean {
  const pending = useAgentSwitchStore((s) => s.pending[sideId] ?? null)
  const providerSwitch = useAgentSwitchStore((s) => s.providers[sideId] ?? null)
  const diverged = useThreadsStore((s) => {
    const main = s.replicas[mainId]?.state?.session
    const side = s.replicas[sideId]?.state?.session
    if (!main || !side) return false
    if (side.agentId !== main.agentId) return true
    if (side.pendingProvider !== null && side.pendingProvider !== undefined) return true
    if (!sameSessionProvider(main.provider ?? null, side.provider ?? null)) return true
    const mainModel = main.provider?.model ?? modelValueOf(main.config)
    const sideOpt = modelOptOf(side.config)
    const sideModel = side.provider?.model ?? sideOpt?.pending?.value ?? modelValueOf(side.config)
    return mainModel !== null && sideModel !== null && mainModel !== sideModel
  })
  return pending !== null || providerSwitch !== null || diverged
}

/** Model name shown under a side chat reply when it differs from the main conversation's model. */
export function useSideReplyModel(sideId: string, end: TurnEndEntry | undefined): string | null {
  const chat = useSideChat()
  const hostId = useSessionsStore((s) => {
    const summary = s.byId[sideId]
    return summary ? hostOfSession(summary) : null
  })
  const { providers: hostProviders } = useHostModelProviders(hostId)
  const info = useThreadsStore(
    useShallow((s) => {
      if (!chat || !end) return null
      const answeredModel = end.model ?? end.usage?.models[0]?.model ?? null
      if (!answeredModel) return null
      const mainState = s.replicas[chat.mainId]?.state
      const sideState = s.replicas[sideId]?.state
      const mainSession = mainState?.session
      const sideSession = sideState?.session
      if (!mainSession || !sideSession) return null
      const answeredAgent = end.agentId ?? sideSession.agentId
      const answeredProvider = end.providerId ?? null
      const mainProvider = mainSession.provider?.providerId ?? null
      const mainModel = mainSession.provider?.model ?? modelValueOf(mainSession.config)
      if (
        answeredAgent === mainSession.agentId &&
        answeredProvider === mainProvider &&
        answeredModel === mainModel
      ) {
        return null
      }
      return {
        agentId: answeredAgent,
        providerId: answeredProvider,
        modelId: answeredModel,
        liveConfig:
          answeredAgent === sideSession.agentId
            ? sideSession.config
            : answeredAgent === mainSession.agentId
              ? mainSession.config
              : NO_CONFIG,
      }
    }),
  )
  const cachedConfig = useAgentOptionsStore((s) =>
    info ? (optionsOn(s, hostId)[info.agentId]?.config ?? NO_CONFIG) : NO_CONFIG,
  )
  if (!info) return null
  const liveChoices = modelOptOf(info.liveConfig)?.choices ?? []
  const cachedChoices = modelOptOf(cachedConfig)?.choices ?? []
  const named = ownModelName(liveChoices, info.modelId) ?? ownModelName(cachedChoices, info.modelId)
  if (info.providerId) {
    const provider = hostProviders.find((p) => p.id === info.providerId)
    const entry = provider?.models.find((m) => m.id === info.modelId)
    return resolveProviderModelName(info.modelId, entry?.name ?? named?.name)
  }
  return named?.name ?? info.modelId
}

export interface SideModelUi {
  mainModelTag: SideMainModelTag | null
  tooLongContext: SideTooLongContext | null
  banner: SideBannerState | null
  canRevert: boolean
  revert: () => void
  /** Effective agent id considering any staged switch. */
  effectiveAgentId: AgentId | null
  /** Effective host id for the side chat. */
  hostId: string | null
}

/** Computes picker metadata, cost/takeover banner, and revert handler for the current side chat. */
export function useSideModelState(): SideModelUi | null {
  const { t } = useTranslation('session')
  const chat = useSideChat()
  const sideId = chat?.sideId ?? ''
  const mainId = chat?.mainId ?? ''

  const pending = useAgentSwitchStore((s) => (sideId ? (s.pending[sideId] ?? null) : null))
  const providerSwitch = useAgentSwitchStore((s) => (sideId ? (s.providers[sideId] ?? null) : null))
  const setup = useSideWindow(mainId, (w) => w.setup)

  const summaries = useSessionsStore(
    useShallow((s) => {
      if (!chat) return null
      const side = s.byId[sideId]
      const main = s.byId[mainId]
      if (!side) return null
      return {
        hostId: hostOfSession(side),
        sideAgentId: side.agentId,
        sideAccess: side.side?.access ?? 'follow',
        sideReadAt: side.side?.readAt ?? null,
        sideModel: side.model ?? null,
        mainAgentId: main?.agentId ?? side.agentId,
        mainModel: main?.model ?? null,
        mainHasMessages: main ? main.lastTurn != null || main.acpSessionId !== '' : false,
      }
    }),
  )

  const threadData = useThreadsStore(
    useShallow((s) => {
      if (!chat) return null
      const sideState = s.replicas[sideId]?.state
      const mainState = s.replicas[mainId]?.state
      const sideSession = sideState?.session
      const mainSession = mainState?.session
      const lastEnd = latestTurnEndOf(sideState)
      return {
        sideAgentId: sideSession?.agentId ?? null,
        sideStatus: sideSession?.status ?? 'closed',
        sideConfig: sideSession?.config ?? NO_CONFIG,
        sideProvider: sideSession?.provider ?? null,
        sidePendingProvider: sideSession?.pendingProvider ?? null,
        sideRole: sideSession?.role ?? null,
        sideUsed: sideSession?.usage?.used ?? 0,
        sideHasTurns: hasConversationEntries(sideState),
        lastEndAgentId: lastEnd?.agentId ?? null,
        lastEndProviderId: lastEnd?.providerId ?? null,
        lastEndModel: lastEnd?.model ?? lastEnd?.usage?.models[0]?.model ?? null,
        mainAgentId: mainSession?.agentId ?? null,
        mainConfig: mainSession?.config ?? NO_CONFIG,
        mainProvider: mainSession?.provider ?? null,
        mainUsed: mainSession?.usage?.used ?? 0,
        mainHasEntries: hasConversationEntries(mainState),
      }
    }),
  )

  const hostId = summaries?.hostId ?? null
  const { providers: hostProviders } = useHostModelProviders(hostId)

  const effectiveAgentId: AgentId | null =
    pending?.agentId ?? threadData?.sideAgentId ?? summaries?.sideAgentId ?? null
  const targetCachedConfig = useAgentOptionsStore((s) =>
    effectiveAgentId ? (optionsOn(s, hostId)[effectiveAgentId]?.config ?? NO_CONFIG) : NO_CONFIG,
  )

  const computed = useMemo(() => {
    if (!chat || !summaries || !threadData) return null

    const sideAgentId = threadData.sideAgentId ?? summaries.sideAgentId
    const mainAgentId = threadData.mainAgentId ?? summaries.mainAgentId
    const mainProvider = threadData.mainProvider
    const mainModelId =
      mainProvider?.model ?? modelValueOf(threadData.mainConfig, summaries.mainModel)
    const asked = summaries.sideReadAt !== null || threadData.sideHasTurns
    const mainHasContent =
      threadData.mainHasEntries || summaries.mainHasMessages || threadData.mainUsed > 0
    const running =
      threadData.sideStatus === 'running' || threadData.sideStatus === 'awaiting_permission'

    const sideModelOpt = modelOptOf(threadData.sideConfig)
    const liveSideModelId =
      threadData.sideProvider?.model ?? modelValueOf(threadData.sideConfig, summaries.sideModel)

    // Baseline that currently holds the prompt cache.
    const held: TargetSnapshot = !asked
      ? {
          agentId: mainAgentId,
          provider: mainProvider,
          modelId: mainModelId,
        }
      : running
        ? {
            agentId: sideAgentId,
            provider: threadData.sideProvider,
            modelId: liveSideModelId,
          }
        : {
            agentId: threadData.lastEndAgentId ?? sideAgentId,
            provider:
              threadData.lastEndProviderId !== null
                ? threadData.sideProvider?.providerId === threadData.lastEndProviderId
                  ? threadData.sideProvider
                  : {
                      providerId: threadData.lastEndProviderId,
                      model: threadData.lastEndModel ?? liveSideModelId ?? '',
                    }
                : threadData.lastEndModel !== null
                  ? null
                  : threadData.sideProvider,
            modelId: threadData.lastEndModel ?? liveSideModelId,
          }

    // Selected target for the next question.
    const effectiveProvider: SessionProviderView | null = (() => {
      if (pending) {
        if (pending.provider !== undefined) return pending.provider
        return pending.agentId === sideAgentId ? threadData.sideProvider : null
      }
      if (threadData.sidePendingProvider) return threadData.sidePendingProvider.provider
      if (providerSwitch) {
        return providerSwitch.target.kind === 'provider'
          ? {
              providerId: providerSwitch.target.providerId,
              protocol: providerSwitch.target.protocol,
              model: providerSwitch.target.model,
            }
          : null
      }
      return threadData.sideProvider
    })()

    const selectedAgentId = pending?.agentId ?? sideAgentId
    const selectedModelId: string | null = (() => {
      if (effectiveProvider) return effectiveProvider.model
      if (pending) {
        const modelOpt =
          selectedAgentId === sideAgentId ? sideModelOpt : modelOptOf(targetCachedConfig)
        const pendingVal =
          (modelOpt && typeof pending.values[modelOpt.id] === 'string'
            ? (pending.values[modelOpt.id] as string)
            : null) ??
          (typeof pending.values.model === 'string' ? (pending.values.model as string) : null)
        return pendingVal ?? modelValueOf(targetCachedConfig)
      }
      if (providerSwitch?.target.kind === 'official' && providerSwitch.targetModelValue) {
        return providerSwitch.targetModelValue
      }
      if (sideModelOpt?.pending && typeof sideModelOpt.pending.value === 'string') {
        return sideModelOpt.pending.value
      }
      return liveSideModelId
    })()

    const selected: TargetSnapshot = {
      agentId: selectedAgentId,
      provider: effectiveProvider,
      modelId: selectedModelId,
    }

    const usedTokens = asked
      ? threadData.sideUsed > 0
        ? threadData.sideUsed
        : threadData.mainUsed > 0
          ? threadData.mainUsed
          : null
      : threadData.mainUsed > 0
        ? threadData.mainUsed
        : (setup?.rereads ?? null)

    const mainModelTag: SideMainModelTag | null = mainModelId
      ? {
          agentId: mainAgentId,
          modelId: mainModelId,
          providerId: mainProvider?.providerId ?? null,
          label: t('side.model.mainUsing'),
        }
      : null

    const tooLongContext: SideTooLongContext | null =
      usedTokens !== null && usedTokens > 0
        ? {
            agentId: sideAgentId,
            used: usedTokens,
            label: t('side.model.tooLong'),
          }
        : null

    const roleChange =
      pending?.role !== undefined
        ? pending.role === null
          ? {
              action: 'clear' as const,
              roleTitle: pending.prevRoleTitle ?? threadData.sideRole?.title ?? '',
            }
          : pending.role.ref !== (threadData.sideRole?.name ?? null)
            ? { action: 'set' as const, roleTitle: pending.role.title }
            : null
        : null

    const heldProviderId = held.provider?.providerId ?? null
    const selectedProviderId = selected.provider?.providerId ?? null
    const agentOrProviderChanged =
      selected.agentId !== held.agentId || selectedProviderId !== heldProviderId
    const sameTargetModelChanged =
      !agentOrProviderChanged &&
      selected.modelId !== null &&
      held.modelId !== null &&
      selected.modelId !== held.modelId

    let banner: SideBannerState | null = null
    if (agentOrProviderChanged) {
      const targetProviderRecord = selectedProviderId
        ? hostProviders.find((p) => p.id === selectedProviderId)
        : undefined
      const targetName =
        selected.agentId !== held.agentId
          ? agentName(selected.agentId, hostId)
          : (targetProviderRecord?.name ?? agentName(selected.agentId, hostId))
      const cannotHold =
        summaries.sideAccess !== 'follow' && !canHoldSideReadOnly(selected.agentId)
          ? canAskBeforeEdit(
              selected.agentId,
              selected.agentId === sideAgentId ? threadData.sideConfig : targetCachedConfig,
            )
            ? ('ask' as const)
            : ('no-ask' as const)
          : null
      banner = {
        kind: 'takeover',
        agentId: selected.agentId,
        targetName,
        hostId,
        providerId: selected.agentId === held.agentId ? selectedProviderId : null,
        providerModelId:
          selected.agentId === held.agentId && selected.provider ? selected.provider.model : null,
        cannotHold,
      }
    } else if (roleChange) {
      banner = {
        kind: 'role',
        action: roleChange.action,
        roleTitle: roleChange.roleTitle,
      }
    } else if (sameTargetModelChanged && (asked || mainHasContent)) {
      const selectedName = resolveModelLabel({
        agentId: selected.agentId,
        providerId: selectedProviderId,
        modelId: selected.modelId,
        hostId,
        hostProviders,
        config: threadData.sideConfig,
      })
      const heldName = resolveModelLabel({
        agentId: held.agentId,
        providerId: heldProviderId,
        modelId: held.modelId,
        hostId,
        hostProviders,
        config: asked ? threadData.sideConfig : threadData.mainConfig,
      })
      banner = {
        kind: 'model',
        tokens: usedTokens,
        selectedName,
        heldName,
      }
    }

    return {
      held,
      selected,
      sideAgentId,
      sideModelOpt,
      sideProvider: threadData.sideProvider,
      sidePendingProvider: threadData.sidePendingProvider,
      mainModelTag,
      tooLongContext,
      banner,
      canRevert: banner !== null,
    }
  }, [
    chat,
    summaries,
    threadData,
    pending,
    providerSwitch,
    setup?.rereads,
    targetCachedConfig,
    hostProviders,
    hostId,
    t,
  ])

  const revert = useCallback(() => {
    if (!chat || !computed) return
    const { held, sideAgentId, sideModelOpt, sideProvider, sidePendingProvider } = computed
    if (pending) setPendingSwitch(sideId, null)
    if (providerSwitch) setProviderSwitch(sideId, null)

    // If a failed send left the host on a different agent than `held`, stage a switch back.
    if (sideAgentId !== held.agentId) {
      const heldConfig = optionsOn(useAgentOptionsStore.getState(), hostId)[held.agentId]?.config
      const heldModelOpt = heldConfig ? modelOptOf(heldConfig) : undefined
      setPendingSwitch(sideId, {
        agentId: held.agentId,
        values:
          held.provider === null && held.modelId && heldModelOpt
            ? { [heldModelOpt.id]: held.modelId }
            : {},
        ...(held.provider !== null ? { provider: held.provider } : {}),
        summarize: false,
      })
      return
    }

    const restoreModel = (): void => {
      if (held.provider === null && held.modelId && sideModelOpt) {
        const currentValue = sideModelOpt.pending?.value ?? String(sideModelOpt.value)
        if (currentValue !== held.modelId) {
          void host('sessions.setConfigOption', {
            sessionId: sideId,
            optionId: sideModelOpt.id,
            value: held.modelId,
          }).catch(() => {})
        }
      }
    }

    const needsProviderReset =
      sidePendingProvider !== null ||
      providerSwitch?.mode === 'same-protocol' ||
      !sameSessionProvider(sideProvider, held.provider)

    if (needsProviderReset) {
      const sameProto =
        held.provider !== null &&
        sideProvider !== null &&
        held.provider.providerId !== sideProvider.providerId &&
        harnessOf(sideAgentId) !== 'codex'
      void host('sessions.setProvider', {
        sessionId: sideId,
        provider: held.provider,
        sameProtocol: sameProto,
      })
        .then(() => restoreModel())
        .catch(() => {})
      return
    }

    restoreModel()
  }, [chat, computed, pending, providerSwitch, sideId, hostId])

  if (!chat || !computed) return null
  return {
    mainModelTag: computed.mainModelTag,
    tooLongContext: computed.tooLongContext,
    banner: computed.banner,
    canRevert: computed.canRevert,
    revert,
    effectiveAgentId,
    hostId,
  }
}
