// Marketplace theme cards: drawn from MarketThemeSummary without downloading the package.

import { useState, type KeyboardEvent } from 'react'
import { Alert02Icon, CheckmarkBadge01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { communityDescription, communityName, type CommunityItem } from '@shared/market-community'
import type { MarketThemeSummary } from '@shared/market-publish'
import { themeVariant } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { ThemePreview } from '@renderer/features/settings/theme-preview'
import { installMarketplaceThemeOnHost, useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { formatPublisherLabel } from './discover-model'
import { useInstallsLabel } from './hooks'
import { itemKey } from './model'
import { runBatchHostInstall, useMarketplaceScopeInfo, useMultiHostThemeStatus } from './multi-host'
import { MultiHostInstallAction } from './multi-host-ui'
import { themePartsOf, useMarketplaceThemeAction } from './theme-hooks'

const CARD_PARTS_SHOWN = 4

/** Amber contrast warning badge derived from a listing summary (never red). */
export function SummaryContrastBadge({
  contrast,
}: {
  contrast: MarketThemeSummary['contrast'] | undefined
}) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const light = contrast?.light ?? 0
  const dark = contrast?.dark ?? 0
  const total = light + dark
  if (total <= 0) return null
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={t('marketplace:themes.contrastWarningTitle')}
            className="mx-theme-warn"
          />
        }
      >
        <Icon icon={Alert02Icon} size={14} />
      </TooltipTrigger>
      <TooltipContent className="flex-col items-start gap-0.5">
        <span className="font-medium">{t('marketplace:themes.contrastWarningTitle')}</span>
        {light > 0 && (
          <span>
            {t('marketplace:themes.contrastCountMode', {
              mode: t('settings:appearance.colorMode.light'),
              count: light,
            })}
          </span>
        )}
        {dark > 0 && (
          <span>
            {t('marketplace:themes.contrastCountMode', {
              mode: t('settings:appearance.colorMode.dark'),
              count: dark,
            })}
          </span>
        )}
      </TooltipContent>
    </Tooltip>
  )
}

export type ThemeCardVariant = 'compact' | 'rich'

/**
 * Theme card for Discover, Search, Publisher, and Related grids.
 * Uses the unified compact card layout in mixed grids (so row heights and alignment match
 * sibling MCP/plugin/skill/workflow cards) and the rich preview card in theme-only grids.
 */
export function ThemeDiscoverCard({
  item,
  tab,
  hideKind = false,
  variant = 'compact',
}: {
  item: CommunityItem
  tab: MarketplaceTab
  hideKind?: boolean
  variant?: ThemeCardVariant
}) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const name = communityName(item, locale)
  const description = communityDescription(item, locale)
  const publisher = formatPublisherLabel(item.handle, item.official)
  const installsLabel = useInstallsLabel()
  const installsText =
    !item.official && item.installs !== null && item.installs > 0
      ? installsLabel(item.installs)
      : null
  const open = () => openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab })

  const scope = useHostScope()
  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
  const [batchBusy, setBatchBusy] = useState(false)
  const action = useMarketplaceThemeAction(item.id, name)
  const multi = useMultiHostThemeStatus(item.id, isMultiHost)
  const summary = item.theme
  const installed = action.installed

  const handleMultiInstallAll = (hostIds: (string | null)[]) => {
    if (batchBusy) return
    setBatchBusy(true)
    void runBatchHostInstall(name, targetHosts, hostIds, async (targetScope) => {
      const res = await installMarketplaceThemeOnHost(targetScope.hostId, item.id, {
        use: targetScope.hostId === null,
      })
      if (res.status === 'installed') {
        void targetScope.useMarketplaceStore.getState().loadCommunityInstalled(true)
        return true
      }
      return false
    }).finally(() => setBatchBusy(false))
  }

  const lightPreview =
    summary?.preview.light ??
    (installed ? themeVariant(installed.theme, 'light')?.colors : undefined)
  const darkPreview =
    summary?.preview.dark ?? (installed ? themeVariant(installed.theme, 'dark')?.colors : undefined)
  const modes =
    summary?.modes ??
    (installed ? (['light', 'dark'] as const).filter((m) => installed.theme[m]) : [])
  const singleMode = modes.length === 1 ? modes[0] : null
  const parts = summary?.parts ?? (installed ? themePartsOf(installed.theme, installed.hasCss) : [])
  const shownParts = parts.slice(0, CARD_PARTS_SHOWN)
  const moreParts = parts.length - shownParts.length
  const rich = variant === 'rich'

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      open()
    }
  }

  return (
    <>
      <article
        className={rich ? 'mx-card mx-theme-card' : 'mx-card'}
        tabIndex={0}
        role="link"
        onClick={open}
        onKeyDown={onKeyDown}
      >
        {rich && (
          <div className="mx-theme-card__stage">
            {item.themeImage ? (
              <img
                src={item.themeImage}
                alt=""
                loading="lazy"
                decoding="async"
                className="mx-theme-card__img"
              />
            ) : (
              <ThemePreview
                light={lightPreview}
                dark={darkPreview}
                className="mx-theme-card__swatch"
              />
            )}
            {singleMode && (
              <span className="mx-theme-card__mode">{t(`themes.modeOnly.${singleMode}`)}</span>
            )}
          </div>
        )}

        <div className="mx-card__top">
          {!rich && (
            <span aria-hidden className="mx-theme-tile">
              {item.themeImage ? (
                <img
                  src={item.themeImage}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  className="mx-theme-tile__img"
                />
              ) : (
                <ThemePreview
                  light={lightPreview}
                  dark={darkPreview}
                  compact
                  className="mx-theme-tile__swatch"
                />
              )}
            </span>
          )}
          <div className="mx-id">
            <span className="mx-id__name">
              <span title={name}>{name}</span>
              {item.official && (
                <span
                  className="mx-ok"
                  title={t('listing.verified')}
                  aria-label={t('listing.verified')}
                >
                  <Icon icon={CheckmarkBadge01Icon} size={14} />
                </span>
              )}
              <SummaryContrastBadge contrast={summary?.contrast} />
            </span>
            <span className="mx-id__by">
              <span title={publisher}>{publisher}</span>
              {!hideKind && <span>{t('kind.theme')}</span>}
              {!item.official && installsText && <span>{installsText}</span>}
            </span>
          </div>
          <div
            className="mx-card__act"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            {isMultiHost ? (
              <MultiHostInstallAction
                itemName={name}
                hosts={targetHosts}
                summary={multi.summary}
                busy={batchBusy || action.busy !== null}
                allowInstallAllOnline={!action.cloudOff}
                onInstallHost={(targetHostId) =>
                  void action.installOnHost(targetHostId, { use: targetHostId === null })
                }
                onInstallAllOnline={handleMultiInstallAll}
              />
            ) : action.inUse ? (
              <span className="mx-done">
                <Icon icon={Tick02Icon} size={14} />
                {t('themes.inUse')}
              </span>
            ) : action.updateVersion ? (
              <Button
                size="sm"
                variant="secondary"
                loading={action.busy === 'update'}
                aria-label={t('row.action', { action: t('themes.update'), name })}
                onClick={() => void action.install({ update: true })}
              >
                {t('themes.update')}
              </Button>
            ) : action.installed ? (
              scope.hostId === null ? (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={action.busy === 'use'}
                  aria-label={t('row.action', { action: t('themes.use'), name })}
                  onClick={() => void action.useTheme()}
                >
                  {t('themes.use')}
                </Button>
              ) : (
                <span className="mx-done">
                  <Icon icon={Tick02Icon} size={14} />
                  {t('listing.installed')}
                </span>
              )
            ) : (
              <Button
                size="sm"
                variant="secondary"
                disabled={action.cloudOff}
                loading={action.busy === 'install'}
                aria-label={t('row.action', { action: t('row.install'), name })}
                onClick={() => void action.install({ use: scope.hostId === null })}
              >
                {t('row.install')}
              </Button>
            )}
          </div>
        </div>

        {description && <p className="mx-card__desc">{description}</p>}

        {rich && shownParts.length > 0 && (
          <div className="mx-theme-parts-row">
            {shownParts.map((part) => (
              <span key={part} className="mx-pill">
                {t(`themes.parts.${part}`)}
              </span>
            ))}
            {moreParts > 0 && <span className="mx-pill">+{moreParts}</span>}
          </div>
        )}
      </article>
      {action.conflictDialog}
    </>
  )
}

/** Compact row action for CommunityRow when rendering a theme listing. */
export function ThemeRowAction({ item, name }: { item: CommunityItem; name: string }) {
  const { t } = useTranslation('marketplace')
  const action = useMarketplaceThemeAction(item.id, name)
  return (
    <>
      {action.inUse ? (
        <span className="mx-done">
          <Icon icon={Tick02Icon} size={14} />
          {t('themes.inUse')}
        </span>
      ) : action.installed ? (
        <Button
          size="sm"
          variant="secondary"
          loading={action.busy === 'use'}
          onClick={() => void action.useTheme()}
        >
          {t('themes.use')}
        </Button>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          disabled={action.cloudOff}
          loading={action.busy === 'install'}
          onClick={() => void action.install({ use: true })}
        >
          {t('row.install')}
        </Button>
      )}
      {action.conflictDialog}
    </>
  )
}
