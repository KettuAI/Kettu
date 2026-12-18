// Agent detail page › Model providers & Model menu override:
// Every library provider is one compact row with a switch; clicking expands Advanced in place
// (no Main model, no New session default). Includes Converted tag & toggle, inline status fixes,
// empty inline 6-preset catalog, and per-agent Model menu count override.

import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  Exchange01Icon,
  File01Icon,
  MoreHorizontalIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import {
  CONTEXT_WINDOW_PRESETS,
  formatContextTokens,
  formatProviderBalance,
  isProviderConversionEnabled,
  isProviderKeyQuota,
  resolveProviderRoute,
  supportedProtocolsForHarness,
  supportsModelProviders,
  supportsTerminalProviderConfig,
  type AgentProvidersConfig,
  type DiscoveredConfigProvider,
} from '@shared/agent-providers'
import { createAndBindAgentProvider } from '@shared/provider-agent-bind'
import type {
  ModelProvider,
  ProviderModel,
  ProviderProtocol,
  ProviderSyncModelsResult,
} from '@shared/providers'
import type { HarnessId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { joinPlanTier } from '@renderer/features/account/model'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { Dialog } from '@renderer/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import {
  getAgentProviderConfig,
  refreshHostProviderModels,
  reloadAgentProviderConfig,
  reloadHostProvidersList,
  setAgentOfficialDisabled,
  setAgentProviderConfig,
  useAgentProviderConfig,
} from '@renderer/stores/agent-providers'
import { useHostScope } from '@renderer/stores/host-scope'
import { ensureProtocolBridge } from '@renderer/stores/protocol-bridge'
import {
  loadHostProviders,
  useHostProviders,
  useProvidersActions,
} from '@renderer/stores/providers'
import { VENDORS } from './agent-helpers'
import { ProtocolBridgeRowStatus } from './agent-protocol-bridge-status'
import { ControlError, Pill, SetButton, SettingSelect, SettingSwitch } from './controls'
import { openHostSettingsItem } from './host-sections'
import { AddProviderDialog, type AddProviderStart } from './providers/add-provider-dialog'
import {
  QUICK_AGENT_PRESET_IDS,
  enabledModelsCount,
  formatNameList,
  presetDisplayName,
} from './providers/helpers'
import { ModelFamilyPicker } from './providers/model-family-picker'
import {
  EditEndpointsDialog,
  ModelMetaDialog,
  RemoveProviderConfirmDialog,
  SyncModelsDialog,
  UpdateKeyDialog,
} from './providers/provider-detail-dialogs'
import { ProviderStatusDot } from './providers/providers-rows'
import { GroupLabel } from './rows'
import {
  DIALOG_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from './settings-dialog'

const FOLLOW_SESSION = '__follow_session__'
const CONTEXT_AUTO = '__context_auto__'
const OFFICIAL_ROW_ID = '__official__'

function protocolDisplayName(protocol: ProviderProtocol): string {
  switch (protocol) {
    case 'anthropic':
      return 'Anthropic'
    case 'chat':
      return 'OpenAI Chat'
    case 'responses':
      return 'OpenAI Responses'
    case 'gemini':
      return 'Gemini'
  }
}

function terminalCommandName(harnessId: HarnessId): string {
  switch (harnessId) {
    case 'claude-code':
      return 'claude'
    case 'codex':
      return 'codex'
    case 'opencode':
      return 'opencode'
    case 'pi':
      return 'pi'
    default:
      return harnessId
  }
}

function selectableModelsFor(provider: ModelProvider, currentModel?: string | null): string[] {
  const available = provider.models.filter((m) => !m.missingUpstream)
  const enabled = available.filter((m) => m.enabled).map((m) => m.id)
  const base = enabled.length > 0 ? enabled : available.map((m) => m.id)
  const list = [...base]
  if (currentModel && !list.includes(currentModel)) {
    list.unshift(currentModel)
  }
  return list
}

/** The line in place of the card for a harness that cannot take a model API, with its reason. */
function ModelApiReasonLine({ status }: { status: AgentStatus }) {
  const { t } = useTranslation('settings')
  if (!status.modelApiReason) return null
  return (
    <section className="k-group" aria-label={t('agents.modelProviders.title')}>
      <GroupLabel group={{ id: 'model-api', label: t('agents.modelProviders.title') }} />
      <p className="k-reading">
        {t(
          `agents.modelApiReasons.${status.modelApiReason}` as 'agents.modelApiReasons.vendor-gateway',
          {
            name: status.name,
            vendor: VENDORS[status.harnessId] ?? status.harnessName,
          },
        )}
      </p>
    </section>
  )
}

export function AgentModelProvidersSection({ status }: { status: AgentStatus }) {
  const { t } = useTranslation('settings')
  const { hostId, request } = useHostScope()
  const { providers, config } = useAgentProviderConfig(hostId, status.id)
  const libraryState = useHostProviders(hostId)
  const providerActions = useProvidersActions()

  const [discovered, setDiscovered] = useState<DiscoveredConfigProvider[]>([])
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [addState, setAddState] = useState<{ open: boolean; start: AddProviderStart }>({
    open: false,
    start: { kind: 'pick' },
  })
  const [importing, setImporting] = useState<DiscoveredConfigProvider | null>(null)
  const [keyTarget, setKeyTarget] = useState<ModelProvider | null>(null)
  const [endpointsTarget, setEndpointsTarget] = useState<ModelProvider | null>(null)
  const [removeTarget, setRemoveTarget] = useState<ModelProvider | null>(null)
  const [modelDialogTarget, setModelDialogTarget] = useState<{
    provider: ModelProvider
    model: ProviderModel | null
  } | null>(null)
  const [syncTarget, setSyncTarget] = useState<{
    provider: ModelProvider
    loading: boolean
    preview: ProviderSyncModelsResult | null
    error: string | null
  } | null>(null)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const supported = supportsModelProviders(status.harnessId)

  useEffect(() => {
    if (!supported) return
    if (!libraryState.loaded && !libraryState.loading) {
      void loadHostProviders({ hostId, request })
    }
  }, [hostId, libraryState.loaded, libraryState.loading, request, supported])

  const boundProviderIdsKey = useMemo(
    () => config.bindings.map((b) => b.providerId).join(','),
    [config.bindings],
  )

  useEffect(() => {
    if (!supported || !boundProviderIdsKey) return
    void refreshHostProviderModels(hostId, boundProviderIdsKey.split(','))
  }, [hostId, supported, boundProviderIdsKey])

  const refreshDiscovered = useCallback(async () => {
    if (!supported) {
      setDiscovered([])
      return
    }
    try {
      const list = await request('providers.discover', { agentId: status.id })
      setDiscovered(list)
    } catch {
      setDiscovered([])
    }
  }, [request, status.id, supported])

  useEffect(() => {
    let active = true
    if (!supported) return
    void request('providers.discover', { agentId: status.id })
      .then((list) => {
        if (active) setDiscovered(list)
      })
      .catch(() => {
        if (active) setDiscovered([])
      })
    return () => {
      active = false
    }
  }, [hostId, request, status.id, supported, config.bindings.length])

  const bindingById = useMemo(
    () => new Map(config.bindings.map((b) => [b.providerId, b])),
    [config.bindings],
  )

  const presets = useMemo(() => libraryState.presets?.presets ?? [], [libraryState.presets])
  const quick6Presets = useMemo(() => {
    const byId = new Map(presets.map((p) => [p.id, p]))
    return QUICK_AGENT_PRESET_IDS.map((id) => byId.get(id)).filter(
      (p): p is NonNullable<typeof p> => Boolean(p),
    )
  }, [presets])

  const openAdd = (start: AddProviderStart = { kind: 'pick' }) => {
    if (!libraryState.presets && !libraryState.loading) {
      void loadHostProviders({ hostId, request })
    }
    setAddState({ open: true, start })
  }

  // The converter is downloaded the first time a provider that needs it is turned on.
  const ensureBridgeFor = (provider: ModelProvider, next: AgentProvidersConfig) => {
    const binding = next.bindings.find((b) => b.providerId === provider.id) ?? null
    if (binding && resolveProviderRoute(status.harnessId, provider, binding).kind === 'convert') {
      ensureProtocolBridge(hostId)
    }
  }

  const toggleOfficial = async (nextOn: boolean) => {
    setError(null)
    setBusyId(OFFICIAL_ROW_ID)
    try {
      await setAgentOfficialDisabled(hostId, status.id, !nextOn)
    } catch (e: unknown) {
      setError(errorMessage(e))
    } finally {
      setBusyId(null)
    }
  }

  const toggleProvider = async (provider: ModelProvider, nextOn: boolean) => {
    setError(null)
    setBusyId(provider.id)
    try {
      if (nextOn) {
        const already = config.bindings.some((b) => b.providerId === provider.id)
        if (already) {
          const next = await request('agentProviders.updateBinding', {
            agentId: status.id,
            binding: { providerId: provider.id, convert: true },
          })
          setAgentProviderConfig(hostId, status.id, next)
          ensureBridgeFor(provider, next)
        } else {
          const selections = [
            ...config.bindings.map((b) => ({
              providerId: b.providerId,
              ...(b.mainModel ? { mainModel: b.mainModel } : {}),
              fastModel: b.fastModel ?? null,
              subagentModel: b.subagentModel ?? null,
              contextWindow: b.contextWindow ?? null,
              ...(b.convert !== undefined ? { convert: b.convert } : {}),
            })),
            { providerId: provider.id },
          ]
          const next = await request('agentProviders.setSelected', {
            agentId: status.id,
            selections,
          })
          setAgentProviderConfig(hostId, status.id, next)
          ensureBridgeFor(provider, next)
        }
      } else {
        const next = await request('agentProviders.disconnect', {
          agentId: status.id,
          providerId: provider.id,
        })
        setAgentProviderConfig(hostId, status.id, next)
      }
    } catch (e: unknown) {
      setError(errorMessage(e))
    } finally {
      setBusyId(null)
    }
  }

  const patchBinding = async (
    provider: ModelProvider,
    patch: {
      fastModel?: string | null
      subagentModel?: string | null
      contextWindow?: number | null
      terminal?: { enabled: boolean }
      convert?: boolean
    },
  ) => {
    setError(null)
    setBusyId(provider.id)
    try {
      const next = await request('agentProviders.updateBinding', {
        agentId: status.id,
        binding: {
          providerId: provider.id,
          ...patch,
        },
      })
      setAgentProviderConfig(hostId, status.id, next)
      if (patch.convert === true) ensureBridgeFor(provider, next)
    } catch (e: unknown) {
      setError(errorMessage(e))
    } finally {
      setBusyId(null)
    }
  }

  const handleRetryProvider = (provider: ModelProvider) => {
    setRetryingId(provider.id)
    void providerActions
      .test({ providerId: provider.id })
      .then(() => reloadHostProvidersList(hostId))
      .finally(() => setRetryingId((cur) => (cur === provider.id ? null : cur)))
  }

  const openSyncFor = (provider: ModelProvider) => {
    setSyncTarget({ provider, loading: true, preview: null, error: null })
    void providerActions
      .syncModels(provider.id)
      .then((preview) => {
        setSyncTarget((cur) =>
          cur && cur.provider.id === provider.id ? { ...cur, loading: false, preview } : cur,
        )
      })
      .catch((e: unknown) => {
        setSyncTarget((cur) =>
          cur && cur.provider.id === provider.id
            ? { ...cur, loading: false, error: errorMessage(e) }
            : cur,
        )
      })
  }

  const toggleProviderModel = (provider: ModelProvider, modelId: string, enabled: boolean) => {
    setError(null)
    const nextModels = provider.models.map((m) =>
      m.id === modelId ? { ...m, enabled, isNew: undefined, userModified: true } : m,
    )
    void providerActions
      .updateProvider(provider.id, { models: nextModels })
      .then(() => reloadHostProvidersList(hostId))
      .catch((e: unknown) => setError(errorMessage(e)))
  }

  const batchSetProviderModels = (
    provider: ModelProvider,
    modelIds: readonly string[],
    enabled: boolean,
  ) => {
    setError(null)
    const target = new Set(modelIds)
    const nextModels = provider.models.map((m) =>
      target.has(m.id) ? { ...m, enabled, isNew: undefined, userModified: true } : m,
    )
    void providerActions
      .updateProvider(provider.id, { models: nextModels })
      .then(() => reloadHostProvidersList(hostId))
      .catch((e: unknown) => setError(errorMessage(e)))
  }

  const upsertProviderModel = async (provider: ModelProvider, nextModel: ProviderModel) => {
    const exists = provider.models.some((m) => m.id === nextModel.id)
    const nextModels = exists
      ? provider.models.map((m) => (m.id === nextModel.id ? nextModel : m))
      : [...provider.models, nextModel]
    await providerActions.updateProvider(provider.id, { models: nextModels })
    await reloadHostProvidersList(hostId)
  }

  const deleteProviderModel = async (provider: ModelProvider, modelId: string) => {
    const nextModels = provider.models.filter((m) => m.id !== modelId)
    await providerActions.updateProvider(provider.id, { models: nextModels })
    await reloadHostProvidersList(hostId)
  }

  const anyNeedsConversion = useMemo(
    () =>
      supported &&
      providers.some((p) => {
        const route = resolveProviderRoute(status.harnessId, p, bindingById.get(p.id) ?? null)
        return (
          route.kind === 'convert' ||
          (route.kind === 'unavailable' && route.reason === 'conversion-disabled')
        )
      }),
    [bindingById, providers, status.harnessId, supported],
  )

  const agentNativeProtocols = supportedProtocolsForHarness(status.harnessId)
  const agentNativeLabel = formatNameList(agentNativeProtocols.map(protocolDisplayName))

  if (!supported) return status.modelApiReason ? <ModelApiReasonLine status={status} /> : null

  const showFastModel = status.harnessId === 'claude-code'
  const terminalWrite = supportsTerminalProviderConfig(status.harnessId)
  const officialDisabled = config.officialDisabled === true
  const isOfficialOpen = expandedId === OFFICIAL_ROW_ID
  const isNativeProviders = usesModelProviders(status)
  const accountLabel =
    status.account && status.account.kind !== 'none' ? status.account.label.trim() : ''
  const accountEmail =
    status.account && status.account.kind !== 'none' ? (status.account.email?.trim() ?? '') : ''
  const officialNeedsSignIn =
    !isNativeProviders && status.signIn === 'required' && !accountLabel && !accountEmail
  const nativeProviderNames =
    status.providers
      ?.filter((p) => p.accounts.length > 0)
      .map((p) => p.name)
      .filter(Boolean) ??
    status.modelProviders?.map((p) => p.id).filter(Boolean) ??
    []
  const officialTitle = t(
    isNativeProviders
      ? 'agents.modelProviders.officialRow.nativeTitle'
      : 'agents.modelProviders.officialRow.officialTitle',
  )
  const officialBadge = t(
    isNativeProviders
      ? 'agents.modelProviders.officialRow.nativeBadge'
      : 'agents.modelProviders.officialRow.officialBadge',
  )
  const officialSummary = officialDisabled
    ? t(
        isNativeProviders
          ? 'agents.modelProviders.officialRow.disabledNativeSubtitle'
          : 'agents.modelProviders.officialRow.disabledSubtitle',
      )
    : isNativeProviders
      ? nativeProviderNames.length > 0
        ? nativeProviderNames.join(' · ')
        : t('agents.modelProviders.officialRow.nativeActiveSubtitle')
      : officialNeedsSignIn
        ? t('agents.modelProviders.officialRow.signedOutSubtitle')
        : [accountLabel ? joinPlanTier(accountLabel, status.account?.tier) : '', accountEmail]
            .filter(Boolean)
            .join(' · ') || t('agents.modelProviders.officialRow.signedInSubtitle')

  const officialRow = (
    <div
      key={OFFICIAL_ROW_ID}
      className="kmp-arow"
      data-open={isOfficialOpen ? '' : undefined}
      data-off={officialDisabled ? '' : undefined}
    >
      <div
        className="kmp-arow__main"
        role="button"
        tabIndex={0}
        aria-expanded={isOfficialOpen}
        onClick={() => setExpandedId((cur) => (cur === OFFICIAL_ROW_ID ? null : OFFICIAL_ROW_ID))}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setExpandedId((cur) => (cur === OFFICIAL_ROW_ID ? null : OFFICIAL_ROW_ID))
          }
        }}
      >
        <span className="kmp-arow__chev" aria-hidden="true">
          <Icon icon={isOfficialOpen ? ArrowDown01Icon : ArrowRight01Icon} size={13} />
        </span>
        <span className="kmp-arow__mark" aria-hidden="true">
          <AgentMark agent={status.id} size={20} hostId={hostId} />
        </span>
        <b>{officialTitle}</b>
        <span className="kmp-tag">{officialBadge}</span>
        <span className="kmp-arow__models" title={officialSummary}>
          {officialSummary}
        </span>
        <span className="kmp-arow__end" onClick={(e) => e.stopPropagation()}>
          {!officialDisabled && officialNeedsSignIn && (
            <Pill tone="attention">{t('agents.modelProviders.officialRow.notSignedInPill')}</Pill>
          )}
          <SettingSwitch
            label={officialTitle}
            checked={!officialDisabled}
            disabled={busyId === OFFICIAL_ROW_ID}
            onChange={(next) => void toggleOfficial(next)}
          />
        </span>
      </div>
      {isOfficialOpen && (
        <div className="kmp-adv kmp-official-adv">
          <p>
            {t(
              isNativeProviders
                ? 'agents.modelProviders.officialRow.nativeExplain'
                : 'agents.modelProviders.officialRow.officialExplain',
            )}
          </p>
        </div>
      )}
    </div>
  )

  return (
    <>
      <section className="kmp-sec" aria-label={t('agents.modelProviders.title')}>
        <div className="kmp-sec__h">
          <h2>
            {t('agents.modelProviders.title')}
            <small>{t('agents.modelProviders.sectionSubtitle', { agent: status.name })}</small>
          </h2>
          <SetButton
            variant="ghost"
            size="sm"
            icon={<Icon icon={Add01Icon} size={14} />}
            onClick={() => openAdd({ kind: 'pick' })}
          >
            {t('providers.list.addShort')}
          </SetButton>
        </div>

        <ControlError error={error} wrap />

        {discovered.length > 0 && (
          <div className="kmp-note">
            <Icon icon={File01Icon} size={15} />
            <span className="kmp-note__t">
              {t('providers.discovered.agentStrip', {
                count: discovered.length,
                names: formatNameList([
                  ...new Set(discovered.map((d) => d.matchedPresetName || d.hostLabel)),
                ]),
              })}
            </span>
            <SetButton size="sm" onClick={() => setImporting(discovered[0]!)}>
              {t('providers.discovered.importButton')}
            </SetButton>
          </div>
        )}

        {providers.length === 0 ? (
          <div className="kmp-card">
            {officialRow}
            <div className="kmp-agent-empty kmp-agent-empty--under">
              <p>{t('agents.modelProviders.emptyCatalogLead')}</p>
              <div className="kmp-cat-grid">
                {quick6Presets.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="kmp-cat-tile"
                    onClick={() => openAdd({ kind: 'preset', preset })}
                  >
                    <ProviderMark
                      id={preset.icon || preset.id}
                      name={preset.name}
                      size={18}
                      boxSize={18}
                    />
                    <span className="kmp-cat-tile__n">{presetDisplayName(preset)}</span>
                  </button>
                ))}
              </div>
              <p className="kmp-agent-more">
                <button
                  type="button"
                  className="kmp-link"
                  onClick={() => openAdd({ kind: 'pick' })}
                >
                  <Icon icon={ArrowRight01Icon} size={13} />
                  {t('providers.catalog.allCount', { count: presets.length })}
                </button>
                <span className="kmp-sep">·</span>
                <button
                  type="button"
                  className="kmp-link"
                  onClick={() => openAdd({ kind: 'custom' })}
                >
                  <Icon icon={Add01Icon} size={13} />
                  {t('providers.catalog.customAddress')}
                </button>
              </p>
            </div>
          </div>
        ) : (
          <>
            <div className="kmp-card">
              {officialRow}
              {providers.map((provider) => {
                const binding = bindingById.get(provider.id) ?? null
                const route = resolveProviderRoute(status.harnessId, provider, binding)
                const convertEnabled = isProviderConversionEnabled(binding)
                const needsConvert =
                  route.kind === 'convert' ||
                  (route.kind === 'unavailable' && route.reason === 'conversion-disabled')
                const isUnavailable = route.kind === 'unavailable'
                const isEnabled = Boolean(binding) && !isUnavailable
                const isOpen = expandedId === provider.id
                const selectedCount = enabledModelsCount(provider.models)
                const totalCount = provider.models.length
                const enabledCount = selectedCount || totalCount
                const previewModels = (
                  selectedCount > 0 ? provider.models.filter((m) => m.enabled) : provider.models
                )
                  .slice(0, 3)
                  .map((m) => m.name || m.id)
                const modelsSummary =
                  totalCount === 0
                    ? t('agents.modelProviders.noModelsHint')
                    : `${t('agents.modelProviders.modelCount', { count: enabledCount })} · ${previewModels.join(', ')}${enabledCount > previewModels.length ? '…' : ''}`
                const balance = provider.isLocal
                  ? null
                  : formatProviderBalance(provider.balance, t('providers.detail.balance.unlimited'))
                const balanceTitle =
                  !provider.isLocal && provider.balance && !provider.balance.error
                    ? provider.balance.unlimited
                      ? t('providers.detail.balance.keyUnlimitedTooltip')
                      : isProviderKeyQuota(provider.balance, provider.balanceSpec)
                        ? t('providers.detail.balance.keyQuotaGroup')
                        : undefined
                    : undefined
                const isAuthBad = provider.status.state === 'auth_error'
                const isDown = provider.status.state === 'unreachable'
                const isErr = provider.status.state === 'error'
                const selectable = selectableModelsFor(provider)
                const upstreamProto =
                  route.kind === 'convert'
                    ? route.upstreamProtocol
                    : route.kind === 'unavailable'
                      ? route.upstreamProtocol
                      : route.protocol
                const upstreamProtoLabel = upstreamProto
                  ? protocolDisplayName(upstreamProto)
                  : 'OpenAI Chat'

                const modelOptions = [
                  { value: FOLLOW_SESSION, label: t('agents.modelProviders.followSessionModel') },
                  ...selectable.map((id) => ({ value: id, label: id })),
                ]
                const contextPresets =
                  binding?.contextWindow && !CONTEXT_WINDOW_PRESETS.includes(binding.contextWindow)
                    ? [binding.contextWindow, ...CONTEXT_WINDOW_PRESETS].sort((a, b) => a - b)
                    : CONTEXT_WINDOW_PRESETS
                const contextOptions = [
                  { value: CONTEXT_AUTO, label: t('agents.modelProviders.contextAuto') },
                  ...contextPresets.map((n) => ({
                    value: String(n),
                    label: formatContextTokens(n),
                  })),
                ]

                return (
                  <div
                    key={provider.id}
                    className="kmp-arow"
                    data-open={isOpen ? '' : undefined}
                    data-unavail={isUnavailable ? '' : undefined}
                  >
                    <div
                      className="kmp-arow__main"
                      role="button"
                      tabIndex={0}
                      aria-expanded={isOpen}
                      onClick={() =>
                        setExpandedId((cur) => (cur === provider.id ? null : provider.id))
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          setExpandedId((cur) => (cur === provider.id ? null : provider.id))
                        }
                      }}
                    >
                      <span className="kmp-arow__chev" aria-hidden="true">
                        <Icon icon={isOpen ? ArrowDown01Icon : ArrowRight01Icon} size={13} />
                      </span>
                      <ProviderMark
                        id={provider.icon || provider.presetId || provider.id}
                        name={provider.name}
                        isLocal={provider.isLocal}
                        size={20}
                        boxSize={20}
                      />
                      <b>{provider.name}</b>
                      {needsConvert && (
                        <span className="kmp-via">
                          <Icon icon={Exchange01Icon} size={11} />
                          {t('agents.modelProviders.convertedBadge')}
                        </span>
                      )}
                      <span className="kmp-arow__models" title={modelsSummary}>
                        {modelsSummary}
                      </span>
                      <span className="kmp-arow__end" onClick={(e) => e.stopPropagation()}>
                        {isAuthBad ? (
                          <>
                            <ProviderStatusDot provider={provider} />
                            <button
                              type="button"
                              className="kmp-link kmp-arow__fix"
                              onClick={() => setKeyTarget(provider)}
                            >
                              {t('providers.list.actionChangeKey')}
                            </button>
                          </>
                        ) : isDown || isErr ? (
                          <>
                            <ProviderStatusDot provider={provider} />
                            <button
                              type="button"
                              className="kmp-link kmp-arow__fix"
                              disabled={retryingId === provider.id}
                              onClick={() => handleRetryProvider(provider)}
                            >
                              {t('providers.list.actionRetry')}
                            </button>
                          </>
                        ) : balance ? (
                          <span className="kmp-num kmp-muted" title={balanceTitle}>
                            {balance}
                          </span>
                        ) : null}
                        <DropdownMenu>
                          <DropdownMenuTrigger
                            render={
                              <button
                                type="button"
                                className="ui-buttonc kmp-arow__more"
                                data-variant="ghost"
                                data-size="sm"
                                data-icon-only="true"
                                aria-label={t('providers.detail.moreActions')}
                              >
                                <span className="ui-buttonc__icon" aria-hidden="true">
                                  <Icon icon={MoreHorizontalIcon} size={15} />
                                </span>
                              </button>
                            }
                          />
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem
                              onClick={() => setModelDialogTarget({ provider, model: null })}
                            >
                              {t('providers.detail.models.addId')}
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => openSyncFor(provider)}>
                              {t('providers.detail.models.sync')}
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem onClick={() => setEndpointsTarget(provider)}>
                              {t('agents.modelProviders.editConnection')}
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => setKeyTarget(provider)}>
                              {t(
                                provider.key.set
                                  ? 'agents.modelProviders.replaceApiKey'
                                  : 'agents.modelProviders.setApiKey',
                              )}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onClick={() => openHostSettingsItem(hostId, 'providers', provider.id)}
                            >
                              {t('agents.modelProviders.openDetail')}
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant="destructive"
                              onClick={() => setRemoveTarget(provider)}
                            >
                              {t('providers.detail.remove.button')}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                        <SettingSwitch
                          label={provider.name}
                          checked={isEnabled}
                          disabled={busyId === provider.id || isUnavailable}
                          onChange={(next) => void toggleProvider(provider, next)}
                        />
                      </span>
                    </div>

                    {isEnabled && route.kind === 'convert' && (
                      <ProtocolBridgeRowStatus hostId={hostId} />
                    )}

                    {isOpen && (
                      <div className="kmp-adv">
                        <div className="kmp-adv__models">
                          <div className="kmp-adv__models-h">
                            <span>
                              {t('providers.detail.models.group')}
                              <small>
                                {t('providers.models.inMenuCount', {
                                  selected: selectedCount,
                                  total: totalCount,
                                })}
                              </small>
                            </span>
                            <span className="kmp-adv__models-act">
                              <SetButton
                                variant="ghost"
                                size="sm"
                                icon={<Icon icon={RefreshIcon} size={13} />}
                                onClick={() => openSyncFor(provider)}
                              >
                                {t('providers.detail.models.sync')}
                              </SetButton>
                              <SetButton
                                variant="ghost"
                                size="sm"
                                icon={<Icon icon={Add01Icon} size={13} />}
                                onClick={() => setModelDialogTarget({ provider, model: null })}
                              >
                                {t('providers.detail.models.addId')}
                              </SetButton>
                            </span>
                          </div>
                          {totalCount === 0 ? (
                            <div className="kmp-adv__empty">
                              <span>{t('agents.modelProviders.emptyModelsDesc')}</span>
                            </div>
                          ) : (
                            <div className="kmp-adv__picker">
                              <ModelFamilyPicker
                                compact
                                models={provider.models}
                                defaultBrandKey={provider.icon || provider.presetId || null}
                                onToggleModel={(modelId, next) =>
                                  toggleProviderModel(provider, modelId, next)
                                }
                                onBatchSetEnabled={(modelIds, next) =>
                                  batchSetProviderModels(provider, modelIds, next)
                                }
                                onEditModel={(model) => setModelDialogTarget({ provider, model })}
                              />
                            </div>
                          )}
                        </div>

                        <div
                          className={
                            showFastModel ? 'kmp-adv__grid' : 'kmp-adv__grid kmp-adv__grid--2'
                          }
                        >
                          {showFastModel && (
                            <SettingsField label={t('agents.modelProviders.fastModel')}>
                              <SettingSelect
                                label={t('agents.modelProviders.fastModel')}
                                value={binding?.fastModel || FOLLOW_SESSION}
                                fullWidth
                                disabled={busyId === provider.id}
                                options={modelOptions}
                                onChange={(val) =>
                                  void patchBinding(provider, {
                                    fastModel: val === FOLLOW_SESSION ? null : val,
                                  })
                                }
                              />
                            </SettingsField>
                          )}
                          <SettingsField label={t('agents.modelProviders.subagentModel')}>
                            <SettingSelect
                              label={t('agents.modelProviders.subagentModel')}
                              value={binding?.subagentModel || FOLLOW_SESSION}
                              fullWidth
                              disabled={busyId === provider.id}
                              options={modelOptions}
                              onChange={(val) =>
                                void patchBinding(provider, {
                                  subagentModel: val === FOLLOW_SESSION ? null : val,
                                })
                              }
                            />
                          </SettingsField>
                          <SettingsField label={t('agents.modelProviders.contextLength')}>
                            <SettingSelect
                              label={t('agents.modelProviders.contextLength')}
                              value={
                                binding?.contextWindow
                                  ? String(binding.contextWindow)
                                  : CONTEXT_AUTO
                              }
                              fullWidth
                              disabled={busyId === provider.id}
                              options={contextOptions}
                              onChange={(val) =>
                                void patchBinding(provider, {
                                  contextWindow: val === CONTEXT_AUTO ? null : Number(val),
                                })
                              }
                            />
                          </SettingsField>
                        </div>

                        {needsConvert ? (
                          <div className="kmp-adv__term">
                            <SettingSwitch
                              label={t('agents.modelProviders.convertToggleLabel')}
                              checked={convertEnabled}
                              disabled={busyId === provider.id}
                              onChange={(next) => void patchBinding(provider, { convert: next })}
                            />
                            <span>
                              {t('agents.modelProviders.convertToggleLabel')}{' '}
                              <span className="kmp-faint">
                                ·{' '}
                                {t('agents.modelProviders.convertToggleHint', {
                                  provider: provider.name,
                                  agent: status.name,
                                  agentProto: agentNativeLabel,
                                  providerProto: upstreamProtoLabel,
                                })}
                              </span>
                            </span>
                          </div>
                        ) : terminalWrite ? (
                          <div className="kmp-adv__term">
                            <SettingSwitch
                              label={t('agents.modelProviders.terminalWriteLabel')}
                              checked={binding?.terminal?.enabled === true}
                              disabled={busyId === provider.id || !binding}
                              onChange={(next) =>
                                void patchBinding(provider, { terminal: { enabled: next } })
                              }
                            />
                            <span>
                              {t('agents.modelProviders.terminalWriteLabel')}{' '}
                              <span className="kmp-faint">
                                ·{' '}
                                {t('agents.modelProviders.terminalWriteInlineHint', {
                                  cmd: terminalCommandName(status.harnessId),
                                })}
                              </span>
                            </span>
                          </div>
                        ) : null}
                        <div className="kmp-adv__foot">
                          <span className="kmp-adv__foot-links">
                            <button
                              type="button"
                              className="kmp-link"
                              onClick={() => setEndpointsTarget(provider)}
                            >
                              {t('agents.modelProviders.editConnection')}
                            </button>
                            <span className="kmp-sep">·</span>
                            <button
                              type="button"
                              className="kmp-link"
                              onClick={() => setKeyTarget(provider)}
                            >
                              {t(
                                provider.key.set
                                  ? 'agents.modelProviders.replaceApiKey'
                                  : 'agents.modelProviders.setApiKey',
                              )}
                            </button>
                            <span className="kmp-sep">·</span>
                            <button
                              type="button"
                              className="kmp-link"
                              onClick={() => openHostSettingsItem(hostId, 'providers', provider.id)}
                            >
                              {t('agents.modelProviders.openDetail')}
                              <Icon icon={ArrowUpRight01Icon} size={12} />
                            </button>
                          </span>
                          <button
                            type="button"
                            className="kmp-adv__danger"
                            onClick={() => setRemoveTarget(provider)}
                          >
                            {t('providers.detail.remove.button')}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>

            {anyNeedsConversion && (
              <p className="kmp-agent-foot">
                <Icon icon={Exchange01Icon} size={12} />
                {t('agents.modelProviders.conversionFootnote', {
                  agent: status.name,
                  agentProto: agentNativeLabel,
                })}
              </p>
            )}
          </>
        )}
      </section>

      <AddProviderDialog
        open={addState.open}
        start={addState.start}
        presets={presets}
        existingProviders={providers}
        fromAgentId={status.id}
        fromAgentOfficialOption={
          officialDisabled
            ? null
            : {
                isNativeProviders,
                defaultChecked: !isNativeProviders && status.signIn === 'required',
              }
        }
        onOpenChange={(next) => setAddState((prev) => ({ ...prev, open: next }))}
        onTest={providerActions.test}
        onCreate={async (input, opts) => {
          const added = await createAndBindAgentProvider(
            {
              createProvider: providerActions.createProvider,
              reloadProviders: () => reloadHostProvidersList(hostId),
              getBindings: () => getAgentProviderConfig(hostId, status.id).bindings,
              setSelected: (selections) =>
                request('agentProviders.setSelected', {
                  agentId: status.id,
                  selections,
                }),
              applyAgentConfig: (nextCfg) => setAgentProviderConfig(hostId, status.id, nextCfg),
              ensureBridge: ensureBridgeFor,
              disableOfficial: () => setAgentOfficialDisabled(hostId, status.id, true),
              reloadAgentConfig: () => reloadAgentProviderConfig(hostId, status.id),
            },
            {
              input,
              disableOfficial: opts?.disableOfficial === true,
              createdProvider: opts?.createdProvider ?? null,
            },
          )
          toast(t('providers.toast.providerAdded'))
          void providerActions
            .test({
              providerId: added.id,
              ...(input.balanceSpec !== undefined ? { balanceSpec: input.balanceSpec } : {}),
            })
            .then(() => providerActions.refresh())
            .catch(() => {})
          return added
        }}
      />

      {keyTarget && (
        <UpdateKeyDialog
          open
          provider={keyTarget}
          onOpenChange={(open) => {
            if (!open) setKeyTarget(null)
          }}
          onSetKey={async (apiKey) => {
            const id = keyTarget.id
            await providerActions.setKey(id, apiKey)
            void providerActions
              .test({ providerId: id })
              .then(() => reloadHostProvidersList(hostId))
          }}
          onClearKey={async () => {
            await providerActions.clearKey(keyTarget.id)
            await reloadHostProvidersList(hostId)
          }}
        />
      )}

      {endpointsTarget && (
        <EditEndpointsDialog
          open
          provider={endpointsTarget}
          onOpenChange={(open) => {
            if (!open) setEndpointsTarget(null)
          }}
          onSave={async (patch) => {
            const id = endpointsTarget.id
            await providerActions.updateProvider(id, patch)
            await reloadHostProvidersList(hostId)
            void providerActions
              .test({ providerId: id })
              .then(() => reloadHostProvidersList(hostId))
          }}
        />
      )}

      {modelDialogTarget && (
        <ModelMetaDialog
          open
          model={modelDialogTarget.model}
          defaultCurrency={
            modelDialogTarget.provider.currency ??
            modelDialogTarget.provider.balance?.currency ??
            modelDialogTarget.provider.budget?.currency ??
            'USD'
          }
          onOpenChange={(open) => {
            if (!open) setModelDialogTarget(null)
          }}
          onSave={(nextModel) => upsertProviderModel(modelDialogTarget.provider, nextModel)}
          onDelete={(modelId) => deleteProviderModel(modelDialogTarget.provider, modelId)}
        />
      )}

      {syncTarget && (
        <SyncModelsDialog
          open
          providerId={syncTarget.provider.id}
          providerName={syncTarget.provider.name}
          preview={syncTarget.preview}
          loading={syncTarget.loading}
          error={syncTarget.error}
          onOpenChange={(open) => {
            if (!open) setSyncTarget(null)
          }}
          onApply={async (input) => {
            await providerActions.applyModelSync(input)
            await reloadHostProvidersList(hostId)
            toast(t('providers.toast.modelsSynced'))
          }}
        />
      )}

      {removeTarget && (
        <RemoveProviderConfirmDialog
          provider={removeTarget}
          open
          onOpenChange={(open) => {
            if (!open) setRemoveTarget(null)
          }}
          onConfirm={async () => {
            const removedId = removeTarget.id
            await providerActions.removeProvider(removedId)
            if (expandedId === removedId) setExpandedId(null)
            await reloadHostProvidersList(hostId)
            await reloadAgentProviderConfig(hostId, status.id)
            void refreshDiscovered()
            toast(t('providers.toast.providerRemoved'))
          }}
        />
      )}

      {importing && (
        <ImportConfigProviderDialog
          open
          onOpenChange={(open) => {
            if (!open) setImporting(null)
          }}
          agentName={status.name}
          entry={importing}
          onImported={() => {
            setImporting(null)
            toast(t('providers.toast.providerAdded'))
            void reloadHostProvidersList(hostId)
            void reloadAgentProviderConfig(hostId, status.id)
            void refreshDiscovered()
          }}
        />
      )}
    </>
  )
}

function compactHomePath(filePath: string, fallback: string): string {
  const match = /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)([\\/].+)$/.exec(
    filePath,
  )
  if (match) return `~${match[1].replace(/\\/g, '/')}`
  return fallback
}

export function ImportConfigProviderDialog({
  open,
  onOpenChange,
  agentName,
  entry,
  onImported,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  agentName: string
  entry: DiscoveredConfigProvider
  onImported: (provider: ModelProvider) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { request } = useHostScope()
  const nameId = useId()
  const defaultName =
    entry.matchedProviderName ?? entry.matchedPresetName ?? entry.configKey ?? entry.hostLabel
  const [name, setName] = useState(defaultName)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleImport = async (): Promise<void> => {
    setError(null)
    setSaving(true)
    try {
      const result = await request('providers.import', {
        agentId: entry.agentId,
        discoveredId: entry.id,
        name: name.trim() || defaultName,
        bindAgent: true,
      })
      onImported(result.provider)
    } catch (e: unknown) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const displayPath = compactHomePath(entry.sourceFile, entry.sourceFileName)
  const description = entry.matchedPresetName
    ? t('providers.discovered.dialog.descriptionRecognized', {
        agent: agentName,
        path: displayPath,
        preset: entry.matchedPresetName,
      })
    : t('providers.discovered.dialog.descriptionGeneric', {
        agent: agentName,
        path: displayPath,
      })

  const keySummary = entry.keyFound
    ? entry.keyLast4
      ? entry.keyField
        ? t('providers.discovered.dialog.keyFound', {
            last4: entry.keyLast4,
            env: entry.keyField,
          })
        : t('providers.discovered.dialog.keyFoundNoEnv', { last4: entry.keyLast4 })
      : t('providers.discovered.dialog.keyFoundShort')
    : entry.isLocal
      ? t('agents.modelProviders.importLocalNoKey')
      : t('providers.discovered.dialog.keyMissing')

  const modelSummary = entry.model
    ? entry.modelField
      ? t('providers.discovered.dialog.modelWithField', {
          model: entry.model,
          field: entry.modelField,
        })
      : entry.fastModel && entry.fastModel !== entry.model
        ? `${entry.model} · ${entry.fastModel}`
        : entry.model
    : null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="sm:max-w-135">
        <SettingsDialogHeader title={t('providers.discovered.dialog.title')}>
          {description}
        </SettingsDialogHeader>
        <SettingsDialogBody className="grid gap-3.5">
          <dl className="kettu-sd__facts kmp-facts">
            <div className="kettu-sd__fact">
              <dt>{t('providers.discovered.dialog.address')}</dt>
              <dd data-selectable="" className="k-mono">
                {entry.baseUrl}
              </dd>
            </div>
            <div className="kettu-sd__fact">
              <dt>{t('providers.discovered.dialog.key')}</dt>
              <dd>{keySummary}</dd>
            </div>
            <div className="kettu-sd__fact">
              <dt>{t('agents.modelProviders.factProtocol')}</dt>
              <dd>{protocolDisplayName(entry.protocol)}</dd>
            </div>
            {modelSummary && (
              <div className="kettu-sd__fact">
                <dt>{t('providers.discovered.dialog.model')}</dt>
                <dd className="k-mono">{modelSummary}</dd>
              </div>
            )}
          </dl>

          {entry.matchedProviderId ? (
            <div className="kmp-result" data-tone="ok">
              <Icon icon={CheckmarkCircle02Icon} size={16} />
              <span>
                <b>
                  {t('agents.modelProviders.importMatchedTitle', {
                    name: entry.matchedProviderName ?? defaultName,
                  })}
                </b>
                <small>{t('agents.modelProviders.importMatchedHint')}</small>
              </span>
            </div>
          ) : (
            <SettingsField label={t('providers.discovered.dialog.nameLabel')} htmlFor={nameId}>
              <input
                id={nameId}
                type="text"
                className={DIALOG_FIELD}
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </SettingsField>
          )}

          <p className="text-xs leading-relaxed text-secondary">
            {t('providers.discovered.dialog.readOnlyNote')}
          </p>

          <ControlError error={error} wrap />
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <SetButton variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
            {t('common:actions.cancel')}
          </SetButton>
          <SetButton
            variant="primary"
            loading={saving}
            disabled={!entry.matchedProviderId && !name.trim()}
            onClick={() => void handleImport()}
          >
            {t('providers.discovered.dialog.confirm')}
          </SetButton>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}
