// What the providers page is made of: its notices, the list, and the catalog while it is empty.

import type { ReactNode } from 'react'
import { ArrowRight01Icon, File01Icon, InformationCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { DiscoveredConfigProvider, ModelProvider, ProviderPreset } from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { SetButton, SettingSwitch } from '../controls'
import { hasBalanceFigure } from './balance-age'
import { BalanceFigure } from './balance-figure'
import { formatNameList } from './helpers'
import { ProviderCatalog } from './provider-catalog'
import { ProviderProblemLabel } from './provider-problem'
import { providerProblemOf, type ProviderProblem } from './provider-problem-kind'
import { useUnusedOfPlugin } from './provider-owner'
import { ProviderRowName } from './provider-plugin'
import { attachProviderCatalogGlide, attachProviderTableGlide } from './providers-glide'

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

/** Told once after an update turned providers on for every agent. */
export function TurnedOnNotice({
  providers,
  onRead,
}: {
  providers: readonly ModelProvider[]
  onRead: () => void
}) {
  const { t } = useTranslation('settings')
  if (providers.length === 0) return null
  const names = formatNameList(providers.map((provider) => provider.name))
  return (
    <div className="kmp-note kmp-note--news" role="status">
      <Icon icon={InformationCircleIcon} size={16} />
      <span className="kmp-note__t">
        {t('providers.list.turnedOn', { names, count: providers.length })}
      </span>
      <SetButton variant="ghost" size="sm" onClick={onRead}>
        {t('providers.list.turnedOnRead')}
      </SetButton>
    </div>
  )
}

/** What a provider puts into the menus: its first model and how many more, and what changed. */
function MenuModels({ provider }: { provider: ModelProvider }) {
  const { t } = useTranslation('settings')
  const unused = useUnusedOfPlugin(provider.id)
  if (provider.disabled) {
    return <span className="kmp-faint">{t('providers.list.switchedOff')}</span>
  }
  if (unused) return <span className="kmp-faint">{t('providers.list.notConnected')}</span>
  const inMenu = provider.models.filter((model) => model.enabled)
  if (inMenu.length === 0)
    return <span className="kmp-faint">{t('providers.list.noneInMenu')}</span>
  const first = inMenu.find((model) => !model.missingUpstream) ?? inMenu[0]!
  const name = first.name || first.id
  const gone = inMenu.filter((model) => model.missingUpstream).length
  const added = provider.models.filter((model) => model.isNew).length
  return (
    <>
      <span className="kmp-names">
        {inMenu.length > 1
          ? t('providers.list.modelsNamed', {
              model: name,
              count: inMenu.length,
              more: inMenu.length - 1,
            })
          : name}
      </span>
      {gone > 0 ? (
        <span className="kmp-gone">{t('providers.list.goneCount', { count: gone })}</span>
      ) : (
        added > 0 &&
        added < provider.models.length && (
          <span className="kmp-new">{t('providers.list.newCount', { count: added })}</span>
        )
      )}
    </>
  )
}

export interface ProviderListActions {
  onOpen: (providerId: string) => void
  onToggle: (provider: ModelProvider, on: boolean) => void
  onRetry: (provider: ModelProvider) => void
  onChangeKey: (provider: ModelProvider) => void
  onTopUp: (provider: ModelProvider) => void
}

function fixOf(problem: ProviderProblem, provider: ModelProvider, actions: ProviderListActions) {
  switch (problem.fix) {
    case 'changeKey':
      return () => actions.onChangeKey(provider)
    case 'confirmKey':
      return () => actions.onOpen(provider.id)
    case 'topUp':
      return () => actions.onTopUp(provider)
    case 'retry':
      return () => actions.onRetry(provider)
  }
}

function ProviderRow({
  provider,
  retrying,
  justAdded,
  actions,
}: {
  provider: ModelProvider
  retrying: boolean
  justAdded: boolean
  actions: ProviderListActions
}) {
  const { t } = useTranslation('settings')
  const problem = provider.disabled ? null : providerProblemOf(provider)
  return (
    <div
      className="kmp-tr"
      role="row"
      tabIndex={0}
      data-off={provider.disabled ? '' : undefined}
      data-added={justAdded ? '' : undefined}
      onClick={() => actions.onOpen(provider.id)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          actions.onOpen(provider.id)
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
        <ProviderRowName providerId={provider.id} name={provider.name} />
      </span>
      <span role="cell" className="kmp-tr__models">
        {problem ? <ProviderProblemLabel problem={problem} /> : <MenuModels provider={provider} />}
      </span>
      <span role="cell" className="kmp-r">
        {problem ? (
          <SetButton
            size="sm"
            loading={retrying}
            onClick={(event) => {
              event.stopPropagation()
              fixOf(problem, provider, actions)()
            }}
          >
            {t(`providers.fix.${problem.fix}`)}
          </SetButton>
        ) : hasBalanceFigure(provider) ? (
          <BalanceFigure provider={provider} />
        ) : (
          <span className="kmp-faint">
            {provider.isLocal ? t('providers.list.localInline') : '—'}
          </span>
        )}
      </span>
      <span role="cell" className="kmp-tr__switch" onClick={(event) => event.stopPropagation()}>
        <SettingSwitch
          label={provider.name}
          checked={!provider.disabled}
          onChange={(on) => actions.onToggle(provider, on)}
        />
      </span>
      <span role="cell" className="kmp-chev" aria-hidden="true">
        <Icon icon={ArrowRight01Icon} size={14} />
      </span>
    </div>
  )
}

export function ProviderListTable({
  providers,
  retryingId,
  justAddedId = null,
  ...actions
}: ProviderListActions & {
  providers: readonly ModelProvider[]
  retryingId: string | null
  /** Lights up for a moment. */
  justAddedId?: string | null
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
        <span role="columnheader">{t('providers.list.colInMenu')}</span>
        <span role="columnheader" className="kmp-r">
          {t('providers.list.colBalance')}
        </span>
        <span role="columnheader" />
        <span role="columnheader" />
      </div>
      {providers.map((provider) => (
        <ProviderRow
          key={provider.id}
          provider={provider}
          retrying={retryingId === provider.id}
          justAdded={justAddedId === provider.id}
          actions={actions}
        />
      ))}
    </div>
  )
}

function CatalogLink({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button type="button" className="kmp-link" onClick={onClick}>
      {children}
    </button>
  )
}

export function EmptyProvidersCatalog({
  presets,
  onPickPreset,
  onOpenAll,
  onPickCustom,
  onImportLink,
}: {
  presets: readonly ProviderPreset[]
  onPickPreset: (preset: ProviderPreset) => void
  onOpenAll: () => void
  onPickCustom: () => void
  onImportLink: () => void
}) {
  const { t } = useTranslation('settings')
  return (
    <div ref={attachProviderCatalogGlide} className="kmp-empty-page kmp-glide">
      <ProviderCatalog short presets={presets} onPick={onPickPreset} />
      <p className="kmp-cat-end">
        {t('providers.catalog.footerLead')}
        <CatalogLink onClick={onOpenAll}>
          {t('providers.catalog.viewAll', { count: presets.length })}
        </CatalogLink>
        <span aria-hidden="true">·</span>
        <CatalogLink onClick={onPickCustom}>
          {t('providers.catalog.enterCustomAddress')}
        </CatalogLink>
        <span aria-hidden="true">·</span>
        <CatalogLink onClick={onImportLink}>{t('providers.catalog.importFromLink')}</CatalogLink>
      </p>
    </div>
  )
}
