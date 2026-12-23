// The controls of what a light model does: titles, translated thoughts.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ChooseModelsItems } from '@renderer/components/providers/choose-models'
import { useShallow } from 'zustand/react/shallow'
import {
  DEFAULT_SETTINGS,
  MAX_SESSION_TITLE_CONSTRAINTS_CHARS,
  SESSION_TITLE_DATE_PLACEHOLDERS,
  type LightModel,
  type ThinkingTranslationModel,
} from '@shared/settings'
import type { AgentOptions, AgentStatus, LightAgent } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { readFirstOptions } from '@renderer/features/session/new-session/prepared'
import { agentKey, optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentName, menuAgents } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SetInput, SelectFace, SettingSwitch } from './controls'
import { harnessOf } from '@shared/agents'
import { supportsModelProviders, type AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import {
  clearedBoundProvidersFor,
  useAgentProvidersStore,
  useHostModelProviders,
} from '@renderer/stores/agent-providers'
import { modelGroups, modelName, pinnedValue, rowValue } from './model-picker-options'
import { resolveSessionTitleConstraintsCommit } from '@shared/settings-draft-input'
import { BlockLine } from './rows'
import { useApply } from './use-apply'
import { useBlurCommitDraft } from './use-blur-commit-draft'
import { useSettings } from './use-settings'

/** Installed, enabled agents on this host that `agents.lightAgents` leaves out. */
function hiddenLightAgents(
  enabled: readonly AgentStatus[],
  light: readonly LightAgent[] | null,
): AgentStatus[] {
  if (light === null) return []
  const allowed = new Set(light.map((agent) => agent.agentId))
  return enabled.filter((agent) => !allowed.has(agent.id))
}

/** Formats a short list of agent names in the active interface language. */
function formatAgentList(names: readonly string[], locale: string): string {
  try {
    return new Intl.ListFormat(locale, { type: 'conjunction', style: 'narrow' }).format(names)
  } catch {
    return names.join(', ')
  }
}

// 共享按 hostId 去重的轻量模型智能体读取，避免设置页内多个控件并发重复发起 agents.lightAgents IPC。
const lightAgentsCache = new Map<string, { at: number; list: LightAgent[] }>()

const lightAgentsInFlight = new Map<string, Promise<LightAgent[]>>()

const LIGHT_AGENTS_TTL_MS = 5_000

function fetchLightAgentsOnce(
  hostId: string | null,
  request: ReturnType<typeof useHostScope>['request'],
  force = false,
): Promise<LightAgent[]> {
  const key = hostId ?? ''
  if (!force) {
    const cached = lightAgentsCache.get(key)
    if (cached && Date.now() - cached.at < LIGHT_AGENTS_TTL_MS) {
      return Promise.resolve(cached.list)
    }
    const existing = lightAgentsInFlight.get(key)
    if (existing) return existing
  }
  const run = request('agents.lightAgents', undefined)
    .then(({ agents }) => {
      lightAgentsCache.set(key, { at: Date.now(), list: agents })
      return agents
    })
    .finally(() => {
      if (lightAgentsInFlight.get(key) === run) lightAgentsInFlight.delete(key)
    })
  lightAgentsInFlight.set(key, run)
  return run
}

/** Loads hidden-capable agents on the scoped host and tracks any filtered-out enabled agents. */
function useLightModelAgents() {
  const { t, i18n } = useTranslation('settings')
  const { hostId, request, useAgentsStore: useScopedAgentsStore } = useHostScope()
  const options = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const firstReads = useAgentOptionsStore((s) => s.firstReads)
  const { providers: hostProviders, configs: hostProviderConfigs } = useHostModelProviders(hostId)
  const enabledAgents = useScopedAgentsStore(
    useShallow((s) =>
      menuAgents(s.order, s.byId).filter((a) => !a.uninstalled && a.id !== 'fake-agent'),
    ),
  )
  const [agentsState, setAgentsState] = useState<{
    status: 'loading' | 'loaded' | 'error'
    list: LightAgent[]
  }>({ status: 'loading', list: [] })
  const loadSeq = useRef(0)
  // The agents' models are read only once the menu opens, since a first read starts an agent.
  const load = useCallback(
    (models: boolean) => {
      const seq = ++loadSeq.current
      void fetchLightAgentsOnce(hostId, request, models).then(
        (list) => {
          if (loadSeq.current !== seq) return
          setAgentsState({ status: 'loaded', list })
          if (models) {
            const configs =
              useAgentProvidersStore.getState().byHost[hostId ?? '__local__']?.configs ?? {}
            for (const agent of list) {
              const officialDisabled =
                supportsModelProviders(harnessOf(agent.agentId)) &&
                configs[agent.agentId]?.officialDisabled === true
              if (!officialDisabled) void readFirstOptions(hostId, agent.agentId)
            }
          }
        },
        () => {
          if (loadSeq.current !== seq) return
          setAgentsState({ status: 'error', list: [] })
        },
      )
    },
    [hostId, request],
  )
  useEffect(() => load(false), [load])
  const agents = agentsState.status === 'loading' ? null : agentsState.list
  const hiddenAgents =
    agentsState.status === 'loaded' ? hiddenLightAgents(enabledAgents, agentsState.list) : []
  const hiddenAgentsList =
    hiddenAgents.length > 0
      ? t('general.lightModel.hiddenAgentsList', {
          agents: formatAgentList(
            hiddenAgents.map((agent) => agent.name),
            i18n.language || 'en',
          ),
        })
      : null
  return {
    hostId,
    options,
    firstReads,
    hostProviders,
    hostProviderConfigs,
    agents,
    hiddenAgents,
    hiddenAgentsList,
    /** Read, and no agent can take Kettu's own requests. */
    noneUsable: agentsState.status === 'loaded' && agentsState.list.length === 0,
    load,
  }
}

/** Shared "A specific model" submenu section for lightweight and thinking translation selectors. */
function PinnedModelMenuGroup({
  current,
  onPick,
  hostId,
  options,
  firstReads,
  hostProviders,
  hostProviderConfigs,
  agents,
  hiddenAgents,
  hiddenAgentsList,
}: {
  current: string
  onPick: (agentId: AgentId, model: string) => void
  hostId: string | null
  options: Partial<Record<AgentId, AgentOptions>>
  firstReads: Partial<Record<string, { reading?: boolean }>>
  hostProviders: readonly ModelProvider[]
  hostProviderConfigs: Partial<Record<AgentId, AgentProvidersConfig>>
  agents: LightAgent[] | null
  hiddenAgents: AgentStatus[]
  hiddenAgentsList: string | null
}) {
  const { t } = useTranslation('settings')
  if (!(agents === null || agents.length > 0 || hiddenAgents.length > 0)) return null
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuLabel>{t('general.lightModel.pinned')}</DropdownMenuLabel>
        {agents === null && (
          <DropdownMenuItem disabled>{t('general.lightModel.reading')}</DropdownMenuItem>
        )}
        {agents?.map((agent) => {
          const groups = modelGroups(options[agent.agentId], {
            agentId: agent.agentId,
            providers: hostProviders,
            config: hostProviderConfigs[agent.agentId],
            officialLabel: t('agents.modelProviders.officialDefault'),
          })
          const cleared = clearedBoundProvidersFor(
            agent.agentId,
            hostProviderConfigs[agent.agentId],
            hostProviders,
          )
          const mark = <AgentMark agent={agent.agentId} size={15} hostId={hostId} />
          if (groups.length === 0 && cleared.length === 0) {
            const reading = firstReads[agentKey(hostId, agent.agentId)]?.reading === true
            return (
              <DropdownMenuItem key={agent.agentId} disabled>
                {mark}
                <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                <span className="shrink-0 pl-4 text-hint text-tertiary">
                  {t(reading ? 'general.lightModel.reading' : 'general.lightModel.noModels')}
                </span>
              </DropdownMenuItem>
            )
          }
          return (
            <DropdownMenuSub key={agent.agentId}>
              <DropdownMenuSubTrigger>
                {mark}
                <span className="min-w-0 flex-1 truncate">{agent.name}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-w-80">
                <DropdownMenuRadioGroup
                  value={current}
                  onValueChange={(picked: string) =>
                    onPick(agent.agentId, picked.slice(agent.agentId.length + 1))
                  }
                >
                  {groups.map(({ key, group, showHeader, models }) => (
                    <DropdownMenuGroup key={key}>
                      {showHeader && <DropdownMenuLabel>{group}</DropdownMenuLabel>}
                      {models.map((model) => {
                        const rowTitle =
                          model.rawModelId && model.rawModelId !== model.label
                            ? `${model.label} · ${model.rawModelId}`
                            : model.label
                        return (
                          <DropdownMenuRadioItem
                            key={model.value}
                            value={pinnedValue(agent.agentId, model.value)}
                            title={rowTitle}
                          >
                            <span className="min-w-0 flex-1 truncate">{model.label}</span>
                            {model.disambiguator && (
                              <span className="max-w-32 shrink-0 truncate text-hint text-tertiary">
                                {model.disambiguator}
                              </span>
                            )}
                          </DropdownMenuRadioItem>
                        )
                      })}
                    </DropdownMenuGroup>
                  ))}
                </DropdownMenuRadioGroup>
                {cleared.length > 0 && (
                  <>
                    {groups.length > 0 && <DropdownMenuSeparator />}
                    <ChooseModelsItems providers={cleared} hostId={hostId} />
                  </>
                )}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )
        })}
        {hiddenAgents.length > 0 && (
          <div
            data-light-model-hidden-note=""
            className="space-y-0.5 px-2 pt-1.5 pb-1 text-hint leading-snug text-tertiary"
          >
            <p>{t('general.lightModel.hiddenAgentsNote')}</p>
            {hiddenAgentsList && (
              <p className="truncate" title={hiddenAgentsList}>
                {hiddenAgentsList}
              </p>
            )}
          </div>
        )}
      </DropdownMenuGroup>
    </>
  )
}

/** The model Kettu's own requests ask: a small one, the session's, or one agent's pinned model. */
export function LightModelChoice({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const {
    hostId,
    options,
    firstReads,
    hostProviders,
    hostProviderConfigs,
    agents,
    hiddenAgents,
    hiddenAgentsList,
    load,
  } = useLightModelAgents()
  // A host older than the setting has none, and works as its default.
  const value: LightModel = useSettings().general.lightModel ?? DEFAULT_SETTINGS.general.lightModel
  const [apply, error] = useApply()
  const pinned = value.mode === 'pinned' ? value : null
  const current = pinned
    ? pinnedValue(pinned.agentId, rowValue(options[pinned.agentId], pinned.model))
    : value.mode
  const pinnedProviderCtx = pinned
    ? {
        agentId: pinned.agentId,
        providers: hostProviders,
        config: hostProviderConfigs[pinned.agentId],
        officialLabel: t('agents.modelProviders.officialDefault'),
      }
    : undefined
  const shown = pinned
    ? `${agentName(pinned.agentId, hostId)} · ${modelName(options[pinned.agentId], pinned.model, pinnedProviderCtx) ?? pinned.model}`
    : t(`general.lightModel.${value.mode}`)
  const unavailable =
    pinned && agents !== null && !agents.some((agent) => agent.agentId === pinned.agentId)
      ? t('general.lightModel.unavailable', { agent: agentName(pinned.agentId, hostId) })
      : null
  const choose = (next: LightModel) => {
    if (JSON.stringify(next) !== JSON.stringify(value)) apply({ general: { lightModel: next } })
  }
  return (
    <>
      <ControlError error={error ?? unavailable} />
      <DropdownMenu onOpenChange={(open) => open && load(true)}>
        <DropdownMenuTrigger className="ui-ss-select k-select" aria-label={label}>
          <SelectFace
            mark={pinned ? <AgentMark agent={pinned.agentId} hostId={hostId} /> : undefined}
            value={shown}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuRadioGroup
            value={current}
            onValueChange={(mode: 'small' | 'session') => choose({ mode })}
          >
            {(['small', 'session'] as const).map((mode) => (
              <DropdownMenuRadioItem key={mode} value={mode}>
                <span className="flex min-w-0 flex-col">
                  <span>{t(`general.lightModel.${mode}`)}</span>
                  <span className="text-hint text-tertiary">
                    {t(`general.lightModel.${mode}Hint`)}
                  </span>
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <PinnedModelMenuGroup
            current={current}
            onPick={(agentId, model) => choose({ mode: 'pinned', agentId, model })}
            hostId={hostId}
            options={options}
            firstReads={firstReads}
            hostProviders={hostProviders}
            hostProviderConfigs={hostProviderConfigs}
            agents={agents}
            hiddenAgents={hiddenAgents}
            hiddenAgentsList={hiddenAgentsList}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}

/** Optional custom naming constraints appended to lightweight session title prompts. */
export function SessionTitleConstraintsField({ text, label }: { text: ReactNode; label: string }) {
  const { t } = useTranslation('settings')
  // A host older than the setting leaves it out, and works as its default.
  const stored =
    useSettings().general.sessionTitleConstraints ??
    DEFAULT_SETTINGS.general.sessionTitleConstraints
  const [apply, error] = useApply()
  const { inputProps } = useBlurCommitDraft({
    value: stored,
    onCommit: (currentDraft) => {
      const resolved = resolveSessionTitleConstraintsCommit(currentDraft, stored)
      if (resolved.changed) apply({ general: { sessionTitleConstraints: resolved.value } })
      return resolved.outcome
    },
  })
  return (
    <>
      <BlockLine text={text}>{error && <ControlError error={error} />}</BlockLine>
      <SetInput
        aria-label={label}
        placeholder={t('general.sessionTitleConstraints.placeholder')}
        maxLength={MAX_SESSION_TITLE_CONSTRAINTS_CHARS}
        autoComplete="off"
        className="k-input--full"
        {...inputProps}
      />
      <p className="k-block-note">
        {t('general.sessionTitleConstraints.dateHint', {
          formats: SESSION_TITLE_DATE_PLACEHOLDERS.join(t('harnesses.listSeparator')),
        })}
      </p>
    </>
  )
}

/** Optional dedicated model override for thinking summary translations (defaults to lightModel). */
export function ThinkingTranslationModelChoice({
  label,
  disabled = false,
}: {
  label: string
  disabled?: boolean
}) {
  const { t } = useTranslation('settings')
  const {
    hostId,
    options,
    firstReads,
    hostProviders,
    hostProviderConfigs,
    agents,
    hiddenAgents,
    hiddenAgentsList,
    load,
  } = useLightModelAgents()
  // A host older than the setting has none, and follows the lightweight task model.
  const value: ThinkingTranslationModel =
    useSettings().general.thinkingTranslationModel ??
    DEFAULT_SETTINGS.general.thinkingTranslationModel
  const [apply, error] = useApply()
  const pinned = value.mode === 'pinned' ? value : null
  const pinnedRow = pinned ? rowValue(options[pinned.agentId], pinned.model) : ''
  const current = pinned ? pinnedValue(pinned.agentId, pinnedRow) : 'follow'
  const pinnedProviderCtx = pinned
    ? {
        agentId: pinned.agentId,
        providers: hostProviders,
        config: hostProviderConfigs[pinned.agentId],
        officialLabel: t('agents.modelProviders.officialDefault'),
      }
    : undefined
  const pinnedDisplayName = pinned
    ? modelName(options[pinned.agentId], pinned.model, pinnedProviderCtx)
    : null
  const shown = pinned
    ? `${agentName(pinned.agentId, hostId)} · ${pinnedDisplayName ?? pinned.model}`
    : t('general.thinkingTranslationModel.follow')
  const pinnedAgentListed =
    pinned !== null && agents !== null && agents.some((agent) => agent.agentId === pinned.agentId)
  const pinnedGroups = pinned ? modelGroups(options[pinned.agentId], pinnedProviderCtx) : []
  const pinnedModelAvailable = pinned
    ? pinnedGroups.some((g) => g.models.some((m) => m.value === pinnedRow))
    : false
  const unavailable =
    pinned && agents !== null && !pinnedAgentListed
      ? t('general.thinkingTranslationModel.unavailableAgent', {
          agent: agentName(pinned.agentId, hostId),
        })
      : pinned && pinnedAgentListed && pinnedGroups.length > 0 && !pinnedModelAvailable
        ? t('general.thinkingTranslationModel.unavailableModel', {
            agent: agentName(pinned.agentId, hostId),
            model: pinnedDisplayName ?? pinned.model,
          })
        : null
  const choose = (next: ThinkingTranslationModel) => {
    if (JSON.stringify(next) !== JSON.stringify(value)) {
      apply({ general: { thinkingTranslationModel: next } })
    }
  }
  return (
    <>
      <ControlError error={error ?? unavailable} />
      <DropdownMenu onOpenChange={(open) => !disabled && open && load(true)}>
        <DropdownMenuTrigger
          disabled={disabled}
          className="ui-ss-select k-select"
          aria-label={label}
        >
          <SelectFace
            mark={pinned ? <AgentMark agent={pinned.agentId} hostId={hostId} /> : undefined}
            value={shown}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuRadioGroup value={current} onValueChange={() => choose({ mode: 'follow' })}>
            <DropdownMenuRadioItem value="follow">
              <span className="flex min-w-0 flex-col">
                <span>{t('general.thinkingTranslationModel.follow')}</span>
                <span className="text-hint text-tertiary">
                  {t('general.thinkingTranslationModel.followHint')}
                </span>
              </span>
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <PinnedModelMenuGroup
            current={current}
            onPick={(agentId, model) => choose({ mode: 'pinned', agentId, model })}
            hostId={hostId}
            options={options}
            firstReads={firstReads}
            hostProviders={hostProviders}
            hostProviderConfigs={hostProviderConfigs}
            agents={agents}
            hiddenAgents={hiddenAgents}
            hiddenAgentsList={hiddenAgentsList}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}

export function AutoTranslateThoughts({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const checked =
    useSettings().thread.autoTranslateThoughts ?? DEFAULT_SETTINGS.thread.autoTranslateThoughts
  const { noneUsable } = useLightModelAgents()
  const [apply, error] = useApply()
  return (
    <>
      <ControlError
        error={error ?? (noneUsable ? t('conversation.autoTranslateThoughts.noAgent') : null)}
      />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { autoTranslateThoughts: v } })}
      />
    </>
  )
}
