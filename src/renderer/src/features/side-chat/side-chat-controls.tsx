import { Fragment, useMemo } from 'react'
import { AiBrain01Icon, ArrowDown01Icon, FlashIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SideChatAgent } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import { carriedLevel, modelHasNoLevels } from '@shared/effort'
import type { AgentId, ConfigOption, SideChatRoute } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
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
import {
  dialStops,
  shownLevel,
  type SelectOption,
} from '@renderer/features/session/composer/levels'
import {
  modelLists,
  moreInOrder,
  splitQualifier,
  visibleMainModels,
} from '@renderer/features/session/composer/model-list'
import { ModelMark } from '@renderer/features/session/composer/model-mark'
import { isSelect } from '@renderer/features/session/composer/options'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentName } from '@renderer/stores/agents'
import {
  resetSideOverride,
  setSideOverride,
  type SideConfigOverride,
} from '@renderer/stores/side-chat'
import {
  effortOptionOf,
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
export function SideChatControls({
  sessionId,
  sessionAgentId,
  hostId,
  route,
  fallbackAgent,
  sessionConfig,
  override,
  otherAgents,
  disabled = false,
  onOpenModels,
}: SideChatControlsProps) {
  const { t } = useTranslation('session')
  const { t: tc } = useTranslation('composer')
  const allOptions = useAgentOptionsStore((s) => optionsOn(s, hostId))

  const isOwnAgent =
    route !== 'none' && (override.agentId === null || override.agentId === sessionAgentId)
  const effectiveAgent: AgentId | null =
    override.agentId ?? (route === 'none' ? fallbackAgent : sessionAgentId)

  const ownCached = allOptions[sessionAgentId]
  const targetCached = effectiveAgent ? allOptions[effectiveAgent] : undefined

  const ownModelOption = useMemo(
    () => modelOptionOf(sessionConfig) ?? modelOptionOf(ownCached?.config),
    [sessionConfig, ownCached?.config],
  )
  const ownActiveModelValue =
    typeof ownModelOption?.value === 'string' ? ownModelOption.value : undefined

  const ownSessionLists = useMemo(
    () =>
      modelLists(ownModelOption?.choices ?? [], ownActiveModelValue, {
        pinned: ownCached?.pinned,
        recent: ownCached?.recent,
      }),
    [ownModelOption?.choices, ownActiveModelValue, ownCached?.pinned, ownCached?.recent],
  )
  const ownActiveShortName = shortModelName(ownSessionLists.chosen, ownActiveModelValue ?? null)

  const ownMenuLists = useMemo(
    () =>
      modelLists(
        ownModelOption?.choices ?? [],
        isOwnAgent && override.model ? override.model : ownActiveModelValue,
        { pinned: ownCached?.pinned, recent: ownCached?.recent },
      ),
    [
      ownModelOption?.choices,
      isOwnAgent,
      override.model,
      ownActiveModelValue,
      ownCached?.pinned,
      ownCached?.recent,
    ],
  )

  const targetModelOption = isOwnAgent ? ownModelOption : modelOptionOf(targetCached?.config)
  const effectiveModelValue =
    override.model ??
    (typeof targetModelOption?.value === 'string' ? targetModelOption.value : null)

  const targetLists = useMemo(
    () =>
      modelLists(targetModelOption?.choices ?? [], effectiveModelValue ?? undefined, {
        pinned: targetCached?.pinned,
        recent: targetCached?.recent,
      }),
    [targetModelOption?.choices, effectiveModelValue, targetCached?.pinned, targetCached?.recent],
  )

  const resolveEffortOption = (
    targetAgentId: AgentId | null,
    modelValue: string | null,
    own: boolean,
  ): SelectOption | undefined => {
    if (!targetAgentId) return undefined
    const cached = allOptions[targetAgentId]
    if (own) {
      const liveModelOpt = modelOptionOf(sessionConfig)
      const liveEffortOpt = effortOptionOf(sessionConfig)
      const liveActiveChoice =
        liveModelOpt && typeof liveModelOpt.value === 'string'
          ? liveModelOpt.choices.find((c) => c.value === liveModelOpt.value)
          : undefined
      const matchesLiveModel =
        modelValue === null ||
        (liveModelOpt !== undefined &&
          (modelValue === liveModelOpt.value || modelValue === liveActiveChoice?.shownAs))
      if (matchesLiveModel) {
        if (liveEffortOpt) return liveEffortOpt
        if (liveModelOpt) return undefined
      }
    }
    if (modelHasNoLevels(cached?.noLevels, modelValue)) return undefined
    const perModel = modelValue ? cached?.levels[modelValue] : undefined
    if (isSelect(perModel)) return perModel
    const fromCached = effortOptionOf(cached?.config)
    if (fromCached) return fromCached
    return own ? effortOptionOf(sessionConfig) : undefined
  }

  const effortOption = resolveEffortOption(
    effectiveAgent,
    isOwnAgent ? override.model : effectiveModelValue,
    isOwnAgent,
  )

  const fastInfo = useMemo((): { supported: boolean; inherited: boolean } => {
    if (!effectiveAgent) return { supported: false, inherited: false }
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
  }, [effectiveAgent, isOwnAgent, sessionConfig, targetCached?.config, override.model])

  const effectiveFast = override.fast ?? fastInfo.inherited

  const effectiveAgentName = effectiveAgent ? agentName(effectiveAgent, hostId) : ''
  const effectiveShortModel = shortModelName(targetLists.chosen, effectiveModelValue)
  const modelOverridden = override.agentId !== null || override.model !== null
  const modelTriggerText =
    route === 'none' && !effectiveAgent
      ? t('sideChat.controls.model')
      : !modelOverridden
        ? (ownActiveShortName ?? t('sideChat.controls.followSessionShort'))
        : isOwnAgent
          ? (effectiveShortModel ?? override.model ?? t('sideChat.controls.model'))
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
            model: effectiveShortModel ?? override.model ?? '',
          })

  const inheritedEffortValue =
    typeof effortOption?.value === 'string' ? effortOption.value : undefined
  const dial = effortOption
    ? dialStops(effortOption, override.effort ?? inheritedEffortValue)
    : null
  const inheritedEffortLabel = effortOption ? shownLevel(effortOption, inheritedEffortValue) : null
  const activeEffortStop = dial?.stops.find((s) => s.value === dial.shown)
  const effortTriggerText =
    override.effort !== null
      ? (activeEffortStop?.name ?? override.effort)
      : (inheritedEffortLabel ?? t('sideChat.controls.effortAuto'))
  const effortTip =
    override.effort !== null
      ? t('sideChat.controls.effortOverrideTip', { value: effortTriggerText })
      : t('sideChat.controls.effortFollowTip', {
          value: inheritedEffortLabel ?? t('sideChat.controls.effortAuto'),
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
    const nextEffortOpt = resolveEffortOption(sessionAgentId, null, true)
    const nextEffort =
      override.effort !== null && nextEffortOpt
        ? nextEffortOpt.choices.some((c) => c.value === override.effort)
          ? override.effort
          : carriedLevel(nextEffortOpt, override.effort)
        : null
    setSideOverride(sessionId, { agentId: null, model: null, effort: nextEffort })
  }

  const pickOwnModel = (modelValue: string) => {
    const nextEffortOpt = resolveEffortOption(sessionAgentId, modelValue, true)
    const nextEffort =
      override.effort !== null && nextEffortOpt
        ? nextEffortOpt.choices.some((c) => c.value === override.effort)
          ? override.effort
          : carriedLevel(nextEffortOpt, override.effort)
        : null
    setSideOverride(sessionId, {
      agentId: null,
      model: modelValue,
      effort: nextEffort,
      ...(isOwnAgent ? {} : { fast: null }),
    })
  }

  const pickOtherAgent = (nextAgentId: AgentId, modelValue: string | null) => {
    const sameOther = override.agentId === nextAgentId
    const nextEffortOpt = resolveEffortOption(nextAgentId, modelValue, false)
    const nextEffort =
      sameOther && override.effort !== null && nextEffortOpt
        ? nextEffortOpt.choices.some((c) => c.value === override.effort)
          ? override.effort
          : carriedLevel(nextEffortOpt, override.effort)
        : null
    setSideOverride(sessionId, {
      agentId: nextAgentId,
      model: modelValue,
      effort: nextEffort,
      fast: sameOther ? override.fast : null,
    })
  }

  const { models: ownMainModels, extra: ownExtraModel } = visibleMainModels(ownMenuLists)
  const ownMoreModels = moreInOrder(ownMenuLists.all.filter((r) => !ownMainModels.includes(r)))
  const ownMoreGroups = groupByProvider(ownMoreModels)

  const hasModelChoices =
    (route !== 'none' && ownMenuLists.all.length > 0) || otherAgents.length > 0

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
                <DropdownMenuGroup>
                  <DropdownMenuItem onClick={pickFollowSession}>
                    <span className="kc-menu-check">
                      {!modelOverridden && <PaneIcon icon={Tick02Icon} size={13} />}
                    </span>
                    <span className="kc-menu-text">
                      <span>{t('sideChat.controls.followSession')}</span>
                      {ownActiveShortName && (
                        <span className="kc-menu-sub">{ownActiveShortName}</span>
                      )}
                    </span>
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                {ownMainModels.length > 0 && (
                  <>
                    <DropdownMenuSeparator />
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
                              <span className="kc-menu-check">
                                {selected && <PaneIcon icon={Tick02Icon} size={13} />}
                              </span>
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
                                {(qualifier || (ownMenuLists.several && read.provider)) && (
                                  <span className="kc-menu-sub">
                                    {[qualifier, ownMenuLists.several ? read.provider : '']
                                      .filter(Boolean)
                                      .join(' · ')}
                                  </span>
                                )}
                              </span>
                            </DropdownMenuItem>
                          </Fragment>
                        )
                      })}
                      {ownMoreModels.length > 0 && (
                        <DropdownMenuSub>
                          <DropdownMenuSubTrigger>
                            <span className="kc-menu-check" />
                            <span>{t('sideChat.controls.moreModels')}</span>
                          </DropdownMenuSubTrigger>
                          <DropdownMenuSubContent className="max-h-72 w-60 overflow-y-auto">
                            {ownMoreGroups.map((group, idx) => (
                              <DropdownMenuGroup key={group.provider || idx}>
                                {idx > 0 && <DropdownMenuSeparator />}
                                {ownMenuLists.several && group.provider && (
                                  <DropdownMenuLabel>{group.provider}</DropdownMenuLabel>
                                )}
                                {group.items.map((read) => {
                                  const selected = isOwnAgent && override.model === read.value
                                  return (
                                    <DropdownMenuItem
                                      key={read.value}
                                      onClick={() => pickOwnModel(read.value)}
                                    >
                                      <span className="kc-menu-check">
                                        {selected && <PaneIcon icon={Tick02Icon} size={13} />}
                                      </span>
                                      <ModelMark read={read} agentId={sessionAgentId} size={14} />
                                      <span className="truncate">{read.name}</span>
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
              </>
            )}
            {otherAgents.length > 0 && (
              <>
                {route !== 'none' && <DropdownMenuSeparator />}
                <DropdownMenuGroup>
                  <DropdownMenuLabel className="justify-between">
                    <span>{t('sideChat.controls.otherAgents')}</span>
                    <span className="font-normal opacity-75">
                      {t('sideChat.controls.otherAgentsNote')}
                    </span>
                  </DropdownMenuLabel>
                  {otherAgents.map((other) => {
                    const otherOpt = modelOptionOf(allOptions[other.agentId]?.config)
                    const otherLists = otherOpt
                      ? modelLists(
                          otherOpt.choices,
                          override.agentId === other.agentId
                            ? (override.model ?? undefined)
                            : undefined,
                          {
                            pinned: allOptions[other.agentId]?.pinned,
                            recent: allOptions[other.agentId]?.recent,
                          },
                        )
                      : null
                    const activeOther = override.agentId === other.agentId
                    if (otherLists && otherLists.all.length > 0) {
                      const ordered = moreInOrder(otherLists.all)
                      const groups = groupByProvider(ordered)
                      return (
                        <DropdownMenuSub key={other.agentId}>
                          <DropdownMenuSubTrigger>
                            <span className="kc-menu-check">
                              {activeOther && <PaneIcon icon={Tick02Icon} size={13} />}
                            </span>
                            <AgentMark agent={other.agentId} hostId={hostId} size={14} />
                            <span className="truncate">{other.name}</span>
                          </DropdownMenuSubTrigger>
                          <DropdownMenuSubContent className="max-h-72 w-60 overflow-y-auto">
                            <DropdownMenuGroup>
                              <DropdownMenuItem onClick={() => pickOtherAgent(other.agentId, null)}>
                                <span className="kc-menu-check">
                                  {activeOther && override.model === null && (
                                    <PaneIcon icon={Tick02Icon} size={13} />
                                  )}
                                </span>
                                <span>{t('sideChat.controls.agentDefault')}</span>
                              </DropdownMenuItem>
                            </DropdownMenuGroup>
                            <DropdownMenuSeparator />
                            {groups.map((group, idx) => (
                              <DropdownMenuGroup key={group.provider || idx}>
                                {idx > 0 && <DropdownMenuSeparator />}
                                {otherLists.several && group.provider && (
                                  <DropdownMenuLabel>{group.provider}</DropdownMenuLabel>
                                )}
                                {group.items.map((read) => {
                                  const selected = activeOther && override.model === read.value
                                  return (
                                    <DropdownMenuItem
                                      key={read.value}
                                      onClick={() => pickOtherAgent(other.agentId, read.value)}
                                    >
                                      <span className="kc-menu-check">
                                        {selected && <PaneIcon icon={Tick02Icon} size={13} />}
                                      </span>
                                      <ModelMark read={read} agentId={other.agentId} size={14} />
                                      <span className="truncate">{read.name}</span>
                                    </DropdownMenuItem>
                                  )
                                })}
                              </DropdownMenuGroup>
                            ))}
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>
                      )
                    }
                    return (
                      <DropdownMenuItem
                        key={other.agentId}
                        onClick={() => pickOtherAgent(other.agentId, null)}
                      >
                        <span className="kc-menu-check">
                          {activeOther && <PaneIcon icon={Tick02Icon} size={13} />}
                        </span>
                        <AgentMark agent={other.agentId} hostId={hostId} size={14} />
                        <span className="truncate">{other.name}</span>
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
                data-override={override.effort !== null ? '' : undefined}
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
              <DropdownMenuLabel>
                {effortOption.name || t('sideChat.controls.effort')}
              </DropdownMenuLabel>
              <DropdownMenuItem onClick={() => setSideOverride(sessionId, { effort: null })}>
                <span className="kc-menu-check">
                  {override.effort === null && <PaneIcon icon={Tick02Icon} size={13} />}
                </span>
                <span className="truncate">
                  {isOwnAgent && override.model === null
                    ? inheritedEffortLabel
                      ? t('sideChat.controls.followSessionValue', { value: inheritedEffortLabel })
                      : t('sideChat.controls.followSession')
                    : t('sideChat.controls.agentDefault')}
                </span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {dial.stops.map((stop) => {
                const selected = override.effort === stop.value
                return (
                  <DropdownMenuItem
                    key={stop.value}
                    onClick={() => setSideOverride(sessionId, { effort: stop.value })}
                  >
                    <span className="kc-menu-check">
                      {selected && <PaneIcon icon={Tick02Icon} size={13} />}
                    </span>
                    <span className="truncate">{stop.name}</span>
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
}
