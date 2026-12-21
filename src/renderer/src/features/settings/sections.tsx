import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Copy01Icon,
  Globe02Icon,
  MinusSignIcon,
  PlusSignIcon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { useShallow } from 'zustand/react/shallow'
import type { NotificationToggleKey } from '@shared/attention'
import { originLabel } from '@shared/browser'
import { AUTOFIX_FAILURES_MAX, AUTOFIX_FAILURES_MIN } from '@shared/autofix'
import { LOCALES, LOCALE_NAMES, type LanguageSetting } from '@shared/locale'
import {
  appliesCustomProxyToBrowser,
  AUTO_EXPAND_DEPTHS,
  AUTO_EXPAND_TOOLS,
  checkCustomProxyUrl,
  CODE_SIZES,
  DEFAULT_BROWSER_PROXY,
  DEFAULT_SETTINGS,
  MAX_SESSION_TITLE_CONSTRAINTS_CHARS,
  NEW_SESSION_LISTS,
  NEW_SESSION_WORKSPACES,
  normalizeNewSessionWorkspace,
  RUNNING_SENDS,
  SIDEBAR_BOTS_MODES,
  SIDEBAR_PINS_MODES,
  THOUGHT_EXPAND_MODES,
  ZOOM_LEVELS,
  stepZoom,
  type CustomProxyUrlIssue,
  type LightModel,
  type SettingsFile,
  type SidebarBotsMode,
  type SidebarPinsMode,
  type ThinkingTranslationModel,
  type ZoomStep,
} from '@shared/settings'
import type { AgentOptions, AgentStatus, LightAgent } from '@shared/agent-host'
import { ProxyTestRow } from './proxy-test-row'
import type { LoginItemStatus } from '@shared/ipc'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { BrandIcon } from '@renderer/components/brand'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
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
import { Kbd } from '@renderer/components/ui/kbd'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { harnessReason, shortLabel } from '@renderer/features/agents/harness-problem'
import { forgetSite } from '@renderer/features/session/link-open'
import { terminalFontStack } from '@renderer/features/terminal/font-stack'
import { errorMessage } from '@renderer/lib/host'
import { useHostPlatform } from '@renderer/lib/host-platform'
import { systemLocale } from '@renderer/lib/i18n'
import { basename } from '@renderer/lib/format'
import { formatShortcut, isMac, isWeb } from '@renderer/lib/platform'
import { useAppInfo } from '@renderer/lib/use-app-info'
import { readFirstOptions } from '@renderer/features/session/new-session/prepared'
import { menuAgents as startMenuAgents } from '@renderer/features/session/new-session/start-options'
import { agentKey, optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentName, menuAgents, usableAgents } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { openSettingsRow } from '@renderer/stores/view'
import { advancedProxyBrowserLinkage } from '@renderer/stores/browser-proxy-state'
import { useOtherHost } from '@renderer/stores/hosts'
import { moveBoardPlacement } from '@renderer/features/shell/open-surfaces'
import {
  resetNewSessionDefaultAgent,
  setNewSessionBoardMode,
  useViewStore,
} from '@renderer/stores/view'
import { homeStart } from '@renderer/web/host-path'
import { askHostPath } from '@renderer/web/host-path-request'
import { findProjectForPath, useProjectsStore } from '@renderer/stores/projects'
import { openReport } from '@renderer/stores/report'
import {
  archivedHostKey,
  refreshArchivedStats,
  refreshHostSessions,
  useArchivedStatsStore,
} from '@renderer/stores/archived-sessions'
import { hostOfSession, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { loadSiteIcons, useDefaultBrowser } from '@renderer/stores/site-icons'
import { loadBrought } from '@renderer/stores/sign-ins'
import { browserDevice } from '@renderer/web/device-name'
import { browserNotifications, notificationsProblem } from '@renderer/web/notifications'
import { pushProblem } from '@renderer/web/push'
import {
  ControlError,
  CopyAction,
  DangerButton,
  LoadingDots,
  Masked,
  Pill,
  RevealButton,
  Segmented,
  SetButton,
  SetInput,
  SelectFace,
  SettingSelect,
  SettingSwitch,
  Skel,
} from './controls'
import type { AllowedSite } from './allowed-sites'
import { LanguageFlag } from './language-flag'
import { resolveDefaultAgentSettingState } from '@shared/agent-availability'
import { harnessOf } from '@shared/agents'
import { supportsModelProviders, type AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import { useAgentProvidersStore, useHostModelProviders } from '@renderer/stores/agent-providers'
import { modelGroups, modelName, pinnedValue } from './model-picker-options'
import {
  parseAutoFixMaxFailures,
  resolveAutoFixMaxFailuresCommit,
  resolveSessionTitleConstraintsCommit,
} from '@shared/settings-draft-input'
import { BlockLine, GroupNote, ItemLine, Notice, PendingItemRow, RowLine, Thing } from './rows'
import { useApply } from './use-apply'
import { useBlurCommitDraft } from './use-blur-commit-draft'

/** The settings of the host the section shows, this computer's own keys among them. */
const useSettings = () => useHostScope().useSettingsStore((s) => s.settings)

// ---- General

export function Language() {
  const { t } = useTranslation('settings')
  const value = useSettings().general.language
  const [apply, error] = useApply()
  const options: { value: LanguageSetting; label: string; icon: ReactNode }[] = [
    {
      value: 'system',
      label: t('general.language.systemNamed', { name: LOCALE_NAMES[systemLocale] }),
      icon: <Icon icon={Globe02Icon} size={14} />,
    },
    ...LOCALES.map((locale) => ({
      value: locale,
      label: LOCALE_NAMES[locale],
      icon: <LanguageFlag locale={locale} />,
    })),
  ]
  return (
    <>
      <ControlError error={error} />
      <SettingSelect
        label={t('general.language.name')}
        value={value}
        options={options}
        onChange={(v) => apply({ general: { language: v } })}
      />
    </>
  )
}

export function DefaultAgent({ text }: { text: ReactNode }) {
  const { t } = useTranslation('settings')
  const { hostId, useAgentsStore: useScopedAgentsStore } = useHostScope()
  const settings = useSettings()
  const value = settings.general.defaultAgent
  const disabledAgents = settings.disabledAgents
  const agentsLoaded = useScopedAgentsStore((s) => s.loaded)
  // The fake agent is a development tool, not a choice for everyday use.
  const registeredAgents = useScopedAgentsStore(
    useShallow((s) => usableAgents(s.order, s.byId).filter((a) => a.id !== 'fake-agent')),
  )
  const startableAgents = useMemo(
    () => startMenuAgents(registeredAgents).filter((a) => a.id !== 'fake-agent'),
    [registeredAgents],
  )
  const state = useMemo(
    () =>
      resolveDefaultAgentSettingState({
        defaultAgent: value,
        disabledAgents,
        registeredAgents,
        startableAgents,
      }),
    [value, disabledAgents, registeredAgents, startableAgents],
  )
  const [apply, error] = useApply()
  const options = [
    { value: 'ask', label: t('general.defaultAgent.askEachTime') },
    ...state.options.map((agent) => ({
      value: agent.id as string,
      label: agent.name,
      icon: <AgentMark agent={agent.id} hostId={hostId} className="size-4" />,
    })),
  ]
  const configuredReason = state.configuredAgent ? harnessReason(state.configuredAgent) : null
  const selected =
    value !== null && (state.triggerKind === 'disabled' || state.triggerKind === 'unavailable')
      ? {
          label: state.configuredAgent?.name ?? agentName(value, hostId),
          icon: <AgentMark agent={value} hostId={hostId} className="size-4" />,
          meta:
            state.triggerKind === 'disabled'
              ? t('agents.turnedOff')
              : configuredReason
                ? shortLabel(configuredReason)
                : undefined,
        }
      : undefined
  const disabledNote =
    state.triggerKind === 'disabled' && agentsLoaded
      ? state.fallbackAgent
        ? t('general.defaultAgent.disabledFallback', { fallback: state.fallbackAgent.name })
        : t('general.defaultAgent.disabledNoFallback')
      : null
  return (
    <>
      <BlockLine text={text}>
        <ControlError error={error} />
        <SettingSelect
          label={t('general.defaultAgent.name')}
          value={value ?? 'ask'}
          options={options}
          selected={selected}
          onChange={(v) => {
            apply({ general: { defaultAgent: v === 'ask' ? null : (v as AgentId) } })
            if (hostId !== null) resetNewSessionDefaultAgent(hostId)
          }}
        />
      </BlockLine>
      {disabledNote && <p className="k-block-note">{disabledNote}</p>}
    </>
  )
}

export function NewSessionListChoice() {
  const { t } = useTranslation('settings')
  const value = useSettings().general.newSessionList
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSelect
        label={t('general.newSessionList.name')}
        value={value}
        options={NEW_SESSION_LISTS.map((list) => ({
          value: list,
          label: t(`general.newSessionList.${list}`),
        }))}
        onChange={(v) => apply({ general: { newSessionList: v } })}
      />
    </>
  )
}

export function GeneralSwitch({
  field,
  label,
  disabled,
}: {
  field:
    | 'restoreLastSession'
    | 'autoResumeAfterUpdate'
    | 'confirmQuitWhileRunning'
    | 'sessionTitles'
    | 'localizeUpstreamTitles'
    | 'continueAfterLimit'
    | 'autoSwitchAccountOnLimit'
    | 'autoArchiveFinishedSessions'
    | 'autoArchiveFinishedBotWork'
    | 'promptSuggestions'
    | 'strictPermissions'
    | 'agentPasswords'
    | 'documentProjectFiles'
    | 'background'
    | 'trayIcon'
  label: string
  disabled?: boolean
}) {
  // A host older than one of its keys leaves it out, and works as its default.
  const checked = useSettings().general[field] ?? DEFAULT_SETTINGS.general[field]
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        disabled={disabled}
        onChange={(v) => apply({ general: { [field]: v } })}
      />
    </>
  )
}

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
          const mark = <AgentMark agent={agent.agentId} size={15} hostId={hostId} />
          if (groups.length === 0) {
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
  const current = pinned ? pinnedValue(pinned.agentId, pinned.model) : value.mode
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
  const current = pinned ? pinnedValue(pinned.agentId, pinned.model) : 'follow'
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
    ? pinnedGroups.some((g) => g.models.some((m) => m.value === pinned.model))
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

export function ConfirmLinks({ label }: { label: string }) {
  const checked = useSettings().thread.confirmLinks
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { confirmLinks: v } })}
      />
    </>
  )
}

export function OpenLinksIn({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useSettings().thread.openLinksIn
  const browser = useDefaultBrowser()
  const [apply, error] = useApply()
  useEffect(loadSiteIcons, [])
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={label}
        value={value}
        options={[
          { value: 'browser', label: browser.name ?? t('browser.openLinksIn.defaultBrowser') },
          { value: 'session', label: t('browser.openLinksIn.session') },
          { value: 'ask', label: t('browser.openLinksIn.ask') },
        ]}
        onChange={(v) => apply({ thread: { openLinksIn: v } })}
      />
    </>
  )
}

export function OutlineSummaries({ label }: { label: string }) {
  const checked = useSettings().thread.outlineSummaries
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { outlineSummaries: v } })}
      />
    </>
  )
}

export function PromptCacheExpiryNotice({ label }: { label: string }) {
  const checked =
    useSettings().thread.promptCacheExpiryNotice ?? DEFAULT_SETTINGS.thread.promptCacheExpiryNotice
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { promptCacheExpiryNotice: v } })}
      />
    </>
  )
}

export function PromptCacheDropNotice({ label }: { label: string }) {
  const checked =
    useSettings().thread.promptCacheDropNotice ?? DEFAULT_SETTINGS.thread.promptCacheDropNotice
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { promptCacheDropNotice: v } })}
      />
    </>
  )
}

export function WebLinkPreviews({ label }: { label: string }) {
  const checked = useSettings().thread.webLinkPreviews ?? DEFAULT_SETTINGS.thread.webLinkPreviews
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { webLinkPreviews: v } })}
      />
    </>
  )
}

export function ThoughtExpandChoice({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useSettings().thread.thoughtExpand
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={label}
        value={value}
        options={THOUGHT_EXPAND_MODES.map((mode) => ({
          value: mode,
          label: t(`general.thoughtExpand.${mode}`),
        }))}
        onChange={(v) => apply({ thread: { thoughtExpand: v } })}
      />
    </>
  )
}

export function AutoExpandToolsChoice({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useSettings().thread.autoExpandTools
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={label}
        value={value}
        options={AUTO_EXPAND_TOOLS.map((mode) => ({
          value: mode,
          label: t(`general.autoExpandTools.${mode}`),
        }))}
        onChange={(v) => apply({ thread: { autoExpandTools: v } })}
      />
    </>
  )
}

export function AutoExpandDepthChoice({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const { autoExpandTools, autoExpandDepth } = useSettings().thread
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={label}
        value={autoExpandDepth}
        disabled={autoExpandTools === 'none'}
        options={AUTO_EXPAND_DEPTHS.map((depth) => ({
          value: depth,
          label: t(`general.autoExpandDepth.${depth}`),
        }))}
        onChange={(v) => apply({ thread: { autoExpandDepth: v } })}
      />
    </>
  )
}

export function AutoCollapseAfterTurn({ label }: { label: string }) {
  const checked =
    useSettings().thread.autoCollapseAfterTurn ?? DEFAULT_SETTINGS.thread.autoCollapseAfterTurn
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { autoCollapseAfterTurn: v } })}
      />
    </>
  )
}

export function OpenAtLogin({
  text,
  label,
  status,
  onRefresh,
}: {
  text: ReactNode
  label: string
  status: LoginItemStatus | null
  onRefresh: () => Promise<LoginItemStatus | null>
}) {
  const { useSettingsStore } = useHostScope()
  const saved = useSettings().general.openAtLogin
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  // Reflect the real operating-system state whenever it is readable.
  const checked = status?.available && status.enabled !== null ? status.enabled : saved
  const shownError = status?.error ?? error

  const toggle = async (next: boolean) => {
    setPending(true)
    setError(null)
    try {
      await useSettingsStore.getState().update({ general: { openAtLogin: next } })
      await onRefresh()
    } catch (e: unknown) {
      const refreshed = await onRefresh()
      setError(refreshed?.error ? null : errorMessage(e))
    } finally {
      setPending(false)
    }
  }

  return (
    <>
      <RowLine text={text}>
        <SettingSwitch
          label={label}
          checked={checked}
          disabled={!status?.available || pending}
          onChange={(v) => void toggle(v)}
        />
      </RowLine>
      {shownError && (
        <p role="alert" className="k-row-note k-error" data-wrap="">
          {shownError}
        </p>
      )}
    </>
  )
}

export function SendKey() {
  const { t } = useTranslation('settings')
  const value = useSettings().general.sendKey
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={t('general.sendKey.name')}
        value={value}
        options={[
          { value: 'enter', label: 'Enter' },
          {
            value: 'mod-enter',
            label: isMac ? `${formatShortcut('Mod')} Enter` : formatShortcut('Mod+Enter'),
          },
        ]}
        onChange={(v) => apply({ general: { sendKey: v } })}
      />
    </>
  )
}

export function RunningSend() {
  const { t } = useTranslation('settings')
  const value = useSettings().general.runningSend ?? DEFAULT_SETTINGS.general.runningSend
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={t('general.runningSend.name')}
        value={value}
        options={RUNNING_SENDS.map((mode) => ({
          value: mode,
          label: t(`general.runningSend.${mode}`),
        }))}
        onChange={(v) => apply({ general: { runningSend: v } })}
      />
    </>
  )
}

// ---- Appearance

type ColorMode = SettingsFile['appearance']['theme']

const COLOR_MODES: readonly ColorMode[] = ['system', 'light', 'dark']

/** The color mode selector in Settings > Appearance. */
export function ColorMode() {
  const { t } = useTranslation('settings')
  const value = useSettings().appearance.theme
  const [apply, error] = useApply()
  return (
    <span className="k-end">
      <ControlError error={error} />
      <Segmented
        label={t('appearance.colorMode.name')}
        value={value}
        options={COLOR_MODES.map((mode) => ({
          value: mode,
          label: t(`appearance.colorMode.${mode}`),
        }))}
        onChange={(v) => apply({ appearance: { theme: v } })}
      />
    </span>
  )
}

function StepButton({
  label,
  shortcut,
  disabled,
  onClick,
  children,
}: {
  label: string
  shortcut: string
  disabled: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <SetButton aria-label={label} disabled={disabled} onClick={onClick} icon={children} />
        }
      />
      <TooltipContent>
        {label}
        <Kbd>{formatShortcut(shortcut)}</Kbd>
      </TooltipContent>
    </Tooltip>
  )
}

export function Zoom() {
  const { t } = useTranslation('settings')
  const zoom = useSettings().appearance.zoom
  const [apply, error] = useApply()
  const step = (by: ZoomStep) => apply({ appearance: { zoom: stepZoom(zoom, by) } })
  return (
    <>
      <ControlError error={error} />
      <span role="group" aria-label={t('appearance.zoom.name')} className="k-end">
        <StepButton
          label={t('appearance.zoom.zoomOut')}
          shortcut="Mod+-"
          disabled={zoom === ZOOM_LEVELS[0]}
          onClick={() => step(-1)}
        >
          <Icon icon={MinusSignIcon} size={14} />
        </StepButton>
        <span aria-live="polite" className="k-zoom k-num">{`${Math.round(zoom * 100)}%`}</span>
        <StepButton
          label={t('appearance.zoom.zoomIn')}
          shortcut="Mod+="
          disabled={zoom === ZOOM_LEVELS[ZOOM_LEVELS.length - 1]}
          onClick={() => step(1)}
        >
          <Icon icon={PlusSignIcon} size={14} />
        </StepButton>
      </span>
      <SetButton
        variant="ghost"
        disabled={zoom === DEFAULT_SETTINGS.appearance.zoom}
        onClick={() => step(0)}
      >
        {t('appearance.zoom.reset')}
      </SetButton>
    </>
  )
}

/** The row draws its own line, then a paragraph of the thread at the chosen size under it. */
export function TextSize({ label }: { label: ReactNode }) {
  const { t } = useTranslation('settings')
  const value = useSettings().appearance.textSize
  const [apply, error] = useApply()
  return (
    <>
      <div className="ui-sg-row">
        {label}
        <ControlError error={error} />
        <Segmented
          label={t('appearance.textSize.name')}
          value={value}
          options={[
            { value: 'small', label: t('appearance.textSize.small') },
            { value: 'default', label: t('appearance.textSize.default') },
            { value: 'large', label: t('appearance.textSize.large') },
          ]}
          onChange={(v) => apply({ appearance: { textSize: v } })}
        />
      </div>
      <span aria-hidden className="k-preview-label">
        {t('appearance.textSize.previewLabel')}
      </span>
      {/* The thread's own prose rules, its inline code included. */}
      <p aria-hidden className="markdown k-inset text-prose">
        <Trans
          t={t}
          i18nKey="appearance.textSize.preview"
          components={{ code: <code data-streamdown="inline-code" /> }}
        />
      </p>
    </>
  )
}

/** The row draws its own line, then a short code snippet at the chosen size under it. */
export function CodeSize({ label }: { label: ReactNode }) {
  const { t } = useTranslation('settings')
  const value = useSettings().appearance.codeSize
  const [apply, error] = useApply()
  return (
    <>
      <div className="ui-sg-row">
        {label}
        <ControlError error={error} />
        <Segmented
          label={t('appearance.codeSize.name')}
          value={value}
          options={CODE_SIZES.map((size) => ({
            value: size,
            label: t(`appearance.codeSize.${size}`),
          }))}
          onChange={(v) => apply({ appearance: { codeSize: v } })}
        />
      </div>
      <span aria-hidden className="k-preview-label">
        {t('appearance.codeSize.previewLabel')}
      </span>
      <pre aria-hidden className="k-inset k-code-preview" data-testid="code-size-preview">
        <code>{t('appearance.codeSize.preview')}</code>
      </pre>
    </>
  )
}

export function ConversationWidth() {
  const { t } = useTranslation('settings')
  const value = useSettings().appearance.conversationWidth
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={t('appearance.conversationWidth.name')}
        value={value}
        options={[
          { value: 'standard', label: t('appearance.conversationWidth.standard') },
          { value: 'wide', label: t('appearance.conversationWidth.wide') },
        ]}
        onChange={(v) => apply({ appearance: { conversationWidth: v } })}
      />
    </>
  )
}

export function CodeBlockWrap({ label }: { label: string }) {
  const checked = useSettings().appearance.codeBlockWrap
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { codeBlockWrap: v } })}
      />
    </>
  )
}

export function CodeBlockExpand({ label }: { label: string }) {
  const checked = useSettings().appearance.codeBlockExpand
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { codeBlockExpand: v } })}
      />
    </>
  )
}

export function BoardPlacement() {
  const { t } = useTranslation('settings')
  const value = useViewStore((s) => s.boardPlacement)
  return (
    <Segmented
      label={t('conversation.boardPlacement.name')}
      value={value}
      options={[
        { value: 'floating', label: t('conversation.boardPlacement.floating') },
        { value: 'side', label: t('conversation.boardPlacement.side') },
      ]}
      onChange={(v) => moveBoardPlacement(v)}
    />
  )
}

export function AutoHideFloatingBoard({ label, disabled }: { label: string; disabled?: boolean }) {
  const checked =
    useSettings().thread.autoHideFloatingBoard ?? DEFAULT_SETTINGS.thread.autoHideFloatingBoard
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        disabled={disabled}
        onChange={(v) => apply({ thread: { autoHideFloatingBoard: v } })}
      />
    </>
  )
}

export function NewSessionBoard() {
  const { t } = useTranslation('settings')
  const value = useViewStore((s) => s.newSessionBoardMode)
  return (
    <Segmented
      label={t('conversation.newSessionBoard.name')}
      value={value}
      options={[
        { value: 'off', label: t('conversation.newSessionBoard.off') },
        { value: 'wide', label: t('conversation.newSessionBoard.wide') },
        { value: 'last', label: t('conversation.newSessionBoard.last') },
      ]}
      onChange={(v) => setNewSessionBoardMode(v)}
    />
  )
}

export function GuidedQuestions({ label }: { label: string }) {
  const checked = useSettings().thread.guidedQuestions ?? DEFAULT_SETTINGS.thread.guidedQuestions
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { guidedQuestions: v } })}
      />
    </>
  )
}

export function RestorePromptOnCancel({ label }: { label: string }) {
  const checked =
    useSettings().thread.restorePromptOnCancel ?? DEFAULT_SETTINGS.thread.restorePromptOnCancel
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ thread: { restorePromptOnCancel: v } })}
      />
    </>
  )
}

export function RestoreAttachmentsOnCancel({
  label,
  disabled,
}: {
  label: string
  disabled?: boolean
}) {
  const checked =
    useSettings().thread.restoreAttachmentsOnCancel ??
    DEFAULT_SETTINGS.thread.restoreAttachmentsOnCancel
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        disabled={disabled}
        onChange={(v) => apply({ thread: { restoreAttachmentsOnCancel: v } })}
      />
    </>
  )
}

export function ReduceMotion() {
  const { t } = useTranslation('settings')
  const value = useSettings().appearance.reduceMotion
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented
        label={t('appearance.reduceMotion.name')}
        value={value}
        options={[
          { value: 'system', label: t('appearance.reduceMotion.system') },
          { value: 'always', label: t('appearance.reduceMotion.always') },
        ]}
        onChange={(v) => apply({ appearance: { reduceMotion: v } })}
      />
    </>
  )
}

export function AlwaysOnTop({ label }: { label: string }) {
  const checked = useSettings().appearance.alwaysOnTop
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { alwaysOnTop: v } })}
      />
    </>
  )
}

export function SidebarHover({ label }: { label: string }) {
  const checked = useSettings().appearance.sidebarHover
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { sidebarHover: v } })}
      />
    </>
  )
}

export function SidebarAutoFollow({ label }: { label: string }) {
  const checked = useSettings().appearance.sidebarAutoFollow
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { sidebarAutoFollow: v } })}
      />
    </>
  )
}

export function SidebarActivityTime({ label }: { label: string }) {
  const checked = useSettings().appearance.sidebarActivityTime
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { sidebarActivityTime: v } })}
      />
    </>
  )
}

export function CloseSidePanelWithLastTab({ label }: { label: string }) {
  const checked = useSettings().appearance.closeSidePanelWithLastTab
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ appearance: { closeSidePanelWithLastTab: v } })}
      />
    </>
  )
}

export function SidebarPins({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useSettings().appearance.sidebarPins
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented<SidebarPinsMode>
        label={label}
        size="md"
        value={value}
        options={SIDEBAR_PINS_MODES.map((mode) => ({
          value: mode,
          label: t(`appearance.sidebarPins.${mode}`),
        }))}
        onChange={(next) => apply({ appearance: { sidebarPins: next } })}
      />
    </>
  )
}

export function SidebarBots({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useSettings().appearance.sidebarBots
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented<SidebarBotsMode>
        label={label}
        size="md"
        value={value}
        options={SIDEBAR_BOTS_MODES.map((mode) => ({
          value: mode,
          label: t(`appearance.sidebarBots.${mode}`),
        }))}
        onChange={(next) => apply({ appearance: { sidebarBots: next } })}
      />
    </>
  )
}

// ---- Terminal

export function ShellPicker() {
  const { t } = useTranslation('settings')
  const { api } = useHostScope()
  const hostIsWindows = useHostPlatform() === 'win32'
  const shellPath = useSettings().terminal.shellPath
  const [apply, error] = useApply()
  const [pickError, setPickError] = useState<string | null>(null)
  const choose = async () => {
    setPickError(null)
    try {
      await api.dialogs.chooseShell()
    } catch (e) {
      setPickError(errorMessage(e))
    }
  }
  // A program's name is mono; "Login shell" is a label and stays in the interface font.
  const isProgram = !!shellPath || hostIsWindows
  const program = hostIsWindows ? 'PowerShell' : t('terminal.shell.loginShell')
  return (
    <>
      <ControlError error={error ?? pickError} />
      <span title={shellPath ?? undefined} className={isProgram ? 'k-value k-mono' : 'k-value'}>
        {shellPath ?? program}
      </span>
      <SetButton onClick={() => void choose()}>{t('terminal.shell.choose')}</SetButton>
      {shellPath && (
        <SetButton variant="ghost" onClick={() => apply({ terminal: { shellPath: null } })}>
          {t('terminal.shell.reset')}
        </SetButton>
      )}
    </>
  )
}

export function FontSize({ label }: { label: ReactNode }) {
  const { t } = useTranslation('settings')
  const { fontSize: value, fontFamily } = useSettings().terminal
  const [apply, error] = useApply()
  return (
    <>
      <div className="ui-sg-row">
        {label}
        <ControlError error={error} />
        <Segmented
          label={t('terminal.fontSize.name')}
          value={value}
          options={[
            { value: 12, label: '12' },
            { value: 13, label: '13' },
            { value: 14, label: '14' },
          ]}
          onChange={(v) => apply({ terminal: { fontSize: v } })}
        />
      </div>
      <div
        aria-hidden
        className="k-term"
        style={{
          fontSize: value,
          fontFamily: fontFamily ? terminalFontStack(fontFamily, 'var(--code-face)') : undefined,
        }}
      >
        <div>
          <span className="k-term__path">~/code/kettu</span>{' '}
          <span className="k-term__branch">main</span> $ pnpm vitest run src/usage
        </div>
        <div>
          <span className="k-term__ok">{'\u2713'}</span> 29 passed{' '}
          <span className="k-term__faint">(1.18s)</span>
        </div>
        {/* Powerline branch, folder and code icons: boxes show when the face lacks them. */}
        {fontFamily && <div className="k-term__faint">{'\ue0a0 \uf07b \uf121'}</div>}
      </div>
    </>
  )
}

export function TerminalCtrlCopyPaste({ label }: { label: string }) {
  const checked = useSettings().terminal.ctrlCopyPaste ?? DEFAULT_SETTINGS.terminal.ctrlCopyPaste
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ terminal: { ctrlCopyPaste: v } })}
      />
    </>
  )
}

// ---- Git

function ToolsPending() {
  const { t } = useTranslation()
  const { useGitStore, loadGitTools } = useHostScope()
  const error = useGitStore((s) => s.toolsError)
  if (!error) return <LoadingDots className="size-3" />
  return (
    <>
      <ControlError error={error} />
      <SetButton onClick={() => void loadGitTools()}>{t('actions.retry')}</SetButton>
    </>
  )
}

export function GitTool() {
  const { t } = useTranslation('settings')
  const { useGitStore } = useHostScope()
  const tools = useGitStore((s) => s.tools)
  if (!tools) return <ToolsPending />
  const { found, version } = tools.git
  if (!found) return <Pill>{t('git.git.notFound')}</Pill>
  return (
    <>
      {version && (
        <span className="k-mono k-muted" data-selectable="">
          {version}
        </span>
      )}
      <Pill tone="success">{t('git.git.found')}</Pill>
    </>
  )
}

// i18next fills a value with this, so the sentence can be split where the value goes, to mark it up.
const SLOT = '\uE001'

export function GhTool() {
  const { t } = useTranslation('settings')
  const { useGitStore } = useHostScope()
  const tools = useGitStore((s) => s.tools)
  if (!tools) return <ToolsPending />
  const { gh } = tools
  if (gh.state === 'not-installed') {
    return (
      <a href="https://cli.github.com" target="_blank" rel="noreferrer" className="k-link">
        {t('git.gh.install')}
      </a>
    )
  }
  if (gh.state === 'signed-out') {
    return (
      <>
        <code className="k-code">gh auth login</code>
        <CopyAction text="gh auth login" label={t('git.gh.copyCommand')} />
        <Pill tone="warning">{t('git.gh.signedOut')}</Pill>
      </>
    )
  }
  const [before = '', after = ''] = gh.account
    ? t('git.gh.signedInAs', { account: SLOT }).split(SLOT)
    : [t('git.gh.signedIn')]
  return (
    <>
      <span className="k-value" title={gh.version ? `gh ${gh.version}` : undefined}>
        {before}
        {gh.account && <Masked>{gh.account}</Masked>}
        {after}
      </span>
      <Pill tone="success">{t('git.gh.ready')}</Pill>
    </>
  )
}

export function BackgroundFetch() {
  const { t } = useTranslation('settings')
  const checked = useSettings().git.backgroundFetch
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={t('git.fetch.name')}
        checked={checked}
        onChange={(v) => apply({ git: { backgroundFetch: v } })}
      />
    </>
  )
}

/** Default workspace policy for new project sessions on this host. */
export function NewSessionWorkspaceChoice() {
  const { t } = useTranslation('settings')
  const value = normalizeNewSessionWorkspace(useSettings().git.newSessionWorkspace)
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSelect
        label={t('git.newSessionWorkspace.name')}
        value={value}
        options={NEW_SESSION_WORKSPACES.map((mode) => ({
          value: mode,
          label: t(`git.newSessionWorkspace.${mode}`),
          hint: t(`git.newSessionWorkspace.${mode}Hint`),
        }))}
        onChange={(v) => apply({ git: { newSessionWorkspace: v } })}
      />
    </>
  )
}

/**
 * Where the host puts new worktrees: next to each project, or a folder chosen on that host, with
 * this computer's folder dialog or, for another host or the web client, the host's path picker.
 */
export function WorktreeLocation() {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const other = useOtherHost(hostId)
  const targetPlatform = useHostPlatform()
  const root = useSettings().git.worktreeRoot
  const [apply, error] = useApply()
  const [pickError, setPickError] = useState<string | null>(null)
  const choose = async () => {
    setPickError(null)
    try {
      let path: string | null
      if (hostId === null && !isWeb) path = await window.kettu.dialogs.openProject()
      else {
        path = await askHostPath({
          purpose: 'worktreeRoot',
          initial: root ?? homeStart(targetPlatform),
          ...(hostId === null
            ? {}
            : { on: { hostId, name: other?.name ?? '', platform: targetPlatform } }),
        })
      }
      if (path) apply({ git: { worktreeRoot: path } })
    } catch (e) {
      setPickError(errorMessage(e))
    }
  }
  return (
    <>
      <ControlError error={error ?? pickError} />
      <span title={root ?? undefined} className={root ? 'k-value k-mono' : 'k-value'}>
        {root ?? t('git.worktreeRoot.nextToProject')}
      </span>
      <SetButton onClick={() => void choose()}>{t('git.worktreeRoot.choose')}</SetButton>
      {root && (
        <SetButton variant="ghost" onClick={() => apply({ git: { worktreeRoot: null } })}>
          {t('git.worktreeRoot.reset')}
        </SetButton>
      )}
    </>
  )
}

/** Default consecutive PR AutoFix failure threshold before halting. */
export function AutoFixMaxFailures() {
  const { t } = useTranslation('settings')
  const value = useSettings().git.autoFixMaxFailures
  const [apply, error] = useApply()
  const shown = String(value)
  const { draft, inputProps } = useBlurCommitDraft({
    value: shown,
    onCommit: (currentDraft) => {
      const resolved = resolveAutoFixMaxFailuresCommit(currentDraft, value)
      if (resolved.changed) apply({ git: { autoFixMaxFailures: resolved.value } })
      return resolved.outcome
    },
  })
  const invalid = draft !== null && draft.trim() !== '' && parseAutoFixMaxFailures(draft) === null

  return (
    <>
      <ControlError
        error={
          invalid
            ? t('git.autoFixMaxFailures.invalid', {
                min: AUTOFIX_FAILURES_MIN,
                max: AUTOFIX_FAILURES_MAX,
              })
            : error
        }
      />
      <SetInput
        aria-label={t('git.autoFixMaxFailures.name')}
        aria-invalid={invalid || undefined}
        inputMode="numeric"
        maxLength={2}
        spellCheck={false}
        autoComplete="off"
        className="k-input--short"
        {...inputProps}
      />
    </>
  )
}

// ---- Notifications

export function NotificationSwitch({
  field,
  label,
}: {
  field: NotificationToggleKey
  label: string
}) {
  const checked = useSettings().notifications[field]
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ notifications: { [field]: v } })}
      />
    </>
  )
}

// i18next fills {{command}} with this, so the command can be set in mono around it.
const COMMAND_MARK = '\uE000'

export function NotificationPreview() {
  const { t } = useTranslation('settings')
  const [before = '', after = ''] = t('notifications.previewBody', {
    command: COMMAND_MARK,
  }).split(COMMAND_MARK)
  return (
    <div className="k-notify">
      <div aria-hidden className="k-notify__mock">
        <BrandIcon size={32} />
        <div className="k-notify__text">
          <span className="k-notify__top">
            <b>{t('notifications.previewTitle')}</b>
            <small>{t('notifications.previewTime')}</small>
          </span>
          <small>
            {before}
            pnpm vitest run src/usage
            {after}
          </small>
        </div>
      </div>
      <TestNotification />
    </div>
  )
}

// How long the test button shows that the notification went out.
const SENT_MS = 2000

/** In a browser: why it shows no notifications, if so, and whether a closed page gets them. */
export function WebNotificationsNote() {
  const { t } = useTranslation('web')
  const push = pushProblem()
  // Safari on iPhone and iPad has no notifications in a tab at all, which is no matter of https.
  const problem = push === 'home-screen' ? null : notificationsProblem(browserNotifications())
  const chrome = browserDevice(navigator.userAgent).browser === 'Chrome'
  return (
    <>
      {problem && <GroupNote>{t(`notifications.${problem}`)}</GroupNote>}
      {push === 'home-screen' && <GroupNote>{t('notifications.homeScreen')}</GroupNote>}
      {push === 'unsupported' && <GroupNote>{t('notifications.openOnly')}</GroupNote>}
      {push === null && <GroupNote>{t('notifications.closed')}</GroupNote>}
      {push === null && chrome && <GroupNote>{t('notifications.chinaChrome')}</GroupNote>}
    </>
  )
}

export function TestNotification() {
  const { t } = useTranslation(['settings', 'web'])
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [unsupported, setUnsupported] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  // A browser says why: the page is on plain http, or its notifications are blocked.
  const unsupportedText = (): string => {
    const problem = isWeb ? notificationsProblem(browserNotifications()) : null
    return problem ? t(`web:notifications.${problem}`) : t('notifications.testUnsupported')
  }
  const run = async () => {
    setBusy(true)
    setSent(false)
    setUnsupported(false)
    setError(null)
    try {
      const shown = await window.kettu.notifications.test()
      setUnsupported(!shown)
      if (shown) {
        setSent(true)
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setSent(false), SENT_MS)
      }
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      {unsupported && (
        <span role="status" className="k-error k-muted">
          {unsupportedText()}
        </span>
      )}
      <span role="status" className="sr-only">
        {sent ? t('notifications.sent') : ''}
      </span>
      <ControlError error={error} />
      <SetButton
        loading={busy}
        title={unsupported ? unsupportedText() : undefined}
        icon={sent ? <Icon icon={Tick02Icon} size={14} /> : undefined}
        onClick={() => void run()}
      >
        {t('notifications.test')}
      </SetButton>
    </>
  )
}

// ---- Advanced

const isComposing = (event: KeyboardEvent<HTMLInputElement>): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

export function Proxy({ label }: { label: ReactNode }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const showBrowserToggle = !isWeb && hostId === null
  const settings = useSettings()
  const proxy = settings.proxy
  const browserProxy = settings.browser?.proxy ?? DEFAULT_BROWSER_PROXY
  const browserLinkage = advancedProxyBrowserLinkage(browserProxy)
  const openBrowserProxy = () => openSettingsRow('browser', null, 'proxy')
  const [apply, error] = useApply()
  const [prevProxy, setPrevProxy] = useState(proxy)
  const [url, setUrl] = useState(proxy.mode === 'custom' ? proxy.url : '')
  const [noProxy, setNoProxy] = useState(proxy.mode === 'custom' ? proxy.noProxy : '')
  const [applyToBrowser, setApplyToBrowser] = useState(appliesCustomProxyToBrowser(proxy))
  const [urlIssue, setUrlIssue] = useState<CustomProxyUrlIssue | null>(() =>
    proxy.mode === 'custom' ? checkCustomProxyUrl(proxy.url) : null,
  )
  // Custom shows its fields before any URL is saved; the setting changes once a valid URL is in.
  const [choosing, setChoosing] = useState(false)
  if (proxy !== prevProxy) {
    setPrevProxy(proxy)
    if (proxy.mode === 'custom') {
      setUrl(proxy.url)
      setNoProxy(proxy.noProxy)
      setApplyToBrowser(appliesCustomProxyToBrowser(proxy))
      setUrlIssue(checkCustomProxyUrl(proxy.url))
    } else {
      setChoosing(false)
      setApplyToBrowser(false)
      setUrlIssue(null)
    }
  }
  const custom = proxy.mode === 'custom' || choosing
  const inUse = proxy.mode === 'custom'
  const urlInput = useRef<HTMLInputElement>(null)
  const noteId = useId()

  const save = (nextApplyToBrowser = applyToBrowser): boolean => {
    const trimmed = url.trim()
    const issue = checkCustomProxyUrl(trimmed)
    if (issue) {
      setUrlIssue(issue)
      return false
    }
    setUrlIssue(null)
    const trimmedNoProxy = noProxy.trim()
    const currentBrowser = appliesCustomProxyToBrowser(proxy)
    if (
      proxy.mode === 'custom' &&
      proxy.url === trimmed &&
      proxy.noProxy === trimmedNoProxy &&
      currentBrowser === nextApplyToBrowser
    ) {
      return true
    }
    apply({
      proxy: {
        mode: 'custom',
        url: trimmed,
        noProxy: trimmedNoProxy,
        ...(nextApplyToBrowser ? { applyToBrowser: true } : {}),
      },
    })
    return true
  }

  const toggleBrowser = (checked: boolean) => {
    setApplyToBrowser(checked)
    if (url.trim() || proxy.mode === 'custom') {
      save(checked)
    }
  }

  const choose = (mode: 'environment' | 'custom') => {
    if (mode === 'environment') {
      setChoosing(false)
      setUrlIssue(null)
      setApplyToBrowser(false)
      if (proxy.mode !== 'environment') apply({ proxy: { mode: 'environment' } })
    } else if (url.trim()) {
      if (!save()) setChoosing(true)
    } else {
      setChoosing(true)
      requestAnimationFrame(() => urlInput.current?.focus())
    }
  }
  const liveIssue =
    urlIssue ??
    (custom && checkCustomProxyUrl(url) === 'socks-credentials' ? 'socks-credentials' : null)
  const invalid = liveIssue !== null
  const note =
    liveIssue === 'socks-credentials'
      ? 'advanced.proxy.socksCredentials'
      : liveIssue === 'invalid'
        ? 'advanced.proxy.invalid'
        : inUse
          ? null
          : 'advanced.proxy.environmentNote'
  return (
    <>
      <BlockLine text={label}>
        <ControlError error={error} />
        <Segmented
          label={t('advanced.proxy.name')}
          value={custom ? 'custom' : 'environment'}
          options={[
            { value: 'environment', label: t('advanced.proxy.useEnvironment') },
            { value: 'custom', label: t('advanced.proxy.custom') },
          ]}
          onChange={choose}
        />
      </BlockLine>
      {custom && (
        <div className="k-subrows ui-ss-rise">
          <label className="k-subrow">
            <span className="ui-sg-label">
              <b>{t('advanced.proxy.url')}</b>
            </span>
            <SetInput
              ref={urlInput}
              value={url}
              placeholder="http://proxy.example.com:8080"
              spellCheck={false}
              aria-invalid={invalid || undefined}
              aria-describedby={note ? noteId : undefined}
              onChange={(e) => {
                const next = e.target.value
                setUrl(next)
                const nextIssue = checkCustomProxyUrl(next)
                if (nextIssue === 'socks-credentials') setUrlIssue('socks-credentials')
                else if (urlIssue) setUrlIssue(null)
              }}
              onBlur={() => (url.trim() || proxy.mode === 'custom') && save()}
              onKeyDown={(e) => e.key === 'Enter' && !isComposing(e) && save()}
              className="k-input--wide"
            />
          </label>
          <label className="k-subrow">
            <span className="ui-sg-label">
              <b>{t('advanced.proxy.noProxyFor')}</b>
            </span>
            <SetInput
              value={noProxy}
              placeholder="localhost, 127.0.0.1, .internal"
              spellCheck={false}
              onChange={(e) => setNoProxy(e.target.value)}
              onBlur={() => url.trim() && save()}
              onKeyDown={(e) => e.key === 'Enter' && !isComposing(e) && save()}
              className="k-input--wide"
            />
          </label>
          {showBrowserToggle && (
            <div className="k-subrow">
              <span className="ui-sg-label">
                <b>{t('advanced.proxy.applyToBrowser.name')}</b>
                <small>
                  {browserLinkage.kind === 'overridden-direct' ? (
                    <Trans
                      ns="settings"
                      i18nKey="advanced.proxy.applyToBrowser.overriddenDirect"
                      components={{
                        link: (
                          <button type="button" onClick={openBrowserProxy} className="k-link" />
                        ),
                      }}
                    />
                  ) : browserLinkage.kind === 'overridden-custom' ? (
                    <Trans
                      ns="settings"
                      i18nKey="advanced.proxy.applyToBrowser.overriddenCustom"
                      values={{ url: browserLinkage.redactedUrl }}
                      components={{
                        link: (
                          <button type="button" onClick={openBrowserProxy} className="k-link" />
                        ),
                      }}
                    />
                  ) : (
                    <Trans
                      ns="settings"
                      i18nKey="advanced.proxy.applyToBrowser.description"
                      components={{
                        link: (
                          <button type="button" onClick={openBrowserProxy} className="k-link" />
                        ),
                      }}
                    />
                  )}
                </small>
              </span>
              <SettingSwitch
                label={t('advanced.proxy.applyToBrowser.name')}
                checked={applyToBrowser}
                onChange={toggleBrowser}
              />
            </div>
          )}
          <ProxyTestRow
            url={url}
            disabled={!url.trim() || invalid}
            resetKey={`custom:${url.trim()}`}
          />
          {/* Mounted while the fields show, so a screen reader hears each change of its text. */}
          <p id={noteId} role="status" className="k-subnote" data-invalid={invalid || undefined}>
            {note && t(note)}
          </p>
        </div>
      )}
      {!custom && showBrowserToggle && (
        <p className="k-block-note">
          {browserLinkage.kind === 'overridden-direct' ? (
            <Trans
              ns="settings"
              i18nKey="advanced.proxy.browserOverriddenDirectNote"
              components={{
                link: <button type="button" onClick={openBrowserProxy} className="k-link" />,
              }}
            />
          ) : browserLinkage.kind === 'overridden-custom' ? (
            <Trans
              ns="settings"
              i18nKey="advanced.proxy.browserOverriddenCustomNote"
              values={{ url: browserLinkage.redactedUrl }}
              components={{
                link: <button type="button" onClick={openBrowserProxy} className="k-link" />,
              }}
            />
          ) : (
            <Trans
              ns="settings"
              i18nKey="advanced.proxy.browserFollowNote"
              components={{
                link: <button type="button" onClick={openBrowserProxy} className="k-link" />,
              }}
            />
          )}
        </p>
      )}
      {!custom && (
        <div className="k-subrows">
          <ProxyTestRow resetKey="environment" />
        </div>
      )}
    </>
  )
}

/** Opens the report dialog for the host the sections show. */
export function ReportProblem() {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  return (
    <SetButton onClick={() => void openReport({ hostId })}>{t('advanced.report.open')}</SetButton>
  )
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** Starts or stops recording steps to reproduce on the shown host. */
export function RecordSteps() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const recording = scope.useDiagnosticsStore((s) => s.status?.recording ?? null)
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!recording) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [recording])
  const toggle = () => {
    setError(null)
    setBusy(true)
    if (recording) {
      scope.api.diagnostics
        .stopRecording()
        .then(
          (result) => {
            if (scope.hostId !== null && result.span) {
              void openReport({
                hostId: scope.hostId,
                origin: 'recording',
                range: { kind: 'span', ...result.span },
                extras: ['verbose'],
              })
            }
          },
          (e: unknown) => setError(errorMessage(e)),
        )
        .finally(() => setBusy(false))
      return
    }
    setNow(Date.now())
    scope.api.diagnostics
      .startRecording()
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false))
  }
  return (
    <>
      <ControlError error={error} />
      {recording && (
        <span className="k-value k-num">{formatElapsed(now - recording.startedAt)}</span>
      )}
      <SetButton loading={busy} onClick={toggle}>
        {t(recording ? 'advanced.record.stop' : 'advanced.record.start')}
      </SetButton>
    </>
  )
}

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

export function LogsFolderActions() {
  const { t } = useTranslation('settings')
  const path = useAppInfo()?.logsPath
  if (!path) return null
  return (
    <>
      <RevealButton path={path} />
      <CopyButton text={path} label={t('advanced.dataFolder.copy')} />
    </>
  )
}

/** Copies `text` from a labelled row button; its icon turns into a check for a moment. */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <SetButton
      icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }}
    >
      {label}
    </SetButton>
  )
}

export function DetailedRecords({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const diagnostics = scope.useDiagnosticsStore((s) => s.status)
  const until = useSettings().diagnostics.verboseUntil
  const [apply, error] = useApply()
  const [now, setNow] = useState(() => Date.now())
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const on = until !== null && until > now
  const canClearVerbose = diagnostics?.canClearVerbose ?? (!isWeb && scope.hostId === null)
  useEffect(() => {
    if (!on) return
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [on])
  const remove = () => {
    setDeleteError(null)
    scope.api.diagnostics.clearVerbose().then(
      () => toast(t('advanced.detailedRecords.deleted')),
      (e: unknown) => setDeleteError(errorMessage(e)),
    )
  }
  return (
    <>
      <ControlError error={error ?? deleteError} />
      {on ? (
        <span className="k-value k-num">
          {t('advanced.detailedRecords.left', { count: Math.ceil((until - now) / HOUR_MS) })}
        </span>
      ) : (
        canClearVerbose && (
          <SetButton variant="ghost" onClick={remove}>
            {t('advanced.detailedRecords.delete')}
          </SetButton>
        )
      )}
      <SettingSwitch
        label={label}
        checked={on}
        onChange={(value) => {
          const at = Date.now()
          setNow(at)
          apply({ diagnostics: { verboseUntil: value ? at + DAY_MS : null } })
        }}
      />
    </>
  )
}

/**
 * 无项目（Scratch）会话默认根目录设置：支持本机原生目录选择、远程路径弹窗及一键恢复默认，
 * 仅影响后续新建的无项目会话，校验失败时在行下展示完整报错信息。
 */
export function ScratchRootLocation({ text }: { text: ReactNode }) {
  const { t } = useTranslation('settings')
  const { hostId, useSettingsStore: useScopedSettings } = useHostScope()
  const other = useOtherHost(hostId)
  const targetPlatform = useHostPlatform()
  const root = useSettings().general.scratchRoot
  const userDataPath = useAppInfo()?.userDataPath
  const [apply, error] = useApply()
  const [pickError, setPickError] = useState<string | null>(null)
  const defaultHint = userDataPath
    ? `${userDataPath}${targetPlatform === 'win32' ? '\\' : '/'}scratch`
    : undefined

  const choose = async () => {
    setPickError(null)
    try {
      if (hostId === null && !isWeb) {
        const chosen = await window.kettu.dialogs.chooseScratchRoot(root ?? null)
        if (chosen) apply({ general: { scratchRoot: chosen } })
      } else {
        await askHostPath({
          purpose: 'scratchRoot',
          initial: root ?? homeStart(targetPlatform),
          ...(hostId === null
            ? {}
            : { on: { hostId, name: other?.name ?? '', platform: targetPlatform } }),
          commit: async (chosen) => {
            await useScopedSettings.getState().update({ general: { scratchRoot: chosen } })
          },
        })
      }
    } catch (e) {
      setPickError(errorMessage(e))
    }
  }

  const reset = () => {
    setPickError(null)
    apply({ general: { scratchRoot: null, scratchSessionSubdirs: true } })
  }

  const shownError = error ?? pickError

  return (
    <>
      <RowLine text={text}>
        <span
          title={root ?? defaultHint}
          data-selectable={root ? '' : undefined}
          className={root ? 'k-value k-mono' : 'k-value'}
        >
          {root ?? t('advanced.scratchRoot.default')}
        </span>
        <SetButton onClick={() => void choose()}>{t('advanced.scratchRoot.choose')}</SetButton>
        {root && (
          <SetButton variant="ghost" onClick={reset}>
            {t('advanced.scratchRoot.reset')}
          </SetButton>
        )}
      </RowLine>
      {shownError && (
        <p role="alert" className="k-row-note k-error" data-wrap="">
          {shownError}
        </p>
      )}
    </>
  )
}

/**
 * Toggle for whether new no-project sessions under a custom scratch root create isolated
 * `scratch-*` subfolders or share the selected folder directly.
 */
export function ScratchSessionSubdirs({ text }: { text: ReactNode }) {
  const { t } = useTranslation('settings')
  const enabled = useSettings().general.scratchSessionSubdirs
  const [apply, error] = useApply()

  return (
    <>
      <RowLine text={text}>
        <SettingSwitch
          label={t('advanced.scratchSessionSubdirs.name')}
          checked={enabled}
          onChange={(value) => apply({ general: { scratchSessionSubdirs: value } })}
        />
      </RowLine>
      {!enabled && (
        <p role="note" className="k-row-note" data-wrap="">
          {t('advanced.scratchSessionSubdirs.directWarning')}
        </p>
      )}
      {error && (
        <p role="alert" className="k-row-note k-error" data-wrap="">
          {error}
        </p>
      )}
    </>
  )
}

/** The data folder's line: the folder itself, in mono. */
export function DataFolderText() {
  const path = useAppInfo()?.userDataPath
  return path ? (
    <span title={path} data-selectable="" className="k-mono k-rtl">
      {'\u200E'}
      {path}
      {'\u200E'}
    </span>
  ) : (
    <Skel width={192} />
  )
}

export function DataFolderActions() {
  const { t } = useTranslation('settings')
  const path = useAppInfo()?.userDataPath
  if (!path) return null
  return (
    <>
      <RevealButton path={path} />
      <CopyAction text={path} label={t('advanced.dataFolder.copy')} />
    </>
  )
}

export function ClearBrowsingData() {
  const { t } = useTranslation(['settings', 'common'])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const clear = async () => {
    setBusy(true)
    setError(null)
    try {
      await window.kettu.browser.clearData()
      // The brought sites went with the cookies.
      loadBrought()
      toast(t('browser.clearData.cleared'))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <ControlError error={error} />
      <SetButton loading={busy} onClick={() => setOpen(true)}>
        {t('browser.clearData.button')}
      </SetButton>
      <AlertDialog protected surface="confirm" open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('browser.clearData.dialogTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('browser.clearData.dialogDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                void clear()
                setOpen(false)
              }}
            >
              {t('browser.clearData.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** A site in Always allowed: its address, the projects that allow it, and Remove. */
export function AllowedSiteRow({ site, onRemove }: { site: AllowedSite; onRemove: () => void }) {
  const { t } = useTranslation('settings')
  const projects = useProjectsStore((s) => s.projects)
  const names = site.projects.map(
    (path) => findProjectForPath(projects, path)?.name ?? basename(path),
  )
  const removing = site.removing
  return (
    <div className="ui-sg-row">
      <Thing mark={<Icon icon={Globe02Icon} size={20} />} name={originLabel(site.origin)}>
        <ItemLine>{t('browser.allowedSites.in', { projects: names.join(', ') })}</ItemLine>
      </Thing>
      <SetButton loading={removing} onClick={onRemove}>
        {t('browser.allowedSites.remove')}
      </SetButton>
    </div>
  )
}

/** In place of the sites while they are read, when reading them failed, or when there are none. */
export function AllowedSitesState({
  loading,
  error,
  onRetry,
}: {
  loading: boolean
  error?: string | null
  onRetry?: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  if (error) {
    return (
      <Notice
        variant="error"
        className="k-notice--row"
        title={t('browser.allowedSites.readFailed')}
        action={
          onRetry && (
            <SetButton icon={<Icon icon={RefreshIcon} size={14} />} onClick={onRetry}>
              {t('common:actions.retry')}
            </SetButton>
          )
        }
      >
        <span className="k-mono" data-selectable="">
          {error}
        </span>
      </Notice>
    )
  }
  if (loading) {
    return <PendingItemRow nameWidth={160} detailWidth={128} />
  }
  return <p className="ui-ss-empty">{t('browser.allowedSites.empty')}</p>
}

/** The sites the "Open link?" dialog was told to always open in one place, and where. */
export function RememberedSitesList({ label }: { label: ReactNode }) {
  const { t } = useTranslation('settings')
  const { useSettingsStore } = useHostScope()
  const sites = useSettings().thread.alwaysOpenIn
  const browser = useDefaultBrowser()
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(loadSiteIcons, [])

  const remove = async (site: string) => {
    setBusy(site)
    setError(null)
    try {
      const { settings, update } = useSettingsStore.getState()
      await update({ thread: { alwaysOpenIn: forgetSite(settings.thread.alwaysOpenIn, site) } })
      toast(t('browser.rememberedSites.removed', { site }))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }

  const entries = Object.entries(sites)
  return (
    <>
      <BlockLine text={label}>
        <ControlError error={error} />
      </BlockLine>
      {entries.length === 0 && <p className="k-muted">{t('browser.rememberedSites.empty')}</p>}
      {entries.length > 0 && (
        <div className="k-inset k-list">
          {entries.map(([site, destination]) => (
            <div key={site} className="k-list__row">
              <span className="k-list__name">{site}</span>
              <span className="k-muted">
                {destination === 'session'
                  ? t('browser.openLinksIn.session')
                  : (browser.name ?? t('browser.openLinksIn.defaultBrowser'))}
              </span>
              <SetButton
                variant="ghost"
                loading={busy === site}
                disabled={busy !== null && busy !== site}
                onClick={() => void remove(site)}
              >
                {t('browser.rememberedSites.remove')}
              </SetButton>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

export function RemoveAll() {
  const { t } = useTranslation(['settings', 'common'])
  const { hostId, request } = useHostScope()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastOpenCount, setLastOpenCount] = useState(0)
  const archivedStats = useArchivedStatsStore((s) => s.byHost[archivedHostKey(hostId)] ?? null)
  const archivedTotal = archivedStats?.total ?? 0
  const hasAny = useSessionsStore((s) => {
    if (archivedTotal > 0) return true
    for (const summary of Object.values(s.byId)) {
      if (hostOfSession(summary) !== hostId) continue
      if (archivedStats !== null && sessionArchived(s.byId, summary.id)) continue
      return true
    }
    return false
  })
  const liveOpenCount = useSessionsStore((s) => {
    if (!open) return null
    let total = 0
    for (const summary of Object.values(s.byId)) {
      if (hostOfSession(summary) !== hostId) continue
      if (archivedStats !== null && sessionArchived(s.byId, summary.id)) continue
      total += 1
    }
    return total + archivedTotal
  })
  if (open && liveOpenCount !== null && liveOpenCount !== lastOpenCount) {
    setLastOpenCount(liveOpenCount)
  }
  const dialogCount = liveOpenCount ?? lastOpenCount
  useEffect(() => {
    void refreshArchivedStats(hostId)
  }, [hostId, open])
  const remove = async () => {
    setBusy(true)
    setError(null)
    try {
      await request('sessions.removeAll', undefined)
      await refreshHostSessions(hostId, { clearHydrated: true })
      toast(t('advanced.removeSessions.removed'))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <ControlError error={error} />
      <DangerButton busy={busy} disabled={!hasAny} onClick={() => setOpen(true)}>
        {t('advanced.removeSessions.button')}
      </DangerButton>
      <AlertDialog protected surface="confirm" open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('advanced.removeSessions.dialogTitle', { count: dialogCount })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('advanced.removeSessions.dialogDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                void remove()
                setOpen(false)
              }}
            >
              {t('advanced.removeSessions.confirm', { count: dialogCount })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
