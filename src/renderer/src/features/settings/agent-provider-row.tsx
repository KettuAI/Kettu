// One provider on an agent's page: whether its models are in this agent's menu, and what only
// this agent does with it. Everything about the provider itself is on the provider's page.

import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Exchange01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import {
  CONTEXT_WINDOW_PRESETS,
  encodeProviderModelChoice,
  formatContextTokens,
  isProviderConversionEnabled,
  resolveProviderRoute,
  supportedProtocolsForHarness,
  supportsTerminalProviderConfig,
  type AgentProviderBinding,
  type AgentProviderBindingUpdateInput,
} from '@shared/agent-providers'
import { offeredProviderModels, type ModelProvider } from '@shared/providers'
import type { HarnessId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { listedOrigins } from '@renderer/features/agents/model-origins'
import { ProtocolBridgeRowStatus } from './agent-protocol-bridge-status'
import { SettingSelect, SettingSwitch } from './controls'
import { openHostSettingsItem } from './host-sections'
import { formatNameList, protocolShortName } from './providers/helpers'
import { ProviderProblemLabel } from './providers/provider-problem'
import { providerProblemOf } from './providers/provider-problem-kind'
import { SettingsField } from './settings-dialog'

const FOLLOW_SESSION = '__follow_session__'
const CONTEXT_AUTO = '__context_auto__'

type BindingPatch = Omit<AgentProviderBindingUpdateInput, 'providerId'>

const TERMINAL_COMMANDS: Partial<Record<HarnessId, string>> = { 'claude-code': 'claude' }

function contextOptions(chosen: number | null | undefined, automatic: string) {
  const sizes =
    chosen && !CONTEXT_WINDOW_PRESETS.includes(chosen)
      ? [chosen, ...CONTEXT_WINDOW_PRESETS].sort((a, b) => a - b)
      : CONTEXT_WINDOW_PRESETS
  return [
    { value: CONTEXT_AUTO, label: automatic },
    ...sizes.map((size) => ({ value: String(size), label: formatContextTokens(size) })),
  ]
}

function AgentProviderSettings({
  status,
  provider,
  binding,
  hostId,
  busy,
  onPatch,
}: {
  status: AgentStatus
  provider: ModelProvider
  binding: AgentProviderBinding | null
  hostId: string | null
  busy: boolean
  onPatch: (patch: BindingPatch) => void
}) {
  const { t } = useTranslation('settings')
  const route = resolveProviderRoute(status.harnessId, provider, binding)
  const converts =
    route.kind === 'convert' ||
    (route.kind === 'unavailable' && route.reason === 'conversion-disabled')
  const upstream = route.kind === 'direct' ? null : route.upstreamProtocol
  const showsFastModel = status.harnessId === 'claude-code'
  // A provider the agent does not use has nothing to set until its switch is on.
  const locked = busy || !binding

  const origins = listedOrigins({
    lists: null,
    account: null,
    ownName: '',
    bound: [{ provider }],
  })

  const modelField = (label: string, key: 'fastModel' | 'subagentModel') => {
    const chosen = binding?.[key]
    const models = offeredProviderModels(provider).map(({ id, name }) => {
      const upstream = origins.get(encodeProviderModelChoice(provider.id, id))?.upstream
      return {
        value: id,
        label: name || id,
        ...(upstream ? { lead: upstream, hint: upstream } : {}),
      }
    })
    return (
      <SettingsField label={label}>
        <SettingSelect
          label={label}
          value={chosen || FOLLOW_SESSION}
          fullWidth
          disabled={locked}
          options={[
            { value: FOLLOW_SESSION, label: t('agents.modelProviders.followSessionModel') },
            ...(chosen && !models.some(({ value }) => value === chosen)
              ? [{ value: chosen, label: chosen }]
              : []),
            ...models,
          ]}
          onChange={(value) => onPatch({ [key]: value === FOLLOW_SESSION ? null : value })}
        />
      </SettingsField>
    )
  }

  return (
    <div className="kmp-adv">
      <div className={showsFastModel ? 'kmp-adv__grid' : 'kmp-adv__grid kmp-adv__grid--2'}>
        {showsFastModel && modelField(t('agents.modelProviders.fastModel'), 'fastModel')}
        {modelField(t('agents.modelProviders.subagentModel'), 'subagentModel')}
        <SettingsField label={t('agents.modelProviders.contextLength')}>
          <SettingSelect
            label={t('agents.modelProviders.contextLength')}
            value={binding?.contextWindow ? String(binding.contextWindow) : CONTEXT_AUTO}
            fullWidth
            disabled={locked}
            options={contextOptions(binding?.contextWindow, t('agents.modelProviders.contextAuto'))}
            onChange={(value) =>
              onPatch({ contextWindow: value === CONTEXT_AUTO ? null : Number(value) })
            }
          />
        </SettingsField>
      </div>

      {converts ? (
        <div className="kmp-adv__term">
          <SettingSwitch
            label={t('agents.modelProviders.convertToggleLabel')}
            checked={isProviderConversionEnabled(binding)}
            disabled={locked}
            onChange={(convert) => onPatch({ convert })}
          />
          <span>
            {t('agents.modelProviders.convertToggleLabel')}{' '}
            <span className="kmp-faint">
              ·{' '}
              {t('agents.modelProviders.convertToggleHint', {
                provider: provider.name,
                agent: status.name,
                agentProto: formatNameList(
                  supportedProtocolsForHarness(status.harnessId).map(protocolShortName),
                ),
                providerProto: protocolShortName(upstream ?? 'chat'),
              })}
            </span>
          </span>
        </div>
      ) : (
        supportsTerminalProviderConfig(status.harnessId) && (
          <div className="kmp-adv__term">
            <SettingSwitch
              label={t('agents.modelProviders.terminalWriteLabel')}
              checked={binding?.terminal?.enabled === true}
              disabled={locked}
              onChange={(enabled) => onPatch({ terminal: { enabled } })}
            />
            <span>
              {t('agents.modelProviders.terminalWriteLabel')}{' '}
              <span className="kmp-faint">
                ·{' '}
                {t('agents.modelProviders.terminalWriteInlineHint', {
                  cmd: TERMINAL_COMMANDS[status.harnessId] ?? status.harnessId,
                })}
              </span>
            </span>
          </div>
        )
      )}

      <div className="kmp-adv__foot">
        <button
          type="button"
          className="kmp-link"
          onClick={() => openHostSettingsItem(hostId, 'providers', provider.id)}
        >
          {t('agents.modelProviders.openDetail')}
          <Icon icon={ArrowUpRight01Icon} size={12} />
        </button>
      </div>
    </div>
  )
}

export function AgentProviderRow({
  status,
  provider,
  binding,
  hostId,
  open,
  busy,
  onOpenChange,
  onToggle,
  onPatch,
}: {
  status: AgentStatus
  provider: ModelProvider
  binding: AgentProviderBinding | null
  hostId: string | null
  open: boolean
  busy: boolean
  onOpenChange: (open: boolean) => void
  onToggle: (on: boolean) => void
  onPatch: (patch: BindingPatch) => void
}) {
  const { t } = useTranslation('settings')
  const route = resolveProviderRoute(status.harnessId, provider, binding)
  const unavailable = route.kind === 'unavailable'
  const converts =
    route.kind === 'convert' || (unavailable && route.reason === 'conversion-disabled')
  const on = binding !== null && !unavailable
  const problem = providerProblemOf(provider)
  const count = offeredProviderModels(provider).length
  return (
    <div
      className="kmp-arow"
      data-open={open ? '' : undefined}
      data-unavail={unavailable ? '' : undefined}
      data-off={on ? undefined : ''}
    >
      <div
        className="kmp-arow__main"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onOpenChange(!open)
          }
        }}
      >
        <span className="kmp-arow__chev" aria-hidden="true">
          <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={13} />
        </span>
        <ProviderMark
          id={provider.icon || provider.presetId || provider.id}
          name={provider.name}
          isLocal={provider.isLocal}
          size={20}
          boxSize={20}
        />
        <b>{provider.name}</b>
        {converts && (
          <span className="kmp-via">
            <Icon icon={Exchange01Icon} size={11} />
            {t('agents.modelProviders.convertedBadge')}
          </span>
        )}
        <span className="kmp-arow__models">
          {count > 0
            ? t('agents.modelProviders.modelCount', { count })
            : t('providers.list.noneInMenu')}
        </span>
        <span className="kmp-arow__end" onClick={(event) => event.stopPropagation()}>
          {problem && <ProviderProblemLabel problem={problem} />}
          <SettingSwitch
            label={provider.name}
            checked={on}
            disabled={busy || unavailable}
            onChange={onToggle}
          />
        </span>
      </div>
      {on && route.kind === 'convert' && <ProtocolBridgeRowStatus hostId={hostId} />}
      {open && (
        <AgentProviderSettings
          status={status}
          provider={provider}
          binding={binding}
          hostId={hostId}
          busy={busy}
          onPatch={onPatch}
        />
      )}
    </div>
  )
}
