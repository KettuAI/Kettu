// Providers page building blocks: compact 4-column library table (no "Used in"),
// one-line discovered-config notice strip, and inline empty catalog matching the Add dialog.

import { Add01Icon, ArrowRight01Icon, File01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isProviderKeyQuota } from '@shared/agent-providers'
import type { DiscoveredConfigProvider, ModelProvider, ProviderPreset } from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { SetButton } from '../controls'
import {
  PARTNER_APPLY_URL,
  catalogGroupOf,
  enabledModelsCount,
  formatCurrencyAmount,
  formatNameList,
  openExternalUrl,
  presetDescription,
  presetDisplayName,
} from './helpers'
import { attachProviderCatalogGlide, attachProviderTableGlide } from './providers-glide'

export function ProviderStatusDot({ provider }: { provider: ModelProvider }) {
  const { t } = useTranslation('settings')
  const st = provider.status.state

  if (provider.key.unconfirmed) {
    return (
      <span className="kmp-st" data-tone="warn">
        <i />
        {t('providers.list.statusKeyUnconfirmed')}
      </span>
    )
  }
  if (st === 'unreachable' && provider.isLocal) {
    return (
      <span className="kmp-st" data-tone="warn">
        <i />
        {t('providers.list.statusLocalDown')}
      </span>
    )
  }
  if (st === 'auth_error') {
    return (
      <span className="kmp-st" data-tone="bad">
        <i />
        {t('providers.list.statusAuthError')}
      </span>
    )
  }
  if (st === 'unreachable' || st === 'error') {
    return (
      <span className="kmp-st" data-tone="bad">
        <i />
        {st === 'unreachable'
          ? t('providers.list.statusUnreachable')
          : t('providers.list.statusError')}
      </span>
    )
  }
  if (st === 'unknown') {
    return (
      <span className="kmp-st" data-tone="idle">
        <i />
        {t('providers.list.statusUntested')}
      </span>
    )
  }
  return (
    <span className="kmp-st" data-tone="ok">
      <i />
      {t('providers.list.statusConnected')}
    </span>
  )
}

export function DiscoveredStrip({
  entries,
  onImport,
}: {
  entries: readonly DiscoveredConfigProvider[]
  onImport: (entry: DiscoveredConfigProvider) => void
}) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  if (entries.length === 0) return null

  const uniqueAgents = [...new Set(entries.map((e) => agentName(e.agentId, hostId)))]
  const providerNames = [...new Set(entries.map((e) => e.matchedPresetName || e.hostLabel))]

  return (
    <div className="kmp-note">
      <Icon icon={File01Icon} size={15} />
      <span className="kmp-note__t">
        {t('providers.discovered.stripLead', { agents: formatNameList(uniqueAgents) })}{' '}
        <b>
          {t('providers.discovered.stripCount', {
            names: formatNameList(providerNames),
            count: entries.length,
          })}
        </b>{' '}
        {t('providers.discovered.stripTail')}
      </span>
      <SetButton size="sm" onClick={() => onImport(entries[0]!)}>
        {t('providers.discovered.importButton')}
      </SetButton>
    </div>
  )
}

export function ProviderListTable({
  providers,
  retryingId,
  onOpen,
  onRetry,
  onChangeKey,
}: {
  providers: readonly ModelProvider[]
  retryingId: string | null
  onOpen: (providerId: string) => void
  onRetry: (provider: ModelProvider) => void
  onChangeKey: (provider: ModelProvider) => void
}) {
  const { t } = useTranslation('settings')

  return (
    <div
      ref={attachProviderTableGlide}
      className="kmp-table kmp-glide"
      role="table"
      aria-label={t('sections.providers')}
    >
      <div className="kmp-tr kmp-th" role="row">
        <span role="columnheader">{t('providers.list.colProvider')}</span>
        <span role="columnheader">{t('providers.list.colStatus')}</span>
        <span role="columnheader" className="kmp-r">
          {t('providers.list.colModels')}
        </span>
        <span role="columnheader" className="kmp-r">
          {t('providers.list.colBalance')}
        </span>
        <span role="columnheader" />
      </div>
      {providers.map((provider) => {
        const enabled = enabledModelsCount(provider.models)
        const total = provider.models.length
        const isDown = provider.status.state === 'unreachable'
        const isAuthBad = provider.status.state === 'auth_error'
        const isErr = provider.status.state === 'error'
        const balance =
          !provider.isLocal && provider.balance && !provider.balance.error
            ? provider.balance.unlimited
              ? t('providers.detail.balance.unlimited')
              : provider.balance.total !== null
                ? formatCurrencyAmount(provider.balance.total, provider.balance.currency)
                : null
            : null
        const balanceTitle =
          !provider.isLocal && provider.balance && !provider.balance.error
            ? provider.balance.unlimited
              ? t('providers.detail.balance.keyUnlimitedTooltip')
              : isProviderKeyQuota(provider.balance, provider.balanceSpec)
                ? t('providers.detail.balance.keyQuotaGroup')
                : undefined
            : undefined

        return (
          <div
            key={provider.id}
            className="kmp-tr"
            role="row"
            tabIndex={0}
            onClick={() => onOpen(provider.id)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onOpen(provider.id)
              }
            }}
          >
            <span className="kmp-name" role="cell">
              <ProviderMark
                id={provider.icon || provider.presetId || provider.id}
                name={provider.name}
                isLocal={provider.isLocal}
                size={20}
                boxSize={20}
              />
              <b>{provider.name}</b>
              {provider.isLocal && <em>{t('providers.list.localInline')}</em>}
            </span>
            <span role="cell">
              <ProviderStatusDot provider={provider} />
            </span>
            <span role="cell" className="kmp-r kmp-num kmp-muted">
              {total > 0 ? `${enabled} / ${total}` : '—'}
            </span>
            <span
              role="cell"
              className="kmp-r"
              onClick={(e) => {
                if (isDown || isAuthBad || isErr) e.stopPropagation()
              }}
            >
              {isAuthBad ? (
                <SetButton size="sm" onClick={() => onChangeKey(provider)}>
                  {t('providers.list.actionChangeKey')}
                </SetButton>
              ) : isDown || isErr ? (
                <SetButton
                  size="sm"
                  loading={retryingId === provider.id}
                  onClick={() => onRetry(provider)}
                >
                  {t('providers.list.actionRetry')}
                </SetButton>
              ) : balance ? (
                <span className="kmp-num" title={balanceTitle}>
                  {balance}
                </span>
              ) : (
                <span className="kmp-faint">—</span>
              )}
            </span>
            <span role="cell" className="kmp-chev" aria-hidden="true">
              <Icon icon={ArrowRight01Icon} size={14} />
            </span>
          </div>
        )
      })}
    </div>
  )
}

export function EmptyProvidersCatalog({
  presets,
  onPickPreset,
  onOpenAll,
  onPickCustom,
}: {
  presets: readonly ProviderPreset[]
  onPickPreset: (preset: ProviderPreset) => void
  onOpenAll: () => void
  onPickCustom: () => void
}) {
  const { t } = useTranslation('settings')
  const partners = presets.filter((p) => catalogGroupOf(p) === 'partner')
  const common = presets.filter((p) => catalogGroupOf(p) === 'common')

  return (
    <div ref={attachProviderCatalogGlide} className="kmp-empty-page kmp-glide">
      {partners.length > 0 && (
        <section className="kmp-cat-grp">
          <h3>
            <span>{t('providers.catalog.groupPartners')}</span>
            <small>{t('providers.catalog.groupPartnersHint')}</small>
            <span className="kmp-cat-grp__end">
              <button
                type="button"
                className="kmp-link"
                onClick={() => openExternalUrl(PARTNER_APPLY_URL)}
              >
                {t('providers.catalog.becomePartner')}
              </button>
            </span>
          </h3>
          <div className="kmp-cat-ads">
            {partners.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="kmp-cat-ad"
                onClick={() => onPickPreset(preset)}
              >
                <ProviderMark
                  id={preset.icon || preset.id}
                  name={preset.name}
                  size={28}
                  boxSize={28}
                />
                <span className="kmp-cat-ad__t">
                  <b>{presetDisplayName(preset)}</b>
                  {presetDescription(preset) && <small>{presetDescription(preset)}</small>}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {common.length > 0 && (
        <section className="kmp-cat-grp">
          <h3>
            <span>{t('providers.catalog.groupCommon')}</span>
            <small>{t('providers.catalog.emptyCommonHint')}</small>
          </h3>
          <div className="kmp-cat-grid">
            {common.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="kmp-cat-tile"
                onClick={() => onPickPreset(preset)}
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
        </section>
      )}

      <p className="kmp-cat-end">
        <button type="button" className="kmp-link" onClick={onOpenAll}>
          <Icon icon={ArrowRight01Icon} size={13} />
          {t('providers.catalog.viewAll', { count: presets.length })}
        </button>
        <span className="kmp-sep">·</span>
        <button type="button" className="kmp-link" onClick={onPickCustom}>
          <Icon icon={Add01Icon} size={13} />
          {t('providers.catalog.customAddress')}
        </button>
        <span className="kmp-empty-faint">{t('providers.catalog.customAddressHint')}</span>
      </p>
    </div>
  )
}
