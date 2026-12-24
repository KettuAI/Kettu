import { Fragment, memo, useMemo } from 'react'
import { AiBrain01Icon, ArrowDown01Icon, FlashIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SideChatAgent } from '@shared/agent-host'
import {
  carrySideChatEffortOverride,
  decodeProviderModelChoice,
  encodeProviderModelChoice,
  hasUsableBoundProvider,
  resolveSideChatEffort,
  supportsModelProviders,
} from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import type { AgentId, ConfigOption, SessionProviderView, SideChatRoute } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { ChooseModelsItems } from '@renderer/components/providers/choose-models'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { dialStops, shownLevel } from '@renderer/features/session/composer/levels'
import {
  modelLists,
  moreInOrder,
  splitQualifier,
  visibleMainModels,
} from '@renderer/features/session/composer/model-list'
import { ModelMark, ProviderModelMark } from '@renderer/features/session/composer/model-mark'
import { resolveProviderChoiceLabel } from '@renderer/features/session/new-session/start-options'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName } from '@renderer/stores/agents'
import {
  resetSideOverride,
  setSideOverride,
  type SideConfigOverride,
} from '@renderer/stores/side-chat'
import {
  buildSideAgentModels,
  fastOptionInfo,
  groupByProvider,
  modelOptionOf,
  shortModelName,
} from './side-chat-options'

export interface SideChatControlsProps {
  sessionId: string
  sessionAgentId: AgentId
  hostId: string | null
  route: SideChatRoute
  fallbackAgent: AgentId | null
  sessionConfig: readonly ConfigOption[]
  sessionProvider?: SessionProviderView | null
  override: SideConfigOverride
  otherAgents: readonly SideChatAgent[]
  disabled?: boolean
  onOpenModels?: () => void
}

/**
 * Compact model, reasoning effort, and fast-mode selector controls for the side-chat input bar.
 * Defaults to following the current session's active configuration and supports per-session
 * overrides (including optional cross-agent routing through the hidden path).
 */
export const SideChatControls = memo(function SideChatControls({
  sessionId,
  sessionAgentId,
  hostId,
  route,
  fallbackAgent,
  sessionConfig,
  sessionProvider = null,
  override,
  otherAgents,
  disabled = false,
  onOpenModels,
}: SideChatControlsProps) {
  const { t } = useTranslation('session')
  const { t: tc } = useTranslation('composer')
  const levelName = useLevelName()
  const allOptions = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const { providers: hostProviders, configs: hostProviderConfigs } = useHostModelProviders(hostId)
  const providerById = useMemo(
    () => new Map(hostProviders.map((provider) => [provider.id, provider])),
    [hostProviders],
  )

  const isOwnAgent =
    route !== 'none' && (override.agentId === null || override.agentId === sessionAgentId)
  const effectiveAgent: AgentId | null =
    override.agentId ?? (route === 'none' ? fallbackAgent : sessionAgentId)

  const ownCached = allOptions[sessionAgentId]
  const targetCached = effectiveAgent ? allOptions[effectiveAgent] : undefined

  const onProvider = sessionProvider !== null
  // On a model provider the session's own list names the provider's model in place of the agent's.
  const ownModelOption = useMemo(() => {
    const session = modelOptionOf(sessionConfig)
    const cached = modelOptionOf(ownCached?.config)
    return onProvider ? (cached ?? session) : (session ?? cached)
  }, [onProvider, sessionConfig, ownCached?.config])
  const ownModels = useMemo(
    () =>
      buildSideAgentModels({
        agentId: sessionAgentId,
        baseOption: ownModelOption,
        providers: hostProviders,
        providerConfig: hostProviderConfigs[sessionAgentId],
      }),
    [sessionAgentId, ownModelOption, hostProviders, hostProviderConfigs],
  )
  const ownActiveModelValue = sessionProvider
    ? encodeProviderModelChoice(sessionProvider.providerId, sessionProvider.model)
    : typeof ownModelOption?.value === 'string'
      ? ownModelOption.value
      : undefined

  const ownSessionLists = useMemo(
    () =>
      modelLists(ownModelOption?.choices ?? [], ownActiveModelValue, {
        pinned: ownCached?.pinned,
        recent: ownCached?.recent,
      }),
    [ownModelOption?.choices, ownActiveModelValue, ownCached?.pinned, ownCached?.recent],
  )
  const ownActiveShortName = shortModelName(
    ownSessionLists.chosen,
    ownActiveModelValue ?? null,
    hostProviders,
  )

  const ownOfficialLists = useMemo(
    () =>
      modelLists(
        ownModels.officialChoices,
        isOwnAgent && override.model ? override.model : ownActiveModelValue,
        { pinned: ownCached?.pinned, recent: ownCached?.recent },
      ),
    [
      ownModels.officialChoices,
      isOwnAgent,
      override.model,
      ownActiveModelValue,
      ownCached?.pinned,
      ownCached?.recent,
    ],
  )
  const ownProviderLists = useMemo(
    () =>
      modelLists(
        ownModels.providerChoices,
        isOwnAgent && override.model ? override.model : ownActiveModelValue,
      ),
    [ownModels.providerChoices, isOwnAgent, override.model, ownActiveModelValue],
  )
  const ownProviderGroups = useMemo(
    () => groupByProvider(ownProviderLists.all),
    [ownProviderLists.all],
  )

  const targetModelOption = isOwnAgent ? ownModelOption : modelOptionOf(targetCached?.config)
  const targetModels = useMemo(
    () =>
      effectiveAgent
        ? buildSideAgentModels({
            agentId: effectiveAgent,
            baseOption: targetModelOption,
            providers: hostProviders,
            providerConfig: hostProviderConfigs[effectiveAgent],
          })
        : null,
    [effectiveAgent, targetModelOption, hostProviders, hostProviderConfigs],
  )
  const effectiveModelValue =
    override.model ??
    (isOwnAgent && sessionProvider
      ? encodeProviderModelChoice(sessionProvider.providerId, sessionProvider.model)
      : targetModels?.officialDisabled
        ? (targetModels.providerChoices[0]?.value ?? null)
        : typeof targetModelOption?.value === 'string'
          ? targetModelOption.value
          : null)

  const targetLists = useMemo(
    () =>
      modelLists(targetModels?.allChoices ?? [], effectiveModelValue ?? undefined, {
        pinned: targetCached?.pinned,
        recent: targetCached?.recent,
      }),
    [targetModels?.allChoices, effectiveModelValue, targetCached?.pinned, targetCached?.recent],
  )

  const resolveEffortFor = (
    targetAgentId: AgentId | null,
    modelOverride: string | null,
    own: boolean,
    effortOverride: string | null = null,
  ) => {
    const targetCfg = targetAgentId ? hostProviderConfigs[targetAgentId] : undefined
    const defaultProviderModelValue =
      targetAgentId &&
      modelOverride === null &&
      supportsModelProviders(harnessOf(targetAgentId)) &&
      targetCfg?.officialDisabled === true
        ? (buildSideAgentModels({
            agentId: targetAgentId,
            baseOption: undefined,
            providers: hostProviders,
            providerConfig: targetCfg,
          }).providerChoices[0]?.value ?? null)
        : null
    return resolveSideChatEffort({
      targetAgentId,
      isOwnAgent: own,
      modelOverride,
      effortOverride,
      sessionConfig,
      sessionProvider,
      targetCached: targetAgentId ? allOptions[targetAgentId] : undefined,
      targetProviderConfig: targetCfg,
      providers: hostProviders,
      defaultProviderModelValue,
    })
  }

  const resolvedEffort = resolveEffortFor(
    effectiveAgent,
    override.model,
    isOwnAgent,
    override.effort,
  )
  const effortOption = resolvedEffort.option
  const effortFollowsSession = resolvedEffort.followsSession
  const effectiveEffortOverride = resolvedEffort.effectiveOverride

  const fastInfo = useMemo((): { supported: boolean; inherited: boolean } => {
    if (!effectiveAgent) return { supported: false, inherited: false }
    if (effectiveModelValue && decodeProviderModelChoice(effectiveModelValue) !== null) {
      return { supported: false, inherited: false }
    }
    const primary = isOwnAgent
      ? sessionConfig.length > 0
        ? sessionConfig
        : targetCached?.config
      : targetCached?.config
    const fromPrimary = fastOptionInfo(primary)
    if (fromPrimary) return fromPrimary
    if (isOwnAgent && override.model !== null) {
      const fromCached = fastOptionInfo(targetCached?.config)
      if (fromCached) return { supported: true, inherited: false }
    }
    if (harnessOf(effectiveAgent) === 'codex' && (override.model !== null || !isOwnAgent)) {
      return { supported: true, inherited: false }
    }
    return { supported: false, inherited: false }
  }, [
    effectiveAgent,
    effectiveModelValue,
    isOwnAgent,
    sessionConfig,
    targetCached?.config,
    override.model,
  ])

  const effectiveFast = override.fast ?? fastInfo.inherited

  const effectiveAgentName = effectiveAgent ? agentName(effectiveAgent, hostId) : ''
  const effectiveShortModel = shortModelName(targetLists.chosen, effectiveModelValue, hostProviders)
  const effectiveDecodedProvider = effectiveModelValue
    ? decodeProviderModelChoice(effectiveModelValue)
    : null
  const effectiveProviderRecord = effectiveDecodedProvider
    ? providerById.get(effectiveDecodedProvider.providerId)
    : undefined
  const modelOverridden = override.agentId !== null || override.model !== null
  const overrideFriendlyModel = override.model
    ? (resolveProviderChoiceLabel(override.model, hostProviders)?.modelName ?? override.model)
    : null
  const modelTriggerText =
    route === 'none' && !effectiveAgent
      ? t('sideChat.controls.model')
      : !modelOverridden
        ? (ownActiveShortName ?? t('sideChat.controls.followSessionShort'))
        : isOwnAgent
          ? (effectiveShortModel ?? overrideFriendlyModel ?? t('sideChat.controls.model'))
          : (effectiveShortModel ?? effectiveAgentName)

  const modelTip =
    !modelOverridden && isOwnAgent
      ? t('sideChat.controls.modelFollowTip', {
          model: ownActiveShortName ?? t('sideChat.controls.followSessionShort'),
        })
      : !isOwnAgent && effectiveAgent
        ? t('sideChat.controls.modelCrossAgentTip', {
            agent: effectiveAgentName,
            model: effectiveShortModel ?? t('sideChat.controls.agentDefault'),
          })
        : t('sideChat.controls.modelOverrideTip', {
            agent: effectiveAgentName,
            model: effectiveShortModel ?? overrideFriendlyModel ?? '',
          })

  const inheritedEffortValue =
    typeof effortOption?.value === 'string' ? effortOption.value : undefined
  const dial = effortOption
    ? dialStops(effortOption, effectiveEffortOverride ?? inheritedEffortValue)
    : null
  // The first row already is the agent's default when the chat does not follow the session.
  const effortStops = dial?.stops.filter(
    (s) => effortFollowsSession || !s.isDefault || s.value === effectiveEffortOverride,
  )
  const inheritedLevel = effortOption ? shownLevel(effortOption, inheritedEffortValue) : null
  const inheritedEffortLabel =
    inheritedLevel && levelName(inheritedLevel.value, inheritedLevel.name)
  const activeEffortStop = dial?.stops.find((s) => s.value === dial.shown)
  const effortTriggerText =
    effectiveEffortOverride !== null
      ? activeEffortStop
        ? levelName(activeEffortStop.value, activeEffortStop.name)
        : levelName(effectiveEffortOverride)
      : (inheritedEffortLabel ?? t('sideChat.controls.effortAuto'))
  const effortTip =
    effectiveEffortOverride !== null
      ? t('sideChat.controls.effortOverrideTip', { value: effortTriggerText })
      : effortFollowsSession
        ? t('sideChat.controls.effortFollowTip', {
            value: inheritedEffortLabel ?? t('sideChat.controls.effortAuto'),
          })
        : t('sideChat.controls.effortOverrideTip', {
            value: inheritedEffortLabel ?? t('sideChat.controls.agentDefault'),
          })

  const fastTip =
    override.fast === true
      ? t('sideChat.controls.fastOnTip')
      : override.fast === false
        ? t('sideChat.controls.fastOffTip')
        : effectiveFast
          ? t('sideChat.controls.fastFollowOnTip')
          : t('sideChat.controls.fastFollowOffTip')

  const pickFollowSession = () => {
    if (!isOwnAgent || (override.agentId === null && override.model === null)) {
      resetSideOverride(sessionId)
      return
    }
    const nextEffortOpt = resolveEffortFor(sessionAgentId, null, true).option
    const nextEffort = carrySideChatEffortOverride(nextEffortOpt, override.effort)
    setSideOverride(sessionId, { agentId: null, model: null, effort: nextEffort })
  }

  const pickOwnModel = (modelValue: string) => {
    const nextEffortOpt = resolveEffortFor(sessionAgentId, modelValue, true).option
    const nextEffort = carrySideChatEffortOverride(nextEffortOpt, override.effort)
    setSideOverride(sessionId, {
      agentId: null,
      model: modelValue,
      effort: nextEffort,
      ...(isOwnAgent ? {} : { fast: null }),
    })
  }

  const pickOtherAgent = (nextAgentId: AgentId, modelValue: string | null) => {
    const sameOther = override.agentId === nextAgentId
    const nextEffortOpt = resolveEffortFor(nextAgentId, modelValue, false).option
    const nextEffort = sameOther
      ? carrySideChatEffortOverride(nextEffortOpt, override.effort)
      : null
    setSideOverride(sessionId, {
      agentId: nextAgentId,
      model: modelValue,
      effort: nextEffort,
      fast: sameOther ? override.fast : null,
    })
  }

  const { models: ownMainModels, extra: ownExtraModel } = visibleMainModels(ownOfficialLists)
  const ownMoreModels = moreInOrder(ownOfficialLists.all.filter((r) => !ownMainModels.includes(r)))
  const ownMoreGroups = groupByProvider(ownMoreModels)
  const showFollowSession =
    route !== 'none' &&
    (!ownModels.officialDisabled || sessionProvider !== null || !modelOverridden)

  const visibleOtherAgents = useMemo(
    () =>
      otherAgents.filter((other) => {
        if (override.agentId === other.agentId) return true
        const harnessId = harnessOf(other.agentId)
        const cfg = hostProviderConfigs[other.agentId]
        const disabledOfficial = supportsModelProviders(harnessId) && cfg?.officialDisabled === true
        if (!disabledOfficial) return true
        return hasUsableBoundProvider(harnessId, cfg, hostProviders)
      }),
    [otherAgents, override.agentId, hostProviderConfigs, hostProviders],
  )

  const hasModelChoices =
    (route !== 'none' &&
      (ownOfficialLists.all.length > 0 ||
        ownProviderLists.all.length > 0 ||
        ownModels.cleared.length > 0)) ||
    visibleOtherAgents.length > 0

  return (
    <div className="kc-ctrls">
      {hasModelChoices && (
        <DropdownMenu
          onOpenChange={(open) => {
            if (open) onOpenModels?.()
          }}
        >
          <DropdownMenuTrigger
            disabled={disabled}
            render={
              <button
                type="button"
                className="kc-ctrl kc-ctrl--model"
                data-override={modelOverridden ? '' : undefined}
                title={modelTip}
                aria-label={t('sideChat.controls.modelAria', { value: modelTriggerText })}
              />
            }
          >
            {effectiveAgent &&
              (!isOwnAgent ? (
                <AgentMark agent={effectiveAgent} hostId={hostId} size={13} />
              ) : effectiveDecodedProvider ? (
                <ProviderModelMark
                  modelId={effectiveDecodedProvider.modelId}
                  modelName={effectiveShortModel ?? effectiveDecodedProvider.modelId}
                  providerName={effectiveProviderRecord?.name ?? ''}
                  providerIcon={effectiveProviderRecord?.icon}
                  presetId={effectiveProviderRecord?.presetId}
                  isLocal={effectiveProviderRecord?.isLocal}
                  size={13}
                />
              ) : targetLists.chosen ? (
                <ModelMark read={targetLists.chosen} agentId={effectiveAgent} size={13} />
              ) : (
                <AgentMark agent={effectiveAgent} hostId={hostId} size={13} />
              ))}
            <span className="kc-ctrl__label">{modelTriggerText}</span>
            <PaneIcon icon={ArrowDown01Icon} size={12} className="kc-ctrl__chev" />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" sideOffset={6} className="w-64">
            {route !== 'none' && (
              <>
                {showFollowSession && (
                  <DropdownMenuGroup>
                    <DropdownMenuItem onClick={pickFollowSession}>
                      <span className="kc-menu-text">
                        <span>{t('sideChat.controls.followSession')}</span>
                        {ownActiveShortName && (
                          <span className="kc-menu-sub">{ownActiveShortName}</span>
                        )}
                      </span>
                      {!modelOverridden && (
                        <span className="kc-menu-check">
                          <PaneIcon icon={Tick02Icon} size={13} />
                        </span>
                      )}
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                )}
                {ownMainModels.length > 0 && (
                  <>
                    {showFollowSession && <DropdownMenuSeparator />}
                    <DropdownMenuGroup>
                      <DropdownMenuLabel>{agentName(sessionAgentId, hostId)}</DropdownMenuLabel>
                      {ownMainModels.map((read, index) => {
                        const selected = isOwnAgent && override.model === read.value
                        const isExtra = ownExtraModel === read
                        const [short, qualifier] = read.isDefault
                          ? [read.name, '']
                          : splitQualifier(read.name)
                        return (
                          <Fragment key={read.value}>
                            {isExtra && index > 0 && <DropdownMenuSeparator />}
                            <DropdownMenuItem onClick={() => pickOwnModel(read.value)}>
                              <ModelMark read={read} agentId={sessionAgentId} size={14} />
                              <span className="kc-menu-text">
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <span className="truncate">{short}</span>
                                  {isExtra && (
                                    <span className="kettu-model-tag">
                                      {tc('controls.currentTag')}
                                    </span>
                                  )}
                                </span>
                                {(qualifier || (ownOfficialLists.several && read.provider)) && (
                                  <span className="kc-menu-sub">
                                    {[qualifier, ownOfficialLists.several ? read.provider : '']
                                      .filter(Boolean)
                                      .join(' · ')}
                                  </span>
                                )}
                              </span>
                              {selected && (
                                <span className="kc-menu-check">
                                  <PaneIcon icon={Tick02Icon} size={13} />
                                </span>
                              )}
                            </DropdownMenuItem>
                          </Fragment>
                        )
                      })}
                      {ownMoreModels.length > 0 && (
                        <DropdownMenuSub>
                          <DropdownMenuSubTrigger>
                            <span>{t('sideChat.controls.moreModels')}</span>
                          </DropdownMenuSubTrigger>
                          <DropdownMenuSubContent className="max-h-72 w-60 overflow-y-auto">
                            {ownMoreGroups.map((group, idx) => (
                              <DropdownMenuGroup key={group.provider || idx}>
                                {idx > 0 && <DropdownMenuSeparator />}
                                {ownOfficialLists.several && group.provider && (
                                  <DropdownMenuLabel>{group.provider}</DropdownMenuLabel>
                                )}
                                {group.items.map((read) => {
                                  const selected = isOwnAgent && override.model === read.value
                                  return (
                                    <DropdownMenuItem
                                      key={read.value}
                                      onClick={() => pickOwnModel(read.value)}
                                    >
                                      <ModelMark read={read} agentId={sessionAgentId} size={14} />
                                      <span className="min-w-0 flex-1 truncate">{read.name}</span>
                                      {selected && (
                                        <span className="kc-menu-check">
                                          <PaneIcon icon={Tick02Icon} size={13} />
                                        </span>
                                      )}
                                    </DropdownMenuItem>
                                  )
                                })}
                              </DropdownMenuGroup>
                            ))}
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>
                      )}
                    </DropdownMenuGroup>
                  </>
                )}
                {ownProviderGroups.map((group, idx) => (
                  <Fragment key={group.provider || `prov-${idx}`}>
                    {(showFollowSession || ownMainModels.length > 0 || idx > 0) && (
                      <DropdownMenuSeparator />
                    )}
                    <DropdownMenuGroup>
                      {group.provider && <DropdownMenuLabel>{group.provider}</DropdownMenuLabel>}
                      {group.items.map((read) => {
                        const decoded = decodeProviderModelChoice(read.value)
                        const provider = decoded ? providerById.get(decoded.providerId) : undefined
                        const selected = isOwnAgent && override.model === read.value
                        return (
                          <DropdownMenuItem
                            key={read.value}
                            onClick={() => pickOwnModel(read.value)}
                          >
                            {decoded ? (
                              <ProviderModelMark
                                modelId={decoded.modelId}
                                modelName={read.name}
                                providerName={provider?.name ?? group.provider}
                                providerIcon={provider?.icon}
                                presetId={provider?.presetId}
                                isLocal={provider?.isLocal}
                                size={14}
                              />
                            ) : (
                              <ModelMark read={read} agentId={sessionAgentId} size={14} />
                            )}
                            <span className="min-w-0 flex-1 truncate">{read.name}</span>
                            {selected && (
                              <span className="kc-menu-check">
                                <PaneIcon icon={Tick02Icon} size={13} />
                              </span>
                            )}
                          </DropdownMenuItem>
                        )
                      })}
                    </DropdownMenuGroup>
                  </Fragment>
                ))}
                {ownModels.cleared.length > 0 && (
                  <>
                    {(showFollowSession ||
                      ownMainModels.length > 0 ||
                      ownProviderGroups.length > 0) && <DropdownMenuSeparator />}
                    <DropdownMenuGroup>
                      <ChooseModelsItems providers={ownModels.cleared} hostId={hostId} />
                    </DropdownMenuGroup>
                  </>
                )}
              </>
            )}
            {visibleOtherAgents.length > 0 && (
              <>
                {route !== 'none' && <DropdownMenuSeparator />}
                <DropdownMenuGroup>
                  <DropdownMenuLabel className="justify-between">
                    <span>{t('sideChat.controls.otherAgents')}</span>
                    <span className="font-normal opacity-75">
                      {t('sideChat.controls.otherAgentsNote')}
                    </span>
                  </DropdownMenuLabel>
                  {visibleOtherAgents.map((other) => {
                    const otherOpt = modelOptionOf(allOptions[other.agentId]?.config)
                    const otherModels = buildSideAgentModels({
                      agentId: other.agentId,
                      baseOption: otherOpt,
                      providers: hostProviders,
                      providerConfig: hostProviderConfigs[other.agentId],
                    })
                    const otherSelected =
                      override.agentId === other.agentId ? (override.model ?? undefined) : undefined
                    const otherOfficialLists =
                      otherModels.officialChoices.length > 0
                        ? modelLists(otherModels.officialChoices, otherSelected, {
                            pinned: allOptions[other.agentId]?.pinned,
                            recent: allOptions[other.agentId]?.recent,
                          })
                        : null
                    const otherProviderLists =
                      otherModels.providerChoices.length > 0
                        ? modelLists(otherModels.providerChoices, otherSelected)
                        : null
                    const activeOther = override.agentId === other.agentId
                    const hasSubModels =
                      Boolean(otherOfficialLists && otherOfficialLists.all.length > 0) ||
                      Boolean(otherProviderLists && otherProviderLists.all.length > 0) ||
                      otherModels.cleared.length > 0
                    if (hasSubModels) {
                      const officialGroups = otherOfficialLists
                        ? groupByProvider(moreInOrder(otherOfficialLists.all))
                        : []
                      const providerGroups = otherProviderLists
                        ? groupByProvider(otherProviderLists.all)
                        : []
                      return (
                        <DropdownMenuSub key={other.agentId}>
                          <DropdownMenuSubTrigger>
                            <AgentMark agent={other.agentId} hostId={hostId} size={14} />
                            <span className="min-w-0 flex-1 truncate">{other.name}</span>
                            {activeOther && (
                              <span className="kc-menu-check">
                                <PaneIcon icon={Tick02Icon} size={13} />
                              </span>
                            )}
                          </DropdownMenuSubTrigger>
                          <DropdownMenuSubContent className="max-h-72 w-60 overflow-y-auto">
                            <DropdownMenuGroup>
                              <DropdownMenuItem onClick={() => pickOtherAgent(other.agentId, null)}>
                                <span className="min-w-0 flex-1 truncate">
                                  {t('sideChat.controls.agentDefault')}
                                </span>
                                {activeOther && override.model === null && (
                                  <span className="kc-menu-check">
                                    <PaneIcon icon={Tick02Icon} size={13} />
                                  </span>
                                )}
                              </DropdownMenuItem>
                            </DropdownMenuGroup>
                            {officialGroups.length > 0 && <DropdownMenuSeparator />}
                            {officialGroups.map((group, idx) => (
                              <DropdownMenuGroup key={`off-${group.provider || idx}`}>
                                {idx > 0 && <DropdownMenuSeparator />}
                                {otherOfficialLists?.several && group.provider && (
                                  <DropdownMenuLabel>{group.provider}</DropdownMenuLabel>
                                )}
                                {group.items.map((read) => {
                                  const selected = activeOther && override.model === read.value
                                  return (
                                    <DropdownMenuItem
                                      key={read.value}
                                      onClick={() => pickOtherAgent(other.agentId, read.value)}
                                    >
                                      <ModelMark read={read} agentId={other.agentId} size={14} />
                                      <span className="min-w-0 flex-1 truncate">{read.name}</span>
                                      {selected && (
                                        <span className="kc-menu-check">
                                          <PaneIcon icon={Tick02Icon} size={13} />
                                        </span>
                                      )}
                                    </DropdownMenuItem>
                                  )
                                })}
                              </DropdownMenuGroup>
                            ))}
                            {providerGroups.map((group, idx) => (
                              <DropdownMenuGroup key={`prov-${group.provider || idx}`}>
                                <DropdownMenuSeparator />
                                {group.provider && (
                                  <DropdownMenuLabel>{group.provider}</DropdownMenuLabel>
                                )}
                                {group.items.map((read) => {
                                  const decoded = decodeProviderModelChoice(read.value)
                                  const provider = decoded
                                    ? providerById.get(decoded.providerId)
                                    : undefined
                                  const selected = activeOther && override.model === read.value
                                  return (
                                    <DropdownMenuItem
                                      key={read.value}
                                      onClick={() => pickOtherAgent(other.agentId, read.value)}
                                    >
                                      {decoded ? (
                                        <ProviderModelMark
                                          modelId={decoded.modelId}
                                          modelName={read.name}
                                          providerName={provider?.name ?? group.provider}
                                          providerIcon={provider?.icon}
                                          presetId={provider?.presetId}
                                          isLocal={provider?.isLocal}
                                          size={14}
                                        />
                                      ) : (
                                        <ModelMark read={read} agentId={other.agentId} size={14} />
                                      )}
                                      <span className="min-w-0 flex-1 truncate">{read.name}</span>
                                      {selected && (
                                        <span className="kc-menu-check">
                                          <PaneIcon icon={Tick02Icon} size={13} />
                                        </span>
                                      )}
                                    </DropdownMenuItem>
                                  )
                                })}
                              </DropdownMenuGroup>
                            ))}
                            {otherModels.cleared.length > 0 && (
                              <DropdownMenuGroup>
                                <DropdownMenuSeparator />
                                <ChooseModelsItems
                                  providers={otherModels.cleared}
                                  hostId={hostId}
                                />
                              </DropdownMenuGroup>
                            )}
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>
                      )
                    }
                    return (
                      <DropdownMenuItem
                        key={other.agentId}
                        onClick={() => pickOtherAgent(other.agentId, null)}
                      >
                        <AgentMark agent={other.agentId} hostId={hostId} size={14} />
                        <span className="min-w-0 flex-1 truncate">{other.name}</span>
                        {activeOther && (
                          <span className="kc-menu-check">
                            <PaneIcon icon={Tick02Icon} size={13} />
                          </span>
                        )}
                      </DropdownMenuItem>
                    )
                  })}
                </DropdownMenuGroup>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {effortOption && dial && dial.stops.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            disabled={disabled}
            render={
              <button
                type="button"
                className="kc-ctrl kc-ctrl--effort"
                data-override={effectiveEffortOverride !== null ? '' : undefined}
                title={effortTip}
                aria-label={t('sideChat.controls.effortAria', { value: effortTriggerText })}
              />
            }
          >
            <PaneIcon icon={AiBrain01Icon} size={13} />
            <span className="kc-ctrl__label">{effortTriggerText}</span>
            <PaneIcon icon={ArrowDown01Icon} size={12} className="kc-ctrl__chev" />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" sideOffset={6} className="w-52">
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t('sideChat.controls.effort')}</DropdownMenuLabel>
              <DropdownMenuItem onClick={() => setSideOverride(sessionId, { effort: null })}>
                <span className="min-w-0 flex-1 truncate">
                  {effortFollowsSession
                    ? inheritedEffortLabel
                      ? t('sideChat.controls.followSessionValue', { value: inheritedEffortLabel })
                      : t('sideChat.controls.followSession')
                    : t('sideChat.controls.agentDefault')}
                </span>
                {effectiveEffortOverride === null && (
                  <span className="kc-menu-check">
                    <PaneIcon icon={Tick02Icon} size={13} />
                  </span>
                )}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {effortStops?.map((stop) => {
                const selected = effectiveEffortOverride === stop.value
                return (
                  <DropdownMenuItem
                    key={stop.value}
                    onClick={() => setSideOverride(sessionId, { effort: stop.value })}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {levelName(stop.value, stop.name)}
                    </span>
                    {selected && (
                      <span className="kc-menu-check">
                        <PaneIcon icon={Tick02Icon} size={13} />
                      </span>
                    )}
                  </DropdownMenuItem>
                )
              })}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {fastInfo.supported && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="kc-ctrl kc-ctrl--fast"
                aria-label={t('sideChat.controls.fastAria')}
                aria-pressed={effectiveFast}
                data-active={effectiveFast ? '' : undefined}
                data-forced-off={override.fast === false ? '' : undefined}
                disabled={disabled}
                onClick={() => {
                  const next = !effectiveFast
                  setSideOverride(sessionId, {
                    fast:
                      isOwnAgent && override.model === null && next === fastInfo.inherited
                        ? null
                        : next,
                  })
                }}
              />
            }
          >
            <PaneIcon icon={FlashIcon} size={13} />
            <span className="kc-ctrl__label">{t('sideChat.controls.fast')}</span>
          </TooltipTrigger>
          <TooltipContent>{fastTip}</TooltipContent>
        </Tooltip>
      )}
    </div>
  )
})
