// The controls of General.

import { useMemo, useState, type ReactNode } from 'react'
import { Globe02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { LOCALES, LOCALE_NAMES, type LanguageSetting } from '@shared/locale'
import { DEFAULT_SETTINGS, NEW_SESSION_LISTS, type DefaultAgentUnset } from '@shared/settings'
import { TOOL_LOOP_ABORT_CAPS, type ToolLoopAbortCap } from '@shared/tool-loop-guard'
import type { LoginItemStatus } from '@shared/ipc'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { harnessReason, shortLabel } from '@renderer/features/agents/harness-problem'
import { errorMessage } from '@renderer/lib/host'
import { systemLocale } from '@renderer/lib/i18n'
import { menuAgents as startMenuAgents } from '@renderer/features/session/new-session/start-options'
import { agentName, usableAgents } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { resetNewSessionDefaultAgent } from '@renderer/stores/view'
import { ControlError, SettingSelect, SettingSwitch } from './controls'
import { LanguageFlag } from './language-flag'
import {
  defaultAgentChoice,
  defaultAgentPatch,
  resolveDefaultAgentSettingState,
} from '@shared/agent-availability'
import { BlockLine, RowLine } from './rows'
import { useApply } from './use-apply'
import { useSettings } from './use-settings'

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
    // An older host keeps no last used agent.
    ...(settings.general.defaultAgentUnset !== undefined
      ? [{ value: 'last', label: t('general.defaultAgent.lastUsed') }]
      : []),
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
          value={defaultAgentChoice(settings.general)}
          options={options}
          selected={selected}
          onChange={(v) => {
            apply({
              general: defaultAgentPatch(v as AgentId | DefaultAgentUnset, settings.general),
            })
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

export function ToolLoopAbortCapChoice() {
  const { t } = useTranslation('settings')
  const cap = useSettings().general.toolLoopAbortCap ?? null
  const [apply, error] = useApply()
  const value = cap === null ? 'off' : String(cap)
  return (
    <>
      <ControlError error={error} />
      <SettingSelect
        label={t('general.toolLoopAbortCap.name')}
        value={value}
        options={[
          { value: 'off', label: t('general.toolLoopAbortCap.off') },
          ...TOOL_LOOP_ABORT_CAPS.map((count) => ({
            value: String(count),
            label: t('general.toolLoopAbortCap.option', { count }),
          })),
        ]}
        onChange={(next) =>
          apply({
            general: {
              toolLoopAbortCap: next === 'off' ? null : (Number(next) as ToolLoopAbortCap),
            },
          })
        }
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
