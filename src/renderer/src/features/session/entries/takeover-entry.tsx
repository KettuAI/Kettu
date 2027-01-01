import { memo, useState } from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  ArrowRight01Icon,
  ArrowRight02Icon,
  FolderTransferIcon,
  TextCheckIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  decodeProviderModelChoice,
  resolveProviderRoute,
  routeUpstreamProtocol,
} from '@shared/agent-providers'
import type { AtLimitSkippedStep, AtLimitTakeoverDetails } from '@shared/at-limit'
import {
  harnessOf,
  type AgentId,
  type SessionProviderView,
  type TakeoverEntry as TakeoverEntryData,
} from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { Marker, MarkerContent, MarkerIcon } from '@renderer/components/ui/marker'
import { toast } from '@renderer/components/ui/toast'
import { clockTime, daysBefore, monthDayTime, resetTime } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { dropStagedSwitch, setPendingSwitch } from '@renderer/stores/agent-switch'
import { AGENT_NAMES, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { carriedProvider } from '../composer/carried-provider'
import { setDraftDelegateTarget } from '../composer/delegation'
import { useLevelName } from '../composer/level-name'
import { ReadyAgentMarks } from '../limit-marks'
import { AgentMenu } from '../new-session/agent-menu'
import { useSideChat } from '@renderer/features/side-window/side-context'
import { useEntry, useEntryAnimation, useSessionView } from '../use-thread'
import { PANEL } from './helpers'
import type { EntryProps } from './basic'

function spaceAfterLatin(name: string, locale: string): string {
  return locale.startsWith('zh') && /[A-Za-z0-9]$/.test(name) ? `${name} ` : name
}

function resolveModeDisplay(
  modeValue: string | null | undefined,
  agentId: AgentId,
  hostId: string | null,
): string | null {
  if (!modeValue) return null
  const opts = optionsOn(useAgentOptionsStore.getState(), hostId)[agentId]?.config
  const modeOpt = opts?.find((o) => o.category === 'mode' && o.type === 'select')
  return modeOpt?.choices?.find((c) => c.value === modeValue)?.name ?? modeValue
}

function AtLimitTakeover({
  sessionId,
  entry,
  details,
  hostId,
  toName,
  animation,
}: {
  sessionId: string
  entry: TakeoverEntryData
  details: AtLimitTakeoverDetails
  hostId: string | null
  toName: string
  animation?: string
}) {
  const { t, i18n } = useTranslation('session')
  const levelName = useLevelName()
  const [open, setOpen] = useState(false)
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en'
  const fromName = useAgentsStore(
    (s) =>
      agentsOn(s, hostId).byId[details.fromAgentId]?.name ??
      details.fromAgentName ??
      AGENT_NAMES[harnessOf(details.fromAgentId)],
  )
  const session = useSessionView(sessionId)
  const { providers: hostProviders, configs: hostProviderConfigs } = useHostModelProviders(hostId)
  const isLatestTakeover = useThreadsStore((s) => {
    const state = s.replicas[sessionId]?.state
    if (!state) return false
    for (let i = state.order.length - 1; i >= 0; i -= 1) {
      const id = state.order[i]!
      if (state.byId[id]?.kind === 'takeover') return id === entry.id
    }
    return false
  })

  const canPickOther =
    isLatestTakeover &&
    Boolean(session) &&
    (session!.status === 'ready' ||
      session!.status === 'closed' ||
      (session!.status === 'running' && session!.waitingBackground === true)) &&
    !session!.heldOutside

  const fromModel = details.fromModelName ?? details.fromModel ?? null
  const toModel = details.toModelName ?? details.toModel ?? null
  const fromEffort = details.fromEffort ? levelName(details.fromEffort) : null
  const toEffort = details.toEffort ? levelName(details.toEffort) : null
  const fromMode = resolveModeDisplay(details.fromMode, details.fromAgentId, hostId)
  const toMode = resolveModeDisplay(details.toMode, entry.agentId, hostId)

  const sameModel = fromModel === toModel
  const sameEffort = fromEffort === toEffort
  const sameMode = fromMode === toMode

  const whyText = t(`takeover.atLimit.why.${details.reason}`, {
    agent: spaceAfterLatin(fromName, locale),
  })
  const changeText =
    sameModel && sameEffort
      ? t('takeover.atLimit.changeSame')
      : sameModel && toEffort
        ? t('takeover.atLimit.changeEffort', { effort: toEffort })
        : toModel && toEffort
          ? t('takeover.atLimit.changeModelEffort', { model: toModel, effort: toEffort })
          : toModel
            ? t('takeover.atLimit.changeModel', { model: toModel })
            : null
  const turnsText = entry.turns > 0 ? t('takeover.atLimit.turns', { count: entry.turns }) : null
  const subline = [whyText, changeText, turnsText].filter(Boolean).join(' · ')

  const skippedText = (item: AtLimitSkippedStep): string => {
    const label = item.agentName ?? AGENT_NAMES[harnessOf(item.agentId)]
    const reason =
      item.reason === 'exhausted' && item.resetsAt
        ? t('takeover.atLimit.skip.exhaustedResets', { time: resetTime(item.resetsAt, details.at) })
        : t(`takeover.atLimit.skip.${item.reason}`)
    return t('takeover.atLimit.skipItem', { agent: label, reason })
  }

  const handleSetOption = (optionId: string, value: string | boolean) => {
    void host('sessions.setConfigOption', { sessionId, optionId, value }).catch((e: unknown) =>
      toast(errorMessage(e)),
    )
  }

  const handleChooseAgent = (chosenAgentId: AgentId, modelValue: string | null) => {
    if (!session) return
    dropStagedSwitch(sessionId)
    setDraftDelegateTarget(sessionId, null)
    const decoded = modelValue ? decodeProviderModelChoice(modelValue) : null
    if (decoded) {
      const provider = hostProviders.find((p) => p.id === decoded.providerId)
      const binding = hostProviderConfigs[chosenAgentId]?.bindings.find(
        (b) => b.providerId === decoded.providerId,
      )
      const protocol = provider
        ? routeUpstreamProtocol(resolveProviderRoute(harnessOf(chosenAgentId), provider, binding))
        : null
      const nextProvider: SessionProviderView = {
        providerId: decoded.providerId,
        model: decoded.modelId,
        ...(protocol ? { protocol } : {}),
      }
      if (chosenAgentId === session.agentId) {
        void host('sessions.setProvider', {
          sessionId,
          provider: nextProvider,
          sameProtocol: true,
        }).catch((e: unknown) => toast(errorMessage(e)))
        emitAppEvent({ kind: 'focus-composer', sessionId })
        return
      }
      setPendingSwitch(sessionId, {
        agentId: chosenAgentId,
        values: {},
        provider: nextProvider,
        summarize: false,
      })
      emitAppEvent({ kind: 'focus-composer', sessionId })
      return
    }
    if (chosenAgentId === session.agentId) {
      const own = session.config.find((o) => o.category === 'model')
      if (own && modelValue !== null && modelValue !== own.value) {
        handleSetOption(own.id, modelValue)
      }
      emitAppEvent({ kind: 'focus-composer', sessionId })
      return
    }
    const opts = optionsOn(useAgentOptionsStore.getState(), hostId)[chosenAgentId]
    const modelId = opts?.config.find((o) => o.category === 'model')?.id ?? 'model'
    const carried =
      modelValue === null
        ? carriedProvider(
            chosenAgentId,
            session.provider ?? null,
            hostProviders,
            hostProviderConfigs,
          )
        : null
    setPendingSwitch(sessionId, {
      agentId: chosenAgentId,
      values: modelValue !== null ? { [modelId]: modelValue } : {},
      ...(carried ? { provider: carried } : {}),
      summarize: false,
    })
    emitAppEvent({ kind: 'focus-composer', sessionId })
  }

  return (
    <Collapsible open={open} onOpenChange={setOpen} className={cn('ks-at-limit-sw', animation)}>
      <CollapsibleTrigger
        render={
          <button
            type="button"
            className="ks-at-limit-sw__line"
            aria-expanded={open}
            data-at-limit-takeover=""
          />
        }
      >
        <span className="ks-at-limit-sw__label">
          <AgentMark agent={details.fromAgentId} size={16} hostId={hostId} />
          <HugeiconsIcon
            icon={ArrowRight02Icon}
            size={13}
            strokeWidth={1.9}
            aria-hidden
            className="ks-at-limit-sw__arrow"
          />
          <AgentMark agent={entry.agentId} size={16} hostId={hostId} />
          <span>{t('takeover.atLimit.headline', { agent: spaceAfterLatin(toName, locale) })}</span>
          <HugeiconsIcon
            icon={ArrowRight01Icon}
            size={13}
            strokeWidth={1.9}
            aria-hidden
            className="ks-at-limit-sw__chev"
          />
        </span>
      </CollapsibleTrigger>
      <p className="ks-at-limit-sw__sub">{subline}</p>
      <CollapsibleContent className={PANEL} keepMounted={false}>
        <div className="ks-at-limit-sw__more" data-selectable="">
          <dl className="ks-at-limit-sw__dl">
            <dt>{t('takeover.atLimit.fields.time')}</dt>
            <dd className="tabular">
              {daysBefore(details.at) === 0 ? clockTime(details.at) : monthDayTime(details.at)}
            </dd>
            {(fromModel || toModel) && (
              <>
                <dt>{t('takeover.atLimit.fields.model')}</dt>
                <dd>
                  {sameModel
                    ? t('takeover.atLimit.unchanged', { value: toModel ?? fromModel })
                    : fromModel && toModel
                      ? t('takeover.atLimit.changed', { from: fromModel, to: toModel })
                      : (toModel ?? fromModel)}
                </dd>
              </>
            )}
            {(fromEffort || toEffort) && (
              <>
                <dt>{t('takeover.atLimit.fields.effort')}</dt>
                <dd>
                  {sameEffort
                    ? t('takeover.atLimit.unchanged', { value: toEffort ?? fromEffort })
                    : fromEffort && toEffort
                      ? t('takeover.atLimit.changed', { from: fromEffort, to: toEffort })
                      : (toEffort ?? fromEffort)}
                </dd>
              </>
            )}
            {(fromMode || toMode) && (
              <>
                <dt>{t('takeover.atLimit.fields.permissions')}</dt>
                <dd>
                  {sameMode
                    ? t('takeover.atLimit.unchanged', { value: toMode ?? fromMode })
                    : fromMode && toMode
                      ? t('takeover.atLimit.changed', { from: fromMode, to: toMode })
                      : (toMode ?? fromMode)}
                </dd>
              </>
            )}
            {details.skipped.length > 0 && (
              <>
                <dt>{t('takeover.atLimit.fields.skipped')}</dt>
                <dd>
                  {details.skipped.map((item) => (
                    <span key={item.agentId} className="ks-at-limit-sw__skip">
                      <AgentMark agent={item.agentId} size={15} hostId={hostId} />
                      <span>{skippedText(item)}</span>
                    </span>
                  ))}
                </dd>
              </>
            )}
            <dt>{t('takeover.atLimit.fields.carried')}</dt>
            <dd>
              {entry.omitted > 0
                ? t('takeover.atLimit.carriedTrimmed')
                : t('takeover.atLimit.carriedAll')}
            </dd>
            {details.crossHarness && (details.droppedSubagents ?? 0) > 0 && (
              <>
                <dt>{t('takeover.atLimit.fields.notCarried')}</dt>
                <dd>
                  {t('takeover.atLimit.droppedSubagents', { count: details.droppedSubagents })}
                </dd>
              </>
            )}
          </dl>
          {canPickOther && session && (
            <div className="ks-at-limit-sw__actions">
              <AgentMenu
                agentId={session.agentId}
                values={Object.fromEntries(session.config.map((o) => [o.id, o.value]))}
                liveConfig={session.config.length > 0 ? session.config : undefined}
                onValues={handleSetOption}
                onChoose={handleChooseAgent}
                hostId={hostId}
                align="start"
                trigger={
                  <Button type="button" variant="outline" size="xs" data-at-limit-pick-other="">
                    <ReadyAgentMarks hostId={hostId} agentId={session.agentId} />
                    {t('takeover.atLimit.pickOther')}
                  </Button>
                }
              />
            </div>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

/**
 * Where another agent took the session over: a quiet line across the thread that opens on what it
 * was given of the conversation before it, once its first turn went.
 */
export const TakeoverEntry = memo(function TakeoverEntry({ sessionId, entryId }: EntryProps) {
  const { t } = useTranslation('session')
  const entry = useEntry(sessionId, entryId, 'takeover')
  const animation = useEntryAnimation(sessionId, entryId)
  const hostId = useSessionsStore((s) => hostOfPath(s.byId[sessionId]?.projectPath ?? ''))
  const name = useAgentsStore((s) =>
    entry
      ? (agentsOn(s, hostId).byId[entry.agentId]?.name ?? AGENT_NAMES[harnessOf(entry.agentId)])
      : '',
  )
  const [open, setOpen] = useState(false)
  const inSide = useSideChat() !== null
  if (!entry) return null
  if (entry.atLimit) {
    return (
      <AtLimitTakeover
        sessionId={sessionId}
        entry={entry}
        details={entry.atLimit}
        hostId={hostId}
        toName={name}
        animation={animation}
      />
    )
  }
  const movedTo = entry.movedTo ? (entry.movedTo.project ?? t('newSession.noProject')) : null
  const took =
    movedTo !== null
      ? entry.turns > 0
        ? t('takeover.movedCarried', { project: movedTo, count: entry.turns })
        : t('takeover.moved', { project: movedTo })
      : entry.roleTitle
        ? entry.turns > 0
          ? t('takeover.roleCarried', { agent: name, role: entry.roleTitle, count: entry.turns })
          : t('takeover.roleTitle', { agent: name, role: entry.roleTitle })
        : entry.clearedRoleTitle
          ? entry.turns > 0
            ? t('takeover.roleClearedCarried', {
                agent: name,
                role: entry.clearedRoleTitle,
                count: entry.turns,
              })
            : t('takeover.roleClearedTitle', { agent: name, role: entry.clearedRoleTitle })
          : entry.turns > 0
            ? t('takeover.carried', { agent: name, count: entry.turns })
            : t('takeover.title', { agent: name })
  const baseText =
    entry.provider === undefined
      ? took
      : `${took} \u00b7 ${entry.provider ?? t('takeover.ownSignIn')}`
  const text =
    inSide && entry.omitted > 0
      ? `${baseText} \u00b7 ${t('takeover.omittedShort', { count: entry.omitted })}`
      : baseText
  const icon = (
    <HugeiconsIcon
      icon={entry.movedTo ? FolderTransferIcon : ArrowDataTransferHorizontalIcon}
      strokeWidth={1.9}
      aria-hidden
      className="size-3.5"
    />
  )
  if (!entry.carried) {
    return (
      <Marker variant="separator" className={cn('text-xs', animation)}>
        <MarkerIcon className="size-3.5">{icon}</MarkerIcon>
        <MarkerContent>{text}</MarkerContent>
      </Marker>
    )
  }
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={animation}>
      <Marker
        variant="separator"
        className="text-xs"
        render={<CollapsibleTrigger className="group/takeover outline-none" />}
      >
        <MarkerIcon className="size-3.5">{icon}</MarkerIcon>
        <MarkerContent className="inline-flex items-center gap-1 group-hover/takeover:text-foreground">
          <span className="min-w-0">{text}</span>
          <HugeiconsIcon
            icon={ArrowRight01Icon}
            strokeWidth={1.9}
            aria-hidden
            className="size-3 shrink-0 transition-transform duration-(--duration-fast) group-data-panel-open/takeover:rotate-90"
          />
        </MarkerContent>
      </Marker>
      <CollapsibleContent className={PANEL} keepMounted={false}>
        <div className="mt-2 rounded-xl bg-card px-3.5 py-2.5 shadow-card" data-selectable="">
          <p className="mb-1.5 text-xs text-tertiary">
            {entry.omitted > 0
              ? t('takeover.omitted', { count: entry.omitted })
              : t('takeover.whole')}
          </p>
          {entry.summarize && (
            <p className="mb-1.5 flex items-center gap-1.5 text-xs text-tertiary">
              <HugeiconsIcon
                icon={TextCheckIcon}
                strokeWidth={1.9}
                aria-hidden
                className="size-3.5 shrink-0"
              />
              {t('takeover.summarize')}
            </p>
          )}
          <pre className="max-h-80 overflow-auto font-sans text-xs/5 whitespace-pre-wrap text-muted-foreground">
            {entry.carried}
          </pre>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
})
