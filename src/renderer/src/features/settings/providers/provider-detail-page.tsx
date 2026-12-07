import { useEffect, useMemo, useState } from 'react'
import { Add01Icon, ArrowUpRight01Icon, Edit02Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentProviderBinding } from '@shared/agent-providers'
import type {
  ModelProvider,
  ProviderBalancePart,
  ProviderModel,
  ProviderSyncModelsResult,
} from '@shared/providers'
import type { AgentId } from '@shared/thread'
import type { GatewaySourceRow, GatewayUsageSummary } from '@shared/usage'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentTile } from '@renderer/components/agents/agent-mark'
import { useRefresh } from '@renderer/components/refresh'
import { toast } from '@renderer/components/ui/toast'
import { monthWindow } from '@renderer/features/usage/currency'
import { balanceLabel, exactCount, mediumAgo, tokens } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  loadHostProviders,
  useHostProviders,
  useProvidersActions,
} from '@renderer/stores/providers'
import { setUsageFilters } from '@renderer/stores/usage'
import { openAgentSettings, openProviderSettings, openUsage } from '@renderer/stores/view'
import {
  ControlError,
  DangerButton,
  IconAction,
  SetButton,
  SetInput,
  SettingSwitch,
} from '../controls'
import {
  EmptyCard,
  Group,
  GroupLabel,
  ItemLine,
  ItemPageHeader,
  ItemRow,
  PendingCard,
  RowFrame,
  RowGroup,
  RowText,
} from '../rows'
import {
  currencyUnitCode,
  formatContextWindow,
  formatCurrencyAmount,
  formatModelPriceAmount,
  hostOfEndpoints,
} from './helpers'
import {
  EditEndpointsDialog,
  ModelMetaDialog,
  RemoveProviderConfirmDialog,
  SyncModelsDialog,
  UpdateKeyDialog,
} from './provider-detail-dialogs'
import { ProviderMark } from './provider-mark'

function budgetUnitLabel(
  currency: string,
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): string {
  const code = currencyUnitCode(currency)
  const unit =
    code === 'CNY'
      ? t('providers.detail.usage.unitCny')
      : code === 'USD'
        ? t('providers.detail.usage.unitUsd')
        : code
  return t('providers.detail.usage.perMonth', { unit })
}

function sourceAmountLabel(
  row: GatewaySourceRow,
  preferredCurrency: string,
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): string {
  const preferred = row.costs[preferredCurrency]
  if (typeof preferred === 'number' && preferred > 0) {
    return formatCurrencyAmount(preferred, preferredCurrency)
  }
  const firstEntry = Object.entries(row.costs).find(
    ([, amount]) => typeof amount === 'number' && amount > 0,
  )
  if (firstEntry) return formatCurrencyAmount(firstEntry[1]!, firstEntry[0])
  return t('providers.detail.usage.requestsCount', { count: exactCount(row.requests) })
}

function sourceDisplayName(
  row: GatewaySourceRow,
  hostId: string | null,
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): string {
  if (row.kind === 'session' && row.agentId) {
    return t('providers.detail.usage.sourceSession', { agent: agentName(row.agentId, hostId) })
  }
  if (row.kind === 'key') {
    return t('providers.detail.usage.sourceKey', {
      name: row.keyName || row.keyId || t('providers.detail.usage.sourceFallback'),
    })
  }
  return t('providers.detail.usage.sourceFallback')
}

function balancePartName(
  part: ProviderBalancePart,
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): string {
  if (part.label) return balanceLabel(part.label)
  if (part.kind === 'topped_up') return t('providers.detail.balance.recharge')
  if (part.kind === 'granted') return t('providers.detail.balance.bonus')
  return t('providers.detail.balance.total')
}

export function ProviderDetailPage({ providerId }: { providerId: string }) {
  const { t } = useTranslation('settings')
  const { hostId, request } = useHostScope()
  const state = useHostProviders(hostId)
  const actions = useProvidersActions()

  useEffect(() => {
    if (!state.loaded && !state.loading) {
      void loadHostProviders({ hostId, request })
    }
  }, [hostId, request, state.loaded, state.loading])

  const provider = useMemo(
    () => state.providers.find((item) => item.id === providerId) ?? null,
    [state.providers, providerId],
  )

  if (!state.loaded && state.loading) {
    return <PendingCard label={t('sections.providers')} />
  }

  if (!provider) {
    return (
      <div>
        <ItemPageHeader
          back={t('providers.detail.back')}
          onBack={() => openProviderSettings(null)}
          item={providerId}
          icon={<ProviderMark id={providerId} size={32} boxSize={42} />}
          title={providerId}
        />
        <EmptyCard title={t('providers.list.empty')} />
      </div>
    )
  }

  return <ProviderDetailBody provider={provider} actions={actions} />
}

function ProviderDetailBody({
  provider,
  actions,
}: {
  provider: ModelProvider
  actions: ReturnType<typeof useProvidersActions>
}) {
  const { t } = useTranslation('settings')
  const { hostId, request } = useHostScope()
  const { configs: agentConfigs } = useHostModelProviders(hostId)
  const usedByBindings = useMemo(() => {
    const rows: Array<{ agentId: AgentId; binding: AgentProviderBinding }> = []
    for (const [rawId, cfg] of Object.entries(agentConfigs)) {
      if (!cfg) continue
      const binding = cfg.bindings.find((b) => b.providerId === provider.id)
      if (binding) rows.push({ agentId: rawId as AgentId, binding })
    }
    return rows
  }, [agentConfigs, provider.id])
  const now = useNow()
  const testRefresh = useRefresh()
  const balanceRefresh = useRefresh()

  const [monthUsage, setMonthUsage] = useState<GatewayUsageSummary | null>(null)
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

  const currentBudgetAmount = provider.budget?.monthlyAmount ?? null
  const [budgetDraft, setBudgetDraft] = useState(
    currentBudgetAmount !== null ? String(currentBudgetAmount) : '',
  )
  const [seenBudget, setSeenBudget] = useState(currentBudgetAmount)
  if (seenBudget !== currentBudgetAmount) {
    setSeenBudget(currentBudgetAmount)
    setBudgetDraft(currentBudgetAmount !== null ? String(currentBudgetAmount) : '')
  }

  const currency =
    provider.currency ?? provider.balance?.currency ?? provider.budget?.currency ?? 'USD'
  const showBalance = !provider.isLocal && provider.balanceSpec !== null
  const showUsage = !provider.isLocal

  useEffect(() => {
    if (!showUsage) return
    let alive = true
    const { from, to } = monthWindow(Date.now())
    void request('usage.gatewaySummary', {
      dayStarts: [from, to],
      from,
      to,
      provider: provider.id,
    })
      .then((summary) => {
        if (alive) setMonthUsage(summary)
      })
      .catch(() => {
        if (alive) setMonthUsage(null)
      })
    return () => {
      alive = false
    }
  }, [hostId, provider.id, request, showUsage])
  const hostLabel = hostOfEndpoints(provider.endpoints)
  const isPreset = provider.kind === 'preset' || provider.presetId !== null

  const subtitle = [
    provider.isLocal
      ? t('providers.detail.sourceLocal')
      : isPreset
        ? t('providers.detail.sourcePreset')
        : t('providers.detail.sourceCustom'),
    hostLabel,
  ]
    .filter(Boolean)
    .join(' · ')

  const stateTone: 'ok' | 'bad' | undefined =
    provider.status.state === 'error' ||
    provider.status.state === 'unreachable' ||
    provider.status.state === 'auth_error'
      ? 'bad'
      : provider.status.state === 'unknown'
        ? undefined
        : 'ok'

  const stateText = (() => {
    if (provider.status.state === 'unreachable' && provider.isLocal) {
      return t('providers.detail.stateLocalDown')
    }
    if (
      provider.status.state === 'error' ||
      provider.status.state === 'unreachable' ||
      provider.status.state === 'auth_error'
    ) {
      return t('providers.detail.stateError', { error: provider.status.error ?? '' })
    }
    if (provider.status.state === 'unknown') {
      return t('providers.detail.stateUntested')
    }
    if (provider.isLocal && provider.status.latencyMs === null) {
      return t('providers.detail.stateLocalRunning')
    }
    if (provider.status.checkedAt !== null && provider.status.latencyMs !== null) {
      return t('providers.detail.stateConnected', {
        ago: mediumAgo(provider.status.checkedAt, now),
        ms: provider.status.latencyMs,
      })
    }
    if (provider.status.latencyMs !== null) {
      return t('providers.detail.stateConnectedNoTime', { ms: provider.status.latencyMs })
    }
    return t('providers.detail.stateConnectedSimple')
  })()

  const runConnectionTest = () => {
    setActionError(null)
    void testRefresh
      .run(async () => {
        const res = await actions.test({ providerId: provider.id })
        await actions.refresh()
        if (res.outcome !== 'ok' && res.message) {
          setActionError(res.message)
        }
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
    setSyncOpen(true)
    setSyncLoading(true)
    setSyncPreview(null)
    setSyncError(null)
    void actions
      .syncModels(provider.id)
      .then((preview) => setSyncPreview(preview))
      .catch((e: unknown) => setSyncError(errorMessage(e)))
      .finally(() => setSyncLoading(false))
  }

  const saveBudget = async () => {
    const trimmed = budgetDraft.trim()
    const nextValue = trimmed === '' ? null : Number(trimmed)
    if (nextValue !== null && (!Number.isFinite(nextValue) || nextValue <= 0)) {
      setBudgetDraft(currentBudgetAmount !== null ? String(currentBudgetAmount) : '')
      return
    }
    if (nextValue === currentBudgetAmount) return
    setActionError(null)
    try {
      await actions.updateProvider(provider.id, {
        budget: nextValue !== null ? { monthlyAmount: nextValue, currency } : null,
      })
      toast(t('providers.toast.budgetSaved'))
    } catch (e) {
      setActionError(errorMessage(e))
      setBudgetDraft(currentBudgetAmount !== null ? String(currentBudgetAmount) : '')
    }
  }

  const toggleModelEnabled = (modelId: string, enabled: boolean) => {
    setActionError(null)
    const nextModels = provider.models.map((m) =>
      m.id === modelId ? { ...m, enabled, userModified: true } : m,
    )
    void actions
      .updateProvider(provider.id, { models: nextModels })
      .catch((e: unknown) => setActionError(errorMessage(e)))
  }

  const upsertModel = async (nextModel: ProviderModel) => {
    const exists = provider.models.some((m) => m.id === nextModel.id)
    const nextModels = exists
      ? provider.models.map((m) => (m.id === nextModel.id ? nextModel : m))
      : [...provider.models, nextModel]
    await actions.updateProvider(provider.id, { models: nextModels })
  }

  const modelMetaLine = (model: ProviderModel) => {
    const tail: string[] = []
    if (model.price) {
      tail.push(
        t('providers.detail.models.pricing', {
          input: formatModelPriceAmount(model.price.input, model.price.currency),
          output: formatModelPriceAmount(model.price.output, model.price.currency),
        }),
      )
    } else if (model.contextWindow === null) {
      tail.push(t('providers.detail.models.noPricing'))
    }
    tail.push(
      model.source === 'preset'
        ? t('providers.detail.models.sourcePreset')
        : model.source === 'synced'
          ? t('providers.detail.models.sourceSynced')
          : t('providers.detail.models.sourceCustom'),
    )
    if (model.contextWindow !== null) {
      return (
        <>
          {t('providers.detail.models.contextKnown', {
            size: formatContextWindow(model.contextWindow),
          })}
          {' · '}
          {tail.join(' · ')}
        </>
      )
    }
    return (
      <>
        <span className="kp-warn">{t('providers.detail.models.contextUnknown')}</span>
        {' · '}
        {tail.join(' · ')}
      </>
    )
  }

  const balance = provider.balance

  return (
    <div>
      <ItemPageHeader
        back={t('providers.detail.back')}
        onBack={() => openProviderSettings(null)}
        item={provider.id}
        icon={
          <ProviderMark
            id={provider.icon || provider.presetId || provider.id}
            isLocal={provider.isLocal}
            size={32}
            boxSize={42}
          />
        }
        title={provider.name}
        subtitle={<span className="k-name k-tall">{subtitle}</span>}
        actions={
          <SetButton
            loading={testRefresh.phase === 'turning'}
            icon={<Icon icon={RefreshIcon} size={14} />}
            onClick={runConnectionTest}
          >
            {t('providers.detail.testConnection')}
          </SetButton>
        }
      >
        <span aria-hidden className="k-dot" data-tone={stateTone} />
        <span className="k-name">{stateText}</span>
      </ItemPageHeader>

      <ControlError error={actionError} wrap />

      <div className="k-groups">
        <Group
          label={t('providers.detail.connection.group')}
          actions={
            !isPreset ? (
              <SetButton
                variant="ghost"
                icon={<Icon icon={Edit02Icon} size={14} />}
                onClick={() => setEndpointsDialogOpen(true)}
              >
                {t('providers.detail.connection.editEndpoints')}
              </SetButton>
            ) : undefined
          }
        >
          <RowFrame
            text={
              <RowText
                name={t('providers.detail.connection.apiKey')}
                description={t(
                  provider.isLocal
                    ? 'providers.detail.connection.apiKeyDescLocal'
                    : 'providers.detail.connection.apiKeyDesc',
                )}
              />
            }
          >
            <span className="k-fact" data-selectable="">
              {provider.key.set && provider.key.last4
                ? t('providers.detail.connection.keySet', { last4: provider.key.last4 })
                : provider.key.set
                  ? t('providers.detail.connection.keySet', { last4: '••••' })
                  : provider.isLocal
                    ? t('providers.detail.connection.keyNotNeeded')
                    : t('providers.detail.connection.keyUnset')}
            </span>
            <SetButton onClick={() => setKeyDialogOpen(true)}>
              {t(
                provider.key.set
                  ? 'providers.detail.connection.replaceKey'
                  : 'providers.detail.connection.setKey',
              )}
            </SetButton>
          </RowFrame>

          <RowFrame text={<RowText name={t('providers.protocols.anthropicFull')} />}>
            {provider.endpoints.anthropic ? (
              <span className="k-fact k-mono" data-selectable="">
                {provider.endpoints.anthropic}
              </span>
            ) : (
              <span className="k-muted">{t('providers.detail.connection.notConfigured')}</span>
            )}
          </RowFrame>

          <RowFrame text={<RowText name={t('providers.protocols.chatFull')} />}>
            {provider.endpoints.chat ? (
              <span className="k-fact k-mono" data-selectable="">
                {provider.endpoints.chat}
              </span>
            ) : (
              <span className="k-muted">{t('providers.detail.connection.notConfigured')}</span>
            )}
          </RowFrame>

          <RowFrame
            text={
              <RowText
                name={t('providers.protocols.responsesFull')}
                description={
                  !provider.endpoints.responses
                    ? t('providers.detail.connection.noResponsesForCodex', { name: provider.name })
                    : undefined
                }
              />
            }
          >
            {provider.endpoints.responses ? (
              <span className="k-fact k-mono" data-selectable="">
                {provider.endpoints.responses}
              </span>
            ) : (
              <span className="k-muted">{t('providers.detail.connection.notConfigured')}</span>
            )}
          </RowFrame>

          {isPreset && (
            <RowFrame
              text={
                <RowText
                  name={t('providers.detail.connection.followPreset')}
                  description={t('providers.detail.connection.followPresetDesc')}
                />
              }
            >
              <SettingSwitch
                label={t('providers.detail.connection.followPreset')}
                checked={provider.followPresetUpdates}
                onChange={(next) => {
                  setActionError(null)
                  void actions
                    .updateProvider(provider.id, { followPresetUpdates: next })
                    .catch((e: unknown) => setActionError(errorMessage(e)))
                }}
              />
            </RowFrame>
          )}
        </Group>

        {showBalance && (
          <Group
            label={t('providers.detail.balance.group')}
            actions={
              <>
                <span className="k-muted">
                  {balance?.fetchedAt
                    ? now - balance.fetchedAt < 60_000
                      ? t('providers.detail.balance.justNow')
                      : t('providers.detail.balance.readAt', {
                          ago: mediumAgo(balance.fetchedAt, now),
                        })
                    : t('providers.detail.balance.notRead')}
                </span>
                <IconAction
                  label={t('providers.detail.balance.refresh')}
                  icon={RefreshIcon}
                  busy={balanceRefresh.phase === 'turning'}
                  onClick={runBalanceRefresh}
                />
              </>
            }
          >
            {balance?.error ? (
              <RowFrame
                text={
                  <RowText
                    name={t('providers.detail.balance.total')}
                    description={<span className="k-danger">{balance.error}</span>}
                  />
                }
              />
            ) : balance?.parts && balance.parts.length > 0 ? (
              balance.parts.map((part, idx) => (
                <RowFrame
                  key={`${part.kind}-${idx}`}
                  text={<RowText name={balancePartName(part, t)} />}
                >
                  <span className="k-fact k-num">
                    {formatCurrencyAmount(part.amount, part.currency)}
                  </span>
                </RowFrame>
              ))
            ) : (
              <RowFrame text={<RowText name={t('providers.detail.balance.total')} />}>
                <span className="k-fact k-num">
                  {balance && balance.total !== null
                    ? formatCurrencyAmount(balance.total, balance.currency)
                    : t('providers.list.noBalance')}
                </span>
              </RowFrame>
            )}
          </Group>
        )}

        {showUsage && (
          <section className="k-group" aria-label={t('providers.detail.usage.group')}>
            <GroupLabel
              group={{
                id: 'month-usage',
                label: t('providers.detail.usage.group'),
                description: t('providers.detail.usage.description', { name: provider.name }),
                actions: (
                  <SetButton
                    variant="ghost"
                    icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
                    onClick={() => {
                      setUsageFilters({
                        view: 'gateway',
                        provider: provider.id,
                        gatewaySource: 'all',
                      })
                      openUsage()
                    }}
                  >
                    {t('providers.detail.usage.openUsagePage')}
                  </SetButton>
                ),
              }}
            />
            <RowGroup>
              {monthUsage &&
                monthUsage.totals.requests > 0 &&
                (() => {
                  const currencyCode = currencyUnitCode(currency)
                  const spentInCurrency = monthUsage.totals.costs[currencyCode]
                  const firstCost = Object.entries(monthUsage.totals.costs).find(
                    ([, amount]) => typeof amount === 'number' && Number.isFinite(amount),
                  )
                  const activeCurrency =
                    typeof spentInCurrency === 'number'
                      ? currencyCode
                      : (firstCost?.[0] ?? currencyCode)
                  const spentValue =
                    typeof spentInCurrency === 'number' ? spentInCurrency : (firstCost?.[1] ?? 0)
                  const spentText = formatCurrencyAmount(spentValue, activeCurrency)
                  const canCompareBudget =
                    currentBudgetAmount !== null &&
                    currentBudgetAmount > 0 &&
                    activeCurrency === currencyCode
                  const pct = canCompareBudget
                    ? Math.round((spentValue / currentBudgetAmount) * 100)
                    : null
                  const { from: monthFrom } = monthWindow(now)
                  const elapsedDays = Math.max(1, (now - monthFrom) / (24 * 60 * 60 * 1000))
                  const dailyPace = spentValue / elapsedDays
                  const daysToExceed =
                    canCompareBudget &&
                    spentValue > 0 &&
                    spentValue < currentBudgetAmount &&
                    dailyPace > 0
                      ? Math.max(1, Math.ceil((currentBudgetAmount - spentValue) / dailyPace))
                      : null
                  const spendDesc = canCompareBudget
                    ? t('providers.detail.usage.spendWithBudget', {
                        spent: spentText,
                        budget: formatCurrencyAmount(currentBudgetAmount, currencyCode),
                        tokens: tokens(monthUsage.totals.tokens),
                        requests: exactCount(monthUsage.totals.requests),
                      })
                    : t('providers.detail.usage.spendWithoutBudget', {
                        spent: spentText,
                        tokens: tokens(monthUsage.totals.tokens),
                        requests: exactCount(monthUsage.totals.requests),
                      })
                  const fullSpendDesc =
                    daysToExceed !== null
                      ? `${spendDesc} · ${t('providers.detail.usage.paceExceed', { days: daysToExceed })}`
                      : spendDesc
                  const barTone =
                    pct !== null && pct >= 100
                      ? 'danger'
                      : pct !== null && pct >= 80
                        ? 'warn'
                        : 'ok'
                  const sourceSummary = monthUsage.bySource
                    .slice(0, 4)
                    .map(
                      (row) =>
                        `${sourceDisplayName(row, hostId, t)} ${sourceAmountLabel(row, currencyCode, t)}`,
                    )
                    .join(' · ')

                  return (
                    <>
                      <RowFrame
                        text={
                          <RowText
                            name={t('providers.detail.usage.spend')}
                            description={fullSpendDesc}
                          />
                        }
                      >
                        {pct !== null && (
                          <>
                            <span className="kp-bar" aria-hidden>
                              <span
                                className="kp-bar__fill"
                                data-tone={barTone}
                                style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                              />
                            </span>
                            <span className="k-fact k-num">{pct}%</span>
                          </>
                        )}
                      </RowFrame>
                      {sourceSummary && (
                        <RowFrame
                          text={
                            <RowText
                              name={t('providers.detail.usage.bySource')}
                              description={sourceSummary}
                            />
                          }
                        />
                      )}
                    </>
                  )
                })()}
              <RowFrame
                text={
                  <RowText
                    name={t('providers.detail.usage.monthlyBudget')}
                    description={t('providers.detail.usage.monthlyBudgetDesc')}
                  />
                }
              >
                <span className="kp-money">
                  <SetInput
                    type="number"
                    min="0"
                    step="any"
                    className="kettu-sd__input kettu-sd__input--mono"
                    value={budgetDraft}
                    placeholder={t('providers.detail.usage.budgetPlaceholder')}
                    aria-label={t('providers.detail.usage.monthlyBudget')}
                    onChange={(e) => setBudgetDraft(e.target.value)}
                    onBlur={() => void saveBudget()}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return
                      if (e.key === 'Enter') {
                        e.currentTarget.blur()
                      } else if (e.key === 'Escape') {
                        e.stopPropagation()
                        setBudgetDraft(
                          currentBudgetAmount !== null ? String(currentBudgetAmount) : '',
                        )
                        e.currentTarget.blur()
                      }
                    }}
                  />
                </span>
                <span className="k-muted">{budgetUnitLabel(currency, t)}</span>
              </RowFrame>
            </RowGroup>
          </section>
        )}

        <section className="k-group" aria-label={t('providers.detail.models.group')}>
          <GroupLabel
            group={{
              id: 'models',
              label: t('providers.detail.models.group'),
              description: t('providers.detail.models.description'),
              actions: (
                <>
                  <SetButton
                    variant="ghost"
                    icon={<Icon icon={RefreshIcon} size={14} />}
                    onClick={openSync}
                  >
                    {t('providers.detail.models.sync')}
                  </SetButton>
                  <SetButton
                    variant="ghost"
                    icon={<Icon icon={Add01Icon} size={14} />}
                    onClick={() => setModelDialogTarget({ open: true, model: null })}
                  >
                    {t('providers.detail.models.add')}
                  </SetButton>
                </>
              ),
            }}
          />
          <RowGroup>
            {provider.models.length === 0 ? (
              <RowFrame text={<RowText name={t('providers.detail.models.empty')} />} />
            ) : (
              provider.models.map((model) => (
                <RowFrame
                  key={model.id}
                  text={<RowText name={model.id} description={modelMetaLine(model)} />}
                >
                  {model.contextWindow === null && (
                    <SetButton
                      variant="ghost"
                      onClick={() => setModelDialogTarget({ open: true, model })}
                    >
                      {t('providers.detail.models.fillContext')}
                    </SetButton>
                  )}
                  <SettingSwitch
                    label={model.id}
                    checked={model.enabled}
                    onChange={(next) => toggleModelEnabled(model.id, next)}
                  />
                </RowFrame>
              ))
            )}
          </RowGroup>
        </section>

        <section className="k-group" aria-label={t('providers.detail.usedBy.group')}>
          <GroupLabel
            group={{
              id: 'used-by',
              label: t('providers.detail.usedBy.group'),
              description: t('providers.detail.usedBy.description'),
            }}
          />
          <RowGroup>
            {usedByBindings.length === 0 ? (
              <RowFrame text={<RowText name={t('providers.detail.usedBy.empty')} />} />
            ) : (
              usedByBindings.map(({ agentId, binding }) => {
                const name = agentName(agentId, hostId)
                const detailParts: string[] = []
                if (binding.mainModel) detailParts.push(binding.mainModel)
                if (binding.fastModel && binding.fastModel !== binding.mainModel) {
                  detailParts.push(t('agents.modelProviders.fastTag', { model: binding.fastModel }))
                }
                if (binding.contextWindow) {
                  detailParts.push(formatContextWindow(binding.contextWindow))
                }
                if (binding.terminal?.enabled) {
                  detailParts.push(
                    t(
                      binding.terminal.mode === 'gateway'
                        ? 'agents.modelProviders.terminalViaGatewayShort'
                        : 'agents.modelProviders.terminalDirectShort',
                    ),
                  )
                }
                const line =
                  detailParts.length > 0
                    ? detailParts.join(' · ')
                    : t('providers.detail.usedBy.allEnabledModels')
                return (
                  <ItemRow
                    key={agentId}
                    item={agentId}
                    label={name}
                    tile={<AgentTile agent={agentId} size={32} />}
                    name={<span className="k-name">{name}</span>}
                    onOpen={() => openAgentSettings(agentId)}
                  >
                    <ItemLine>{line}</ItemLine>
                  </ItemRow>
                )
              })
            )}
          </RowGroup>
        </section>

        <Group label={t('providers.detail.remove.group')}>
          <RowFrame
            text={
              <RowText
                name={t('providers.detail.remove.label')}
                description={t('providers.detail.remove.description')}
              />
            }
          >
            <DangerButton onClick={() => setRemoveOpen(true)}>
              {t('providers.detail.remove.button')}
            </DangerButton>
          </RowFrame>
        </Group>
      </div>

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
          toast(t('providers.toast.modelsSynced'))
        }}
      />

      <UpdateKeyDialog
        open={keyDialogOpen}
        provider={provider}
        onOpenChange={setKeyDialogOpen}
        onSetKey={async (apiKey) => {
          await actions.setKey(provider.id, apiKey)
        }}
        onClearKey={async () => {
          await actions.clearKey(provider.id)
        }}
      />

      {!isPreset && (
        <EditEndpointsDialog
          open={endpointsDialogOpen}
          provider={provider}
          onOpenChange={setEndpointsDialogOpen}
          onSave={async (patch) => {
            await actions.updateProvider(provider.id, patch)
          }}
        />
      )}

      <ModelMetaDialog
        open={modelDialogTarget.open}
        model={modelDialogTarget.model}
        defaultCurrency={currency}
        onOpenChange={(next) => setModelDialogTarget((prev) => ({ ...prev, open: next }))}
        onSave={upsertModel}
      />

      <RemoveProviderConfirmDialog
        provider={provider}
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        onConfirm={async () => {
          await actions.removeProvider(provider.id)
          toast(t('providers.toast.providerRemoved'))
          openProviderSettings(null)
        }}
      />
    </div>
  )
}
