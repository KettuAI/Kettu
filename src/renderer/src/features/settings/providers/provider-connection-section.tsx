// How Kettu reaches a provider: its key, its interfaces, what it says about the balance, and the
// rest behind Advanced.

import { useMemo, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isProviderKeyQuota } from '@shared/agent-providers'
import { providerQuotaSourceKey } from '@shared/external-quotas'
import type { ModelProvider, ProviderPreset, ProviderPresetRoute } from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { errorMessage } from '@renderer/lib/host'
import { refreshExternalQuotas, useHostExternalQuotas } from '@renderer/stores/external-quotas'
import { useHostScope } from '@renderer/stores/host-scope'
import type { ProvidersScopeActions } from '@renderer/stores/providers'
import { setUsageView } from '@renderer/stores/usage'
import { openUsage } from '@renderer/stores/view'
import { IconAction, SetButton } from '../controls'
import { useBalanceAge } from './balance-age'
import {
  formatCurrencyAmount,
  openExternalUrl,
  presetConsoleName,
  presetRouteDisplayName,
  resolveActivePresetRoute,
} from './helpers'
import { protocolResultsOf, protocolSummary } from './protocol-summary'
import { ProtocolTestTable } from './provider-alert'
import { attachConnectionGlide } from './providers-glide'

function KeyRow({ provider, onChangeKey }: { provider: ModelProvider; onChangeKey: () => void }) {
  const { t } = useTranslation('settings')
  const { set, last4 } = provider.key
  return (
    <div className="kmp-row">
      <span className="kmp-row__l">{t('providers.detail.connection.apiKey')}</span>
      <span className="kmp-row__r">
        <span className={set ? 'kmp-meta k-mono' : 'kmp-meta'}>
          {set
            ? `${provider.presetId === 'openai' ? 'sk-proj-' : 'sk-'}••••${last4 ?? '••••'}`
            : provider.isLocal
              ? t('providers.detail.connection.keyNotNeeded')
              : t('providers.detail.connection.keyUnset')}
        </span>
        <SetButton size="sm" onClick={onChangeKey}>
          {t(set ? 'providers.detail.connection.replaceKey' : 'providers.detail.connection.setKey')}
        </SetButton>
      </span>
    </div>
  )
}

function RouteRow({
  provider,
  preset,
  disabled,
  onSelect,
}: {
  provider: ModelProvider
  preset: ProviderPreset | null
  disabled: boolean
  onSelect: (route: ProviderPresetRoute) => void
}) {
  const { t } = useTranslation('settings')
  const routes = preset?.routes ?? []
  if (routes.length < 2) return null
  const active = resolveActivePresetRoute(preset, provider.endpoints, provider.routeId)
  return (
    <div className="kmp-row">
      <span className="kmp-row__l">{t('providers.detail.connection.route')}</span>
      <span className="kmp-row__r">
        {!active && (
          <span className="kmp-meta">{t('providers.detail.connection.routeCustom')}</span>
        )}
        <div
          className="kmp-routes kmp-routes--compact"
          role="group"
          aria-label={t('providers.detail.connection.route')}
        >
          {routes.map((route) => (
            <button
              key={route.id}
              type="button"
              className="kmp-routes__btn"
              aria-pressed={active?.id === route.id}
              disabled={disabled}
              onClick={() => {
                if (active?.id !== route.id) onSelect(route)
              }}
            >
              <span>{presetRouteDisplayName(route)}</span>
            </button>
          ))}
        </div>
      </span>
    </div>
  )
}

function InterfacesRow({ provider, testing }: { provider: ModelProvider; testing: boolean }) {
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(false)
  const results = useMemo(() => protocolResultsOf(provider), [provider])
  return (
    <>
      <button
        type="button"
        className="kmp-row kmp-row--open"
        aria-expanded={open}
        onClick={() => setOpen((shown) => !shown)}
      >
        <span className="kmp-row__l">{t('providers.connection.interfaces')}</span>
        <span className="kmp-row__r">
          <span className="kmp-meta">{protocolSummary(t, provider.endpoints, results)}</span>
          <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={13} />
        </span>
      </button>
      {open && (
        <div className="kmp-row__more">
          <ProtocolTestTable endpoints={provider.endpoints} results={results} testing={testing} />
        </div>
      )}
    </>
  )
}

function BalanceRow({
  provider,
  preset,
  actions,
  onError,
}: {
  provider: ModelProvider
  preset: ProviderPreset | null
  actions: ProvidersScopeActions
  onError: (message: string | null) => void
}) {
  const { t } = useTranslation('settings')
  const { run, phase } = useRefresh()
  const { balance } = provider
  const age = useBalanceAge(balance)
  const readable = provider.balanceSpec !== null
  const dashboardUrl = preset?.dashboardUrl || preset?.keyUrl || null
  if (provider.isLocal || (!readable && !dashboardUrl)) return null

  const keyQuota = readable && isProviderKeyQuota(balance, provider.balanceSpec)
  const dashboard = (label: string) =>
    dashboardUrl && (
      <button type="button" className="kmp-link" onClick={() => openExternalUrl(dashboardUrl)}>
        {label}
        <Icon icon={ArrowUpRight01Icon} size={12} />
      </button>
    )

  const figure = balance?.unlimited ? (
    <>
      <span className="kmp-num">{t('providers.detail.balance.keyUnlimitedShort')}</span>
      <span className="kmp-meta">{t('providers.detail.balance.keyUnlimitedHint')}</span>
      {dashboard(t('providers.detail.balance.viewAccountBalance'))}
    </>
  ) : balance && balance.total !== null ? (
    <span className="kmp-num">{formatCurrencyAmount(balance.total, balance.currency)}</span>
  ) : balance?.error ? (
    <span className="kmp-meta kmp-warn">{balance.error}</span>
  ) : (
    <span className="kmp-faint">—</span>
  )

  return (
    <div className="kmp-row">
      <span className="kmp-row__l">
        {t(keyQuota ? 'providers.detail.balance.keyQuotaGroup' : 'providers.detail.balance.group')}
      </span>
      <span className="kmp-row__r">
        {readable ? (
          <>
            {figure}
            {balance && (balance.unlimited || balance.total !== null) && (
              <span
                className="kmp-meta kmp-bal__age"
                data-stale={balance.error ? '' : undefined}
                title={balance.error ?? undefined}
              >
                {age}
              </span>
            )}
            <IconAction
              label={t(
                keyQuota
                  ? 'providers.detail.balance.refreshKeyQuota'
                  : 'providers.detail.balance.refresh',
              )}
              icon={RefreshIcon}
              busy={phase === 'turning'}
              onClick={() => {
                onError(null)
                void run(() => actions.refreshBalance(provider.id)).catch((e: unknown) =>
                  onError(errorMessage(e)),
                )
              }}
            />
          </>
        ) : (
          dashboard(
            t('providers.detail.balance.openDashboard', {
              name: preset ? presetConsoleName(preset) : provider.name,
            }),
          )
        )}
      </span>
    </div>
  )
}

function QuotaRow({ provider }: { provider: ModelProvider }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const { snapshot, loading } = useHostExternalQuotas(hostId)
  if (!provider.quotaSpec || provider.quotaSpec.mode === 'off') return null
  const sourceKey = providerQuotaSourceKey(provider.id)
  const source = snapshot?.sources.find((item) => item.sourceKey === sourceKey)
  const cards = snapshot?.cards.filter((card) => card.sourceKey === sourceKey).length ?? 0
  return (
    <div className="kmp-row">
      <span className="kmp-row__l">{t('providers.detail.quota.group')}</span>
      <span className="kmp-row__r">
        {source?.state === 'error' ? (
          <span className="kmp-meta kmp-warn" title={source.error ?? undefined}>
            {source.error || t('providers.test.failedShort')}
          </span>
        ) : cards > 0 ? (
          <span className="kmp-num">
            {t('providers.detail.quota.cardsCount', { count: cards })}
          </span>
        ) : (
          <span className="kmp-faint">—</span>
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
          busy={loading}
          onClick={() => void refreshExternalQuotas(hostId, { sourceKey, force: true })}
        />
      </span>
    </div>
  )
}

export function ProviderConnectionSection({
  provider,
  preset,
  testing,
  actions,
  onError,
  onChangeKey,
  onEdit,
  onSelectRoute,
}: {
  provider: ModelProvider
  preset: ProviderPreset | null
  testing: boolean
  actions: ProvidersScopeActions
  onError: (message: string | null) => void
  onChangeKey: () => void
  /** Null for a provider whose addresses are not the user's to change. */
  onEdit: (() => void) | null
  onSelectRoute: (route: ProviderPresetRoute) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <section className="kmp-sec" aria-label={t('providers.detail.connection.group')}>
      <div className="kmp-sec__h">
        <h2>{t('providers.detail.connection.group')}</h2>
      </div>
      <div ref={attachConnectionGlide} className="kmp-card kmp-glide">
        <KeyRow provider={provider} onChangeKey={onChangeKey} />
        <RouteRow provider={provider} preset={preset} disabled={testing} onSelect={onSelectRoute} />
        <InterfacesRow provider={provider} testing={testing} />
        <BalanceRow provider={provider} preset={preset} actions={actions} onError={onError} />
        <QuotaRow provider={provider} />
        {onEdit && (
          <div className="kmp-row">
            <span className="kmp-row__l">
              {t('providers.connection.advanced')}
              <small>
                {t(
                  provider.isLocal
                    ? 'providers.connection.advancedHintLocal'
                    : 'providers.connection.advancedHint',
                )}
              </small>
            </span>
            <span className="kmp-row__r">
              <SetButton size="sm" onClick={onEdit}>
                {t('providers.detail.connection.editEndpoints')}
              </SetButton>
            </span>
          </div>
        )}
      </div>
    </section>
  )
}
