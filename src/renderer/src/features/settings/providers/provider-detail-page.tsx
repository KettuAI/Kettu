// Provider detail page: compact hero, family-row model picker with sync/add/batch select,
// connection card (API key, 3 protocol rows with last results, balance or dashboard link,
// error alert when unhealthy), and Remove action. No "Used in" section.

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Add01Icon,
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  MoreHorizontalIcon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isProviderKeyQuota, resolveConvertedProtocolProbe } from '@shared/agent-providers'
import { providerQuotaSourceKey } from '@shared/external-quotas'
import {
  applyProviderModelDelete,
  applyProviderModelToggle,
  applyProviderModelUpsert,
  applyProviderModelsBatchInvert,
  applyProviderModelsBatchSet,
} from '@shared/provider-mutation-queue'
import {
  PROVIDER_PROTOCOLS,
  providerProtocols,
  type ModelProvider,
  type ProviderModel,
  type ProviderPreset,
  type ProviderPresetRoute,
  type ProviderProtocol,
  type ProviderProtocolTestResult,
  type ProviderSyncModelsResult,
} from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { useRefresh } from '@renderer/components/refresh'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { useConnectionStore } from '@renderer/stores/connection'
import { refreshExternalQuotas, useHostExternalQuotas } from '@renderer/stores/external-quotas'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  loadHostProviders,
  useHostProviders,
  useProvidersActions,
} from '@renderer/stores/providers'
import { setUsageView } from '@renderer/stores/usage'
import { openProviderSettings, openUsage } from '@renderer/stores/view'
import { ControlError, IconAction, SetButton, WindowRevokedNotice } from '../controls'
import { EmptyCard, PendingCard } from '../rows'
import {
  activePresetEndpointHint,
  enabledModelsCount,
  filterProviderModels,
  formatCurrencyAmount,
  hostOfEndpoints,
  openExternalUrl,
  presetConsoleName,
  presetRouteDisplayName,
  protocolBrandId,
  protocolShortName,
  providerErrorKindOf,
  resolveActivePresetRoute,
  shortEndpointUrl,
  type ModelPickerFilterTab,
} from './helpers'
import { useBalanceAge } from './balance-age'
import { ModelFamilyPicker } from './model-family-picker'
import {
  ConvertedProtocolStatus,
  EndpointHintTooltip,
  ProviderErrorAlert,
  UnconfirmedKeyAlert,
} from './provider-alert'
import {
  EditEndpointsDialog,
  ModelMetaDialog,
  RemoveProviderConfirmDialog,
  SyncModelsDialog,
  UpdateKeyDialog,
} from './provider-detail-dialogs'

export function ProviderDetailPage({ providerId }: { providerId: string }) {
  const { t } = useTranslation('settings')
  const { hostId, request } = useHostScope()
  const state = useHostProviders(hostId)
  const connectionRevoked = useConnectionStore((s) => s.agentHost === 'revoked')
  const windowRevoked = state.windowRevoked || connectionRevoked
  const actions = useProvidersActions()

  useEffect(() => {
    if (!state.loaded && !state.loading) {
      void loadHostProviders({ hostId, request })
    }
  }, [hostId, request, state.loaded, state.loading])

  useEffect(() => {
    void actions.refreshModels({ providerIds: [providerId] }).catch(() => {})
  }, [actions, providerId])

  const provider = useMemo(
    () => state.providers.find((item) => item.id === providerId) ?? null,
    [state.providers, providerId],
  )
  const presetId = provider?.presetId ?? null
  const preset = useMemo(
    () => (presetId ? (state.presets?.presets.find((p) => p.id === presetId) ?? null) : null),
    [state.presets, presetId],
  )

  if (!state.loaded && state.loading) {
    return <PendingCard label={t('sections.providers')} />
  }

  if (!provider) {
    return (
      <div>
        <button type="button" className="k-back" onClick={() => openProviderSettings(null)}>
          <Icon icon={ArrowLeft01Icon} size={14} />
          {t('providers.detail.back')}
        </button>
        {windowRevoked ? (
          <WindowRevokedNotice className="kmp-detail-alert" />
        ) : (
          <EmptyCard title={t('providers.list.empty')} />
        )}
      </div>
    )
  }

  return (
    <ProviderDetailBody
      key={provider.id}
      provider={provider}
      preset={preset}
      actions={actions}
      windowRevoked={windowRevoked}
    />
  )
}

function ProviderDetailBody({
  provider,
  preset,
  actions,
  windowRevoked,
}: {
  provider: ModelProvider
  preset: ProviderPreset | null
  actions: ReturnType<typeof useProvidersActions>
  windowRevoked: boolean
}) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const now = useNow()
  const testRefresh = useRefresh()
  const balanceRefresh = useRefresh()
  const externalQuotas = useHostExternalQuotas(scope.hostId)
  const quotaSourceKey = providerQuotaSourceKey(provider.id)
  const quotaSource =
    externalQuotas.snapshot?.sources.find((s) => s.sourceKey === quotaSourceKey) ?? null
  const quotaCardCount =
    externalQuotas.snapshot?.cards.filter((c) => c.sourceKey === quotaSourceKey).length ?? 0
  const hasQuotaSpec = Boolean(provider.quotaSpec && provider.quotaSpec.mode !== 'off')

  const [actionError, setActionError] = useState<string | null>(null)
  const [keyDialogOpen, setKeyDialogOpen] = useState(false)
  const [endpointsDialogOpen, setEndpointsDialogOpen] = useState(false)
  const [modelDialogTarget, setModelDialogTarget] = useState<{
    open: boolean
    model: ProviderModel | null
  }>({ open: false, model: null })
  const [syncOpen, setSyncOpen] = useState(false)
  const [syncLoading, setSyncLoading] = useState(false)
  const [syncPreview, setSyncPreview] = useState<ProviderSyncModelsResult | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [modelQuery, setModelQuery] = useState('')
  const [modelTab, setModelTab] = useState<ModelPickerFilterTab>('all')
  const mountedRef = useRef(true)
  const syncSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      syncSeqRef.current += 1
    }
  }, [])

  const currency =
    provider.currency ?? provider.balance?.currency ?? provider.budget?.currency ?? 'USD'
  const hostLabel = hostOfEndpoints(provider.endpoints)
  const endpointHint = activePresetEndpointHint(preset, provider.endpoints)
  const isPreset = provider.kind === 'preset' || provider.presetId !== null
  const enabledCount = enabledModelsCount(provider.models)
  const totalCount = provider.models.length
  const errorKind = providerErrorKindOf(provider)
  const consoleLabel = preset ? presetConsoleName(preset) : provider.name

  const testedAgoLabel =
    provider.status.checkedAt !== null
      ? now - provider.status.checkedAt < 60_000
        ? t('providers.detail.testedJustNow')
        : t('providers.detail.testedAgo', { ago: mediumAgo(provider.status.checkedAt, now) })
      : null

  const heroStatusTone: 'ok' | 'warn' | 'bad' | 'idle' =
    provider.key.unconfirmed || (provider.status.state === 'unreachable' && provider.isLocal)
      ? 'warn'
      : provider.status.state === 'auth_error' ||
          provider.status.state === 'error' ||
          provider.status.state === 'unreachable'
        ? 'bad'
        : provider.status.state === 'unknown'
          ? 'idle'
          : 'ok'

  const heroStatusText = (() => {
    if (provider.key.unconfirmed) return t('providers.list.statusKeyUnconfirmed')
    if (provider.status.state === 'unreachable' && provider.isLocal) {
      return t('providers.list.statusLocalDown')
    }
    if (provider.status.state === 'auth_error') {
      return t('providers.list.statusAuthError')
    }
    if (provider.status.state === 'unreachable') {
      return t('providers.list.statusUnreachable')
    }
    if (provider.status.state === 'error') {
      return t('providers.list.statusError')
    }
    if (provider.status.state === 'unknown') {
      return t('providers.list.statusUntested')
    }
    return testedAgoLabel
      ? `${t('providers.list.statusConnected')} · ${testedAgoLabel}`
      : t('providers.list.statusConnected')
  })()

  const activePresetRoute = useMemo(
    () => resolveActivePresetRoute(preset, provider.endpoints, provider.routeId),
    [preset, provider.endpoints, provider.routeId],
  )

  const handleSelectRoute = (route: ProviderPresetRoute) => {
    if (activePresetRoute?.id === route.id) return
    setActionError(null)
    void testRefresh
      .run(async () => {
        const updated = await actions.updateProvider(provider.id, {
          routeId: route.id,
          endpoints: { ...route.endpoints },
        })
        if (!updated.key.unconfirmed && (provider.key.set || provider.isLocal)) {
          await actions.test({ providerId: provider.id })
        }
        await actions.refresh()
      })
      .catch((e: unknown) => setActionError(errorMessage(e)))
  }

  const runConnectionTest = () => {
    setActionError(null)
    void testRefresh
      .run(async () => {
        await actions.test({ providerId: provider.id })
        await actions.refresh()
      })
      .catch((e: unknown) => setActionError(errorMessage(e)))
  }

  const runBalanceRefresh = () => {
    setActionError(null)
    void balanceRefresh
      .run(() => actions.refreshBalance(provider.id))
      .catch((e: unknown) => setActionError(errorMessage(e)))
  }

  const openSync = () => {
    const seq = ++syncSeqRef.current
    setSyncOpen(true)
    setSyncLoading(true)
    setSyncPreview(null)
    setSyncError(null)
    void actions
      .syncModels(provider.id)
      .then((preview) => {
        if (mountedRef.current && syncSeqRef.current === seq) setSyncPreview(preview)
      })
      .catch((e: unknown) => {
        if (mountedRef.current && syncSeqRef.current === seq) setSyncError(errorMessage(e))
      })
      .finally(() => {
        if (mountedRef.current && syncSeqRef.current === seq) setSyncLoading(false)
      })
  }

  const toggleModelEnabled = (modelId: string, enabled: boolean) => {
    setActionError(null)
    void actions
      .updateProviderModels(
        provider.id,
        (models) => applyProviderModelToggle(models, modelId, enabled),
        provider,
      )
      .catch((e: unknown) => setActionError(errorMessage(e)))
  }

  const batchSetModelsEnabled = (modelIds: readonly string[], enabled: boolean) => {
    setActionError(null)
    void actions
      .updateProviderModels(
        provider.id,
        (models) => applyProviderModelsBatchSet(models, modelIds, enabled),
        provider,
      )
      .catch((e: unknown) => setActionError(errorMessage(e)))
  }

  const batchInvertModels = (modelIds: readonly string[]) => {
    setActionError(null)
    void actions
      .updateProviderModels(
        provider.id,
        (models) => applyProviderModelsBatchInvert(models, modelIds),
        provider,
      )
      .catch((e: unknown) => setActionError(errorMessage(e)))
  }

  const upsertModel = async (nextModel: ProviderModel) => {
    await actions.updateProviderModels(
      provider.id,
      (models) => applyProviderModelUpsert(models, nextModel),
      provider,
    )
  }

  const deleteModel = async (modelId: string) => {
    await actions.updateProviderModels(
      provider.id,
      (models) => applyProviderModelDelete(models, modelId),
      provider,
    )
  }

  const maskedKey = (() => {
    if (!provider.key.set) {
      return provider.isLocal
        ? t('providers.detail.connection.keyNotNeeded')
        : t('providers.detail.connection.keyUnset')
    }
    const prefix = provider.presetId === 'openai' ? 'sk-proj-' : 'sk-'
    return `${prefix}••••${provider.key.last4 ?? '••••'}`
  })()

  const balance = provider.balance
  const balanceAge = useBalanceAge(balance)
  const hasBalanceApi = !provider.isLocal && provider.balanceSpec !== null
  const dashboardUrl = preset?.dashboardUrl || preset?.keyUrl || null
  const isTesting = testRefresh.phase === 'turning'
  const effectiveProtocolResults = useMemo<Partial<
    Record<ProviderProtocol, ProviderProtocolTestResult>
  > | null>(() => {
    if (provider.status.protocols) return provider.status.protocols
    if (provider.status.state !== 'connected') return null
    const synthetic: Partial<Record<ProviderProtocol, ProviderProtocolTestResult>> = {}
    for (const proto of providerProtocols(provider)) {
      synthetic[proto] = {
        protocol: proto,
        status: 'ok',
        url: provider.endpoints[proto] ?? null,
        latencyMs: provider.status.latencyMs,
      }
    }
    return Object.keys(synthetic).length > 0 ? synthetic : null
  }, [provider])

  const allSelected = totalCount > 0 && enabledCount === totalCount
  const newModelsCount = useMemo(
    () => provider.models.filter((m) => m.isNew).length,
    [provider.models],
  )
  const effectiveModelTab: ModelPickerFilterTab =
    modelTab === 'new' && newModelsCount === 0 ? 'all' : modelTab
  const targetModels = useMemo(
    () => filterProviderModels(provider.models, modelQuery, effectiveModelTab),
    [provider.models, modelQuery, effectiveModelTab],
  )
  const allTargetSelected = targetModels.length > 0 && targetModels.every((m) => m.enabled)

  return (
    <div className="kmp-detail">
      <button type="button" className="k-back" onClick={() => openProviderSettings(null)}>
        <Icon icon={ArrowLeft01Icon} size={14} />
        {t('providers.detail.back')}
      </button>

      {windowRevoked && <WindowRevokedNotice className="kmp-detail-alert" />}

      {/* Compact hero */}
      <header className="kmp-hero">
        <ProviderMark
          id={provider.icon || provider.presetId || provider.id}
          name={provider.name}
          isLocal={provider.isLocal}
          size={40}
          boxSize={40}
        />
        <div className="kmp-hero__t">
          <h1>{provider.name}</h1>
          {hostLabel && (
            <p className="kmp-host-line">
              <span className="k-mono kmp-host-line__text">{hostLabel}</span>
              {endpointHint && <EndpointHintTooltip hint={endpointHint} />}
            </p>
          )}
        </div>
        <span className="kmp-hero__end">
          <span className="kmp-st" data-tone={heroStatusTone}>
            <i />
            {heroStatusText}
          </span>
          <SetButton
            size="sm"
            loading={isTesting}
            disabled={provider.key.unconfirmed}
            onClick={runConnectionTest}
          >
            {t('providers.test.testBtn')}
          </SetButton>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  className="ui-buttonc"
                  data-variant="ghost"
                  data-size="md"
                  data-icon-only="true"
                  aria-label={t('providers.detail.moreActions')}
                >
                  <span className="ui-buttonc__icon" aria-hidden="true">
                    <Icon icon={MoreHorizontalIcon} size={16} />
                  </span>
                </button>
              }
            />
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => setEndpointsDialogOpen(true)}>
                {t('providers.detail.connection.editEndpoints')}
              </DropdownMenuItem>
              {totalCount > 1 && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() =>
                      batchSetModelsEnabled(
                        provider.models.map((m) => m.id),
                        !allSelected,
                      )
                    }
                  >
                    {allSelected
                      ? t('providers.models.deselectAll')
                      : t('providers.models.selectAll')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => batchInvertModels(provider.models.map((m) => m.id))}
                  >
                    {t('providers.models.invertSelection')}
                  </DropdownMenuItem>
                </>
              )}
              {isPreset && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuCheckboxItem
                    checked={provider.followPresetUpdates}
                    onCheckedChange={(checked) => {
                      void actions
                        .updateProvider(provider.id, { followPresetUpdates: checked === true })
                        .catch((e: unknown) => setActionError(errorMessage(e)))
                    }}
                  >
                    {t('providers.detail.connection.followPreset')}
                  </DropdownMenuCheckboxItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </header>

      <ControlError error={actionError} wrap />

      {provider.key.unconfirmed && (
        <div className="kmp-detail-alert">
          <UnconfirmedKeyAlert
            endpoints={provider.endpoints}
            onConfirm={async () => {
              setActionError(null)
              try {
                await actions.confirmKey(provider)
                if (mountedRef.current) runConnectionTest()
              } catch (e) {
                if (mountedRef.current) setActionError(errorMessage(e))
              }
            }}
            onReplace={() => setKeyDialogOpen(true)}
          />
        </div>
      )}

      {/* Models section */}
      <section className="kmp-sec" aria-label={t('providers.detail.models.group')}>
        <div className="kmp-sec__h">
          <h2>
            {t('providers.detail.models.group')}
            <small>
              {t('providers.models.inMenuCount', { selected: enabledCount, total: totalCount })}
            </small>
          </h2>
          <span className="kmp-sec__act">
            {totalCount > 0 && (
              <>
                <SetButton
                  variant="ghost"
                  size="sm"
                  disabled={targetModels.length === 0}
                  onClick={() =>
                    batchSetModelsEnabled(
                      targetModels.map((m) => m.id),
                      !allTargetSelected,
                    )
                  }
                >
                  {allTargetSelected
                    ? t('providers.models.deselectAllShort')
                    : t('providers.models.selectAllShort')}
                </SetButton>
                <SetButton
                  variant="ghost"
                  size="sm"
                  disabled={targetModels.length === 0}
                  onClick={() => batchInvertModels(targetModels.map((m) => m.id))}
                >
                  {t('providers.models.invertShort')}
                </SetButton>
                <span className="kmp-sec__sep" aria-hidden="true" />
              </>
            )}
            <SetButton
              variant="ghost"
              size="sm"
              icon={<Icon icon={RefreshIcon} size={14} />}
              onClick={openSync}
            >
              {t('providers.detail.models.sync')}
            </SetButton>
            <SetButton
              variant="ghost"
              size="sm"
              icon={<Icon icon={Add01Icon} size={14} />}
              onClick={() => setModelDialogTarget({ open: true, model: null })}
            >
              {t('providers.detail.models.addId')}
            </SetButton>
          </span>
        </div>
        <div className="kmp-card kmp-card--models">
          <ModelFamilyPicker
            models={provider.models}
            defaultBrandKey={provider.icon || provider.presetId || null}
            showLegend={totalCount > 0}
            query={modelQuery}
            onQueryChange={setModelQuery}
            tab={effectiveModelTab}
            onTabChange={setModelTab}
            onToggleModel={toggleModelEnabled}
            onBatchSetEnabled={batchSetModelsEnabled}
            onBatchInvert={batchInvertModels}
            onEditModel={(model) => setModelDialogTarget({ open: true, model })}
          />
        </div>
      </section>

      {/* Connection section */}
      <section className="kmp-sec" aria-label={t('providers.detail.connection.group')}>
        <div className="kmp-sec__h">
          <h2>
            {t('providers.detail.connection.group')}
            {testedAgoLabel && <small>{testedAgoLabel}</small>}
          </h2>
          <span className="kmp-sec__act">
            <SetButton variant="ghost" size="sm" onClick={() => setEndpointsDialogOpen(true)}>
              {t('providers.detail.connection.editEndpoints')}
            </SetButton>
          </span>
        </div>

        {errorKind && !provider.key.unconfirmed && (
          <div className="kmp-detail-alert">
            <ProviderErrorAlert
              errorKind={errorKind}
              httpStatus={provider.status.httpStatus}
              rawMessage={provider.status.error}
              providerName={provider.name}
              consoleName={consoleLabel}
              consoleUrl={preset?.keyUrl}
              dashboardUrl={dashboardUrl}
              isLocal={provider.isLocal}
              retrying={isTesting}
              onRetry={runConnectionTest}
              onChangeKey={() => setKeyDialogOpen(true)}
              onEditAddress={() => setEndpointsDialogOpen(true)}
            />
          </div>
        )}

        <div className="kmp-card">
          {/* Row 1: API Key */}
          <div className="kmp-row">
            <span className="kmp-row__l">{t('providers.detail.connection.apiKey')}</span>
            <span className="kmp-row__r">
              <span className={provider.key.set ? 'kmp-meta k-mono' : 'kmp-meta'}>{maskedKey}</span>
              <SetButton size="sm" onClick={() => setKeyDialogOpen(true)}>
                {t(
                  provider.key.set
                    ? 'providers.detail.connection.replaceKey'
                    : 'providers.detail.connection.setKey',
                )}
              </SetButton>
            </span>
          </div>

          {/* Optional Row: Multi-route selector (e.g. China Accelerated vs CF Accelerated) */}
          {preset?.routes && preset.routes.length > 1 && (
            <div className="kmp-row">
              <span className="kmp-row__l">{t('providers.detail.connection.route')}</span>
              <span className="kmp-row__r">
                {!activePresetRoute && (
                  <span className="kmp-meta">{t('providers.detail.connection.routeCustom')}</span>
                )}
                <div
                  className="kmp-routes kmp-routes--compact"
                  role="group"
                  aria-label={t('providers.detail.connection.route')}
                >
                  {preset.routes.map((route) => {
                    const active = activePresetRoute?.id === route.id
                    return (
                      <button
                        key={route.id}
                        type="button"
                        className="kmp-routes__btn"
                        aria-pressed={active}
                        disabled={isTesting}
                        onClick={() => handleSelectRoute(route)}
                      >
                        <span>{presetRouteDisplayName(route)}</span>
                      </button>
                    )
                  })}
                </div>
              </span>
            </div>
          )}

          {/* Rows 2-5: Per-protocol endpoints and last test status */}
          {PROVIDER_PROTOCOLS.map((proto) => {
            const url = provider.endpoints[proto]
            const protoRes = effectiveProtocolResults?.[proto]
            const nativeUrlLabel = shortEndpointUrl(url)
            const converted = isTesting
              ? null
              : resolveConvertedProtocolProbe(proto, effectiveProtocolResults)

            let resNode: React.ReactNode
            if (isTesting) {
              if (!url) {
                resNode = (
                  <span className="kmp-res" data-s="idle">
                    {t('providers.test.notOfferedConverted')}
                  </span>
                )
              } else {
                resNode = (
                  <span className="kmp-res" data-s="testing">
                    <Spinner aria-hidden className="size-3" />
                  </span>
                )
              }
            } else if (protoRes?.status === 'ok') {
              resNode = (
                <span className="kmp-res kmp-res--ms" data-s="ok">
                  <Icon icon={Tick02Icon} size={12} />
                  {protoRes.latencyMs !== null
                    ? `${protoRes.latencyMs} ms`
                    : t('providers.test.okShort')}
                </span>
              )
            } else if (converted) {
              resNode = (
                <ConvertedProtocolStatus
                  upstream={converted.upstream}
                  latencyMs={converted.latencyMs}
                  nativeResult={protoRes}
                  nativeEndpointLabel={nativeUrlLabel}
                />
              )
            } else if (!url) {
              resNode = (
                <span className="kmp-res" data-s="idle">
                  {t('providers.test.notOfferedConverted')}
                </span>
              )
            } else if (protoRes?.status === 'skipped') {
              resNode = (
                <span className="kmp-res" data-s="idle">
                  {t('providers.test.skipped')}
                </span>
              )
            } else if (protoRes?.status === 'unsupported') {
              resNode = (
                <span className="kmp-res" data-s="idle">
                  {t('providers.test.notOfferedConverted')}
                </span>
              )
            } else if (protoRes?.status === 'error') {
              const errLabel = protoRes.httpStatus
                ? String(protoRes.httpStatus)
                : protoRes.errorKind === 'timeout'
                  ? t('providers.test.timeoutShort')
                  : protoRes.errorKind === 'not_running'
                    ? t('providers.test.notRunningShort')
                    : t('providers.test.failedShort')
              resNode = (
                <span className="kmp-res" data-s="err" title={protoRes.error ?? undefined}>
                  <Icon icon={Cancel01Icon} size={12} />
                  {errLabel}
                </span>
              )
            } else {
              resNode = (
                <span className="kmp-res" data-s="idle">
                  {t('providers.test.untested')}
                </span>
              )
            }

            return (
              <div key={proto} className="kmp-row">
                <span className="kmp-row__l">
                  <ProviderMark id={protocolBrandId(proto)} size={16} boxSize={16} />
                  {protocolShortName(proto)}
                </span>
                <span className="kmp-row__r">
                  <span className={converted ? 'kmp-meta kmp-meta--via' : 'kmp-meta k-mono'}>
                    {converted
                      ? t('providers.test.viaProtocol', {
                          protocol: protocolShortName(converted.upstream),
                        })
                      : nativeUrlLabel}
                  </span>
                  {resNode}
                </span>
              </div>
            )
          })}

          {/* Row 5: Balance or API key quota (or "doesn't offer balance API" + console link for non-local providers) */}
          {!provider.isLocal &&
            (() => {
              const isKeyQuota = hasBalanceApi && isProviderKeyQuota(balance, provider.balanceSpec)
              return (
                <div className="kmp-row">
                  <span className="kmp-row__l">
                    {t(
                      isKeyQuota
                        ? 'providers.detail.balance.keyQuotaGroup'
                        : 'providers.detail.balance.group',
                    )}
                  </span>
                  <span className="kmp-row__r">
                    {hasBalanceApi ? (
                      <>
                        {balance?.unlimited ? (
                          <>
                            <span className="kmp-num">
                              {t('providers.detail.balance.keyUnlimitedShort')}
                            </span>
                            <span className="kmp-meta">
                              {t('providers.detail.balance.keyUnlimitedHint')}
                            </span>
                            {dashboardUrl && (
                              <button
                                type="button"
                                className="kmp-link"
                                onClick={() => openExternalUrl(dashboardUrl)}
                              >
                                {t('providers.detail.balance.viewAccountBalance')}
                                <Icon icon={ArrowUpRight01Icon} size={12} />
                              </button>
                            )}
                          </>
                        ) : balance && balance.total !== null ? (
                          <span className="kmp-num">
                            {formatCurrencyAmount(balance.total, balance.currency)}
                          </span>
                        ) : balance?.error ? (
                          <span className="kmp-meta kmp-warn">{balance.error}</span>
                        ) : (
                          <span className="kmp-faint">—</span>
                        )}
                        {balance && (balance.unlimited || balance.total !== null) && (
                          <span
                            className="kmp-meta kmp-bal__age"
                            data-stale={balance.error ? '' : undefined}
                            title={balance.error ?? undefined}
                          >
                            {balanceAge}
                          </span>
                        )}
                        <IconAction
                          label={t(
                            isKeyQuota
                              ? 'providers.detail.balance.refreshKeyQuota'
                              : 'providers.detail.balance.refresh',
                          )}
                          icon={RefreshIcon}
                          busy={balanceRefresh.phase === 'turning'}
                          onClick={runBalanceRefresh}
                        />
                      </>
                    ) : dashboardUrl ? (
                      <>
                        <span className="kmp-meta">
                          {t('providers.detail.balance.noBalanceApi', { name: provider.name })}
                        </span>
                        <button
                          type="button"
                          className="kmp-link"
                          onClick={() => openExternalUrl(dashboardUrl)}
                        >
                          {t('providers.detail.balance.openDashboard', { name: consoleLabel })}
                          <Icon icon={ArrowUpRight01Icon} size={12} />
                        </button>
                      </>
                    ) : (
                      <>
                        <span className="kmp-meta">
                          {t('providers.detail.balance.notConfigured')}
                        </span>
                        <button
                          type="button"
                          className="kmp-link"
                          onClick={() => setEndpointsDialogOpen(true)}
                        >
                          {t('providers.detail.balance.configure')}
                        </button>
                      </>
                    )}
                  </span>
                </div>
              )
            })()}

          {/* Row 6: Open HTTP plan quota query (also supported for explicit local/loopback gateways) */}
          <div className="kmp-row">
            <span className="kmp-row__l">{t('providers.detail.quota.group')}</span>
            <span className="kmp-row__r">
              {hasQuotaSpec ? (
                <>
                  {quotaSource?.state === 'error' ? (
                    <span className="kmp-meta kmp-warn" title={quotaSource.error ?? undefined}>
                      {quotaSource.error || t('providers.test.failedShort')}
                    </span>
                  ) : quotaCardCount > 0 ? (
                    <span className="kmp-num">
                      {t('providers.detail.quota.cardsCount', { count: quotaCardCount })}
                    </span>
                  ) : (
                    <span className="kmp-meta">
                      {provider.quotaSpec?.mode === 'kettu-v1'
                        ? t('providers.add.quotaModeCustom')
                        : t('providers.add.quotaModeAuto')}
                    </span>
                  )}
                  <button
                    type="button"
                    className="kmp-link"
                    onClick={() => {
                      setUsageView('quota')
                      openUsage()
                    }}
                  >
                    {t('providers.detail.quota.openUsage')}
                    <Icon icon={ArrowUpRight01Icon} size={12} />
                  </button>
                  <IconAction
                    label={t('providers.detail.quota.refresh')}
                    icon={RefreshIcon}
                    busy={externalQuotas.loading}
                    onClick={() =>
                      void refreshExternalQuotas(scope.hostId, {
                        sourceKey: quotaSourceKey,
                        force: true,
                      })
                    }
                  />
                </>
              ) : (
                <>
                  <span className="kmp-meta">{t('providers.detail.quota.notConfigured')}</span>
                  <button
                    type="button"
                    className="kmp-link"
                    onClick={() => setEndpointsDialogOpen(true)}
                  >
                    {t('providers.detail.balance.configure')}
                  </button>
                </>
              )}
            </span>
          </div>
        </div>
      </section>

      {/* Plain danger link button at bottom */}
      <button type="button" className="kmp-danger" onClick={() => setRemoveOpen(true)}>
        {t('providers.detail.remove.namedButton', { name: provider.name })}
      </button>

      <SyncModelsDialog
        open={syncOpen}
        providerId={provider.id}
        providerName={provider.name}
        preview={syncPreview}
        loading={syncLoading}
        error={syncError}
        onOpenChange={setSyncOpen}
        onApply={async (input) => {
          await actions.applyModelSync(input)
          if (mountedRef.current) toast(t('providers.toast.modelsSynced'))
        }}
      />

      <UpdateKeyDialog
        open={keyDialogOpen}
        provider={provider}
        onOpenChange={setKeyDialogOpen}
        onSetKey={async (apiKey) => {
          await actions.setKey(provider.id, apiKey)
          void actions
            .test({ providerId: provider.id })
            .then(() => actions.refresh())
            .catch(() => {})
        }}
        onClearKey={async () => {
          await actions.clearKey(provider.id)
        }}
      />

      <EditEndpointsDialog
        open={endpointsDialogOpen}
        provider={provider}
        presetBalanceReader={preset?.balance?.reader ?? null}
        onOpenChange={setEndpointsDialogOpen}
        onSave={async (patch) => {
          await actions.updateProvider(provider.id, patch)
          void actions
            .test({
              providerId: provider.id,
              ...(patch.balanceSpec !== undefined ? { balanceSpec: patch.balanceSpec } : {}),
              ...(patch.quotaSpec !== undefined ? { quotaSpec: patch.quotaSpec } : {}),
            })
            .then(() => actions.refresh())
            .catch(() => {})
        }}
      />

      <ModelMetaDialog
        open={modelDialogTarget.open}
        model={modelDialogTarget.model}
        defaultCurrency={currency}
        onOpenChange={(next) => setModelDialogTarget((prev) => ({ ...prev, open: next }))}
        onSave={upsertModel}
        onDelete={deleteModel}
      />

      <RemoveProviderConfirmDialog
        provider={provider}
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        onConfirm={async () => {
          await actions.removeProvider(provider.id)
          if (!mountedRef.current) return
          toast(t('providers.toast.providerRemoved'))
          openProviderSettings(null)
        }}
      />
    </div>
  )
}
