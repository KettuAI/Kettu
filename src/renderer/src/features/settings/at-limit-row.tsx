// Per-agent "When the quota runs out" row in Settings > Agents > [Agent] > Plan usage.

import { useEffect, useMemo } from 'react'
import { Add01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { AgentOptions, AgentStatus } from '@shared/agent-host'
import { isKettuManagedModelChoice } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import {
  AT_LIMIT_MODES,
  candidateExhaustedResetAt,
  candidateRemainingPercent,
  defaultAtLimitSteps,
  MAX_AT_LIMIT_STEPS,
  resolveAtLimitRule,
  type AtLimitMode,
  type AtLimitStep,
} from '@shared/at-limit'
import { modelOptionForValue } from '@shared/plan-limits'
import type { ConfigOption } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { resetTime } from '@renderer/lib/format'
import { newestLimits } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import {
  optionsLoaded,
  optionsOn,
  readHostAgentOptions,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { usableAgents, usePlanReadings } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SettingSelect, SettingSwitch } from './controls'
import { RowLine, RowShell, RowText } from './rows'
import { useApply } from './use-apply'

type Choice = NonNullable<ConfigOption['choices']>[number]

function officialModelChoices(entry: AgentOptions | undefined): Choice[] {
  const modelOpt = entry?.config.find((o) => o.category === 'model' && o.type === 'select')
  return (modelOpt?.choices ?? []).filter((c) => !isKettuManagedModelChoice(c))
}

function defaultOfficialModel(entry: AgentOptions | undefined): string | undefined {
  const modelOpt = entry?.config.find((o) => o.category === 'model' && o.type === 'select')
  const choices = officialModelChoices(entry)
  if (typeof modelOpt?.value === 'string' && choices.some((c) => c.value === modelOpt.value)) {
    return modelOpt.value
  }
  return choices[0]?.value
}

function effortChoicesFor(
  entry: AgentOptions | undefined,
  modelValue: string | undefined,
): Choice[] {
  if (!entry) return []
  const resolvedModel = modelValue ?? defaultOfficialModel(entry)
  const levelChoices = resolvedModel ? entry.levels?.[resolvedModel]?.choices : undefined
  if (levelChoices?.length) return levelChoices
  const effortOpt = entry.config.find((o) => o.category === 'thought_level' && o.type === 'select')
  return effortOpt?.choices ?? []
}

function modelLabelOf(entry: AgentOptions | undefined, modelValue: string | undefined): string {
  if (!modelValue) return ''
  const choice = officialModelChoices(entry).find((c) => c.value === modelValue)
  return choice?.name ?? modelValue
}

interface TargetStatusBadge {
  text: string
  warn: boolean
}

function targetStatusOf(
  target: AgentStatus | undefined,
  entry: AgentOptions | undefined,
  modelValue: string | undefined,
  readings: ReturnType<typeof usePlanReadings>,
  now: number,
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): TargetStatusBadge | null {
  if (!target || target.registered === false) {
    return { text: t('agents.atLimit.status.removed'), warn: true }
  }
  if (target.disabled) {
    return { text: t('agents.atLimit.status.off'), warn: true }
  }
  if (target.signIn === 'required' || target.credentialExpired) {
    return { text: t('agents.atLimit.status.signedOut'), warn: true }
  }
  const limits = newestLimits(readings, target)
  const modelOpt = entry?.config.find((o) => o.category === 'model' && o.type === 'select')
  const effectiveModel =
    modelValue ?? (typeof modelOpt?.value === 'string' ? modelOpt.value : undefined)
  const modelForLimits = effectiveModel ? modelOptionForValue(modelOpt, effectiveModel) : modelOpt
  const quota = candidateExhaustedResetAt(limits, modelForLimits, now)
  if (quota.exhausted) {
    if (quota.resetsAt !== null && quota.resetsAt > now) {
      return {
        text: t('agents.atLimit.status.resets', { time: resetTime(quota.resetsAt, now) }),
        warn: true,
      }
    }
    return { text: t('agents.atLimit.status.usedUp'), warn: true }
  }
  const left = candidateRemainingPercent(limits, modelForLimits, now)
  if (left !== null) {
    return { text: t('agents.atLimit.status.left', { percent: left }), warn: false }
  }
  return null
}

/**
 * Last row in Settings › Agents › [Agent] › Plan usage: chooses `wait`, `swap`, or `stop` and,
 * for `swap`, lets the user arrange ordered fallback steps with per-step model and effort.
 */
export function AtLimitRow({ status }: { status: AgentStatus }) {
  const { hostId, useAgentsStore, useSettingsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const levelName = useLevelName()
  const [apply, error] = useApply()
  const now = useNow()

  const atLimit = useSettingsStore((s) => s.settings.atLimit)
  const continueAfterLimit = useSettingsStore((s) => s.settings.general.continueAfterLimit)
  const autoSwitchAccountOnLimit = useSettingsStore(
    (s) => s.settings.general.autoSwitchAccountOnLimit,
  )
  const allAgents = useAgentsStore(
    useShallow((s) => usableAgents(s.order, s.byId).filter((a) => a.id !== 'fake-agent')),
  )
  const agentsById = useAgentsStore((s) => s.byId)
  const hostOptions = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const loaded = useAgentOptionsStore((s) => optionsLoaded(s, hostId))
  const readings = usePlanReadings()

  useEffect(() => {
    if (hostId === null || loaded) return
    readHostAgentOptions(hostId).catch(() => {})
  }, [hostId, loaded])

  const resolved = useMemo(
    () =>
      resolveAtLimitRule({
        agentId: status.id,
        atLimit,
        continueAfterLimit,
        autoSwitchAccountOnLimit,
        agentOrder: allAgents.filter((a) => !a.disabled).map((a) => a.id),
      }),
    [atLimit, status.id, continueAfterLimit, autoSwitchAccountOnLimit, allAgents],
  )

  // Older hosts omit `atLimit` from their settings payload; hide the row completely there.
  if (atLimit === undefined) return null

  const ownRule = atLimit[status.id]
  const keptSteps = ownRule ? ownRule.to : resolved.to
  const steps = resolved.mode === 'swap' ? resolved.to : keptSteps
  const autoNext = ownRule?.autoNext === true
  const onFailure = ownRule?.onFailure === true

  const saveRule = (
    mode: AtLimitMode,
    to: AtLimitStep[],
    nextAutoNext = autoNext,
    nextOnFailure = onFailure,
  ) => {
    apply({
      atLimit: {
        [status.id]: {
          mode,
          to,
          ...(nextAutoNext ? { autoNext: true } : {}),
          ...(nextOnFailure ? { onFailure: true } : {}),
        },
      },
    })
  }

  const handleModeChange = (nextMode: AtLimitMode) => {
    if (nextMode === 'swap' && keptSteps.length === 0 && !autoNext) {
      const defaults = defaultAtLimitSteps({
        agentId: status.id,
        candidates: allAgents
          .filter((a) => !a.disabled)
          .map((a) => ({
            id: a.id,
            defaultModel: defaultOfficialModel(hostOptions[a.id]),
          })),
      })
      saveRule('swap', defaults, autoNext, onFailure)
      return
    }
    saveRule(nextMode, keptSteps, autoNext, onFailure)
  }

  const handleToggleAutoNext = (checked: boolean) => {
    if (!checked && steps.length === 0) {
      const defaults = defaultAtLimitSteps({
        agentId: status.id,
        candidates: allAgents
          .filter((a) => !a.disabled)
          .map((a) => ({
            id: a.id,
            defaultModel: defaultOfficialModel(hostOptions[a.id]),
          })),
      })
      if (defaults.length === 0) {
        saveRule('wait', [], false, onFailure)
        return
      }
      saveRule('swap', defaults, false, onFailure)
      return
    }
    saveRule('swap', steps, checked, onFailure)
  }

  const updateStep = (index: number, next: AtLimitStep) => {
    const nextSteps = steps.map((step, i) => (i === index ? next : step))
    saveRule('swap', nextSteps)
  }

  const moveStepEarlier = (index: number) => {
    if (index <= 0) return
    const nextSteps = [...steps]
    const [moved] = nextSteps.splice(index, 1)
    if (!moved) return
    nextSteps.splice(index - 1, 0, moved)
    saveRule('swap', nextSteps)
  }

  const removeStep = (index: number) => {
    const nextSteps = steps.filter((_, i) => i !== index)
    if (nextSteps.length === 0 && !autoNext) {
      saveRule('wait', [])
      return
    }
    saveRule('swap', nextSteps)
  }

  const addStep = (target: AgentStatus) => {
    const sameHarness = target.harnessId === status.harnessId
    const defaultModel = sameHarness ? undefined : defaultOfficialModel(hostOptions[target.id])
    const step: AtLimitStep = {
      agent: target.id,
      ...(defaultModel ? { model: defaultModel } : {}),
    }
    saveRule('swap', [...steps, step])
  }

  const remaining = allAgents.filter(
    (a) => a.id !== status.id && !a.disabled && !steps.some((step) => step.agent === a.id),
  )
  const canAddMore = remaining.length > 0 && steps.length < MAX_AT_LIMIT_STEPS

  const modeOptions = AT_LIMIT_MODES.map((mode) => ({
    value: mode,
    label: t(`agents.atLimit.modes.${mode}.label`),
  }))

  return (
    <RowShell id="at-limit">
      <div className="k-at-limit">
        <RowLine
          text={
            <RowText
              name={t('agents.atLimit.name')}
              description={t(`agents.atLimit.modes.${resolved.mode}.description`)}
            />
          }
        >
          <ControlError error={error} />
          <SettingSelect
            label={t('agents.atLimit.name')}
            value={resolved.mode}
            options={modeOptions}
            className="k-at-limit__select"
            onChange={handleModeChange}
          />
        </RowLine>

        {resolved.mode === 'swap' && (
          <>
            <div className="k-at-limit__to" role="list" aria-label={t('agents.atLimit.stepsLabel')}>
              {steps.length === 0 && autoNext && (
                <span className="k-at-limit__prefix">{t('agents.atLimit.autoNextEmpty')}</span>
              )}
              {steps.map((step, i) => {
                const target = agentsById[step.agent]
                const targetName = target?.name ?? step.agent
                const targetEntry = hostOptions[step.agent]
                const sameHarness = harnessOf(step.agent) === status.harnessId
                const models = officialModelChoices(targetEntry)
                const efforts = effortChoicesFor(targetEntry, step.model)
                const modelText = step.model
                  ? modelLabelOf(targetEntry, step.model)
                  : t('agents.atLimit.sameModel')
                const effortText = step.effort
                  ? t('agents.atLimit.effortChip', {
                      level: levelName(
                        step.effort,
                        efforts.find((e) => e.value === step.effort)?.name,
                      ),
                    })
                  : null
                const what = [modelText, effortText].filter(Boolean).join(' · ')
                const badge = targetStatusOf(target, targetEntry, step.model, readings, now, t)
                const prefix =
                  i > 0
                    ? t('agents.atLimit.stepThen')
                    : steps.length > 1
                      ? t('agents.atLimit.stepFirst')
                      : t('agents.atLimit.stepTo')
                const unlistedModel =
                  step.model && !models.some((c) => c.value === step.model) ? step.model : null

                return (
                  <span key={step.agent} className="k-at-limit__step" role="listitem">
                    <span className="k-at-limit__prefix">{prefix}</span>
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <button
                            type="button"
                            className="k-at-limit__chip"
                            aria-label={t('agents.atLimit.stepAria', {
                              index: i + 1,
                              name: targetName,
                            })}
                          />
                        }
                      >
                        <AgentMark
                          agent={step.agent}
                          size={16}
                          hostId={hostId}
                          className="k-at-limit__mark"
                        />
                        <span className="k-at-limit__name">{targetName}</span>
                        <span className="k-at-limit__meta">{what}</span>
                        {badge?.warn && (
                          <span className="k-at-limit__warn tabular">{badge.text}</span>
                        )}
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" className="k-at-limit__menu">
                        {(sameHarness || models.length > 0 || unlistedModel) && (
                          <DropdownMenuGroup>
                            <DropdownMenuLabel>{t('agents.atLimit.menu.model')}</DropdownMenuLabel>
                            {sameHarness && (
                              <DropdownMenuCheckboxItem
                                checked={!step.model}
                                onClick={() => {
                                  const next: AtLimitStep = { agent: step.agent }
                                  if (step.effort) next.effort = step.effort
                                  updateStep(i, next)
                                }}
                              >
                                {t('agents.atLimit.menu.unchanged')}
                              </DropdownMenuCheckboxItem>
                            )}
                            {unlistedModel && (
                              <DropdownMenuCheckboxItem checked onClick={() => {}}>
                                {unlistedModel}
                              </DropdownMenuCheckboxItem>
                            )}
                            {models.map((choice) => (
                              <DropdownMenuCheckboxItem
                                key={choice.value}
                                checked={step.model === choice.value}
                                onClick={() => {
                                  const nextEfforts = effortChoicesFor(targetEntry, choice.value)
                                  const keepEffort =
                                    step.effort &&
                                    (nextEfforts.length === 0 ||
                                      nextEfforts.some((e) => e.value === step.effort))
                                  updateStep(i, {
                                    agent: step.agent,
                                    model: choice.value,
                                    ...(keepEffort ? { effort: step.effort } : {}),
                                  })
                                }}
                              >
                                {choice.name}
                              </DropdownMenuCheckboxItem>
                            ))}
                          </DropdownMenuGroup>
                        )}

                        {(efforts.length > 0 || step.effort) && (
                          <DropdownMenuGroup>
                            <DropdownMenuLabel>{t('agents.atLimit.menu.effort')}</DropdownMenuLabel>
                            <DropdownMenuCheckboxItem
                              checked={!step.effort}
                              onClick={() => {
                                const next: AtLimitStep = { agent: step.agent }
                                if (step.model) next.model = step.model
                                updateStep(i, next)
                              }}
                            >
                              <span className="k-at-limit__menu-stack">
                                <span>{t('agents.atLimit.menu.unchanged')}</span>
                                <small className="k-at-limit__menu-sub">
                                  {t('agents.atLimit.menu.effortFallback')}
                                </small>
                              </span>
                            </DropdownMenuCheckboxItem>
                            {efforts.map((choice) => (
                              <DropdownMenuCheckboxItem
                                key={choice.value}
                                checked={step.effort === choice.value}
                                onClick={() =>
                                  updateStep(i, {
                                    agent: step.agent,
                                    ...(step.model ? { model: step.model } : {}),
                                    effort: choice.value,
                                  })
                                }
                              >
                                {levelName(choice.value, choice.name)}
                              </DropdownMenuCheckboxItem>
                            ))}
                          </DropdownMenuGroup>
                        )}

                        <DropdownMenuSeparator />
                        {i > 0 && (
                          <DropdownMenuItem onClick={() => moveStepEarlier(i)}>
                            {t('agents.atLimit.menu.moveEarlier')}
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem onClick={() => removeStep(i)}>
                          {t('agents.atLimit.menu.remove')}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </span>
                )
              })}

              {canAddMore && (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        className="k-at-limit__add"
                        aria-label={t('agents.atLimit.addStep')}
                        title={t('agents.atLimit.addStep')}
                      />
                    }
                  >
                    <Icon icon={Add01Icon} size={14} />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="k-at-limit__menu">
                    {remaining.map((candidate) => {
                      const candidateEntry = hostOptions[candidate.id]
                      const badge = targetStatusOf(
                        candidate,
                        candidateEntry,
                        undefined,
                        readings,
                        now,
                        t,
                      )
                      return (
                        <DropdownMenuItem key={candidate.id} onClick={() => addStep(candidate)}>
                          <AgentMark
                            agent={candidate.id}
                            size={16}
                            hostId={hostId}
                            className="k-at-limit__mark"
                          />
                          <span className="k-at-limit__menu-stack">
                            <span>{candidate.name}</span>
                            {badge && (
                              <small
                                className={
                                  badge.warn
                                    ? 'k-at-limit__menu-sub k-at-limit__menu-sub--warn tabular'
                                    : 'k-at-limit__menu-sub tabular'
                                }
                              >
                                {badge.text}
                              </small>
                            )}
                          </span>
                        </DropdownMenuItem>
                      )
                    })}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
            <div className="k-at-limit__opts">
              <div className="k-at-limit__opt">
                <span className="k-at-limit__opt-copy">
                  <span className="k-at-limit__opt-name">{t('agents.atLimit.autoNext.label')}</span>
                  <span className="k-at-limit__opt-desc">
                    {t('agents.atLimit.autoNext.description')}
                  </span>
                </span>
                <SettingSwitch
                  label={t('agents.atLimit.autoNext.label')}
                  checked={autoNext}
                  onChange={handleToggleAutoNext}
                />
              </div>
              <div className="k-at-limit__opt">
                <span className="k-at-limit__opt-copy">
                  <span className="k-at-limit__opt-name">
                    {t('agents.atLimit.onFailure.label')}
                  </span>
                  <span className="k-at-limit__opt-desc">
                    {t('agents.atLimit.onFailure.description')}
                  </span>
                </span>
                <SettingSwitch
                  label={t('agents.atLimit.onFailure.label')}
                  checked={onFailure}
                  onChange={(checked) => saveRule('swap', steps, autoNext, checked)}
                />
              </div>
            </div>
          </>
        )}
      </div>
    </RowShell>
  )
}
