// Marketplace theme cards: drawn from MarketThemeSummary without downloading the package.

import { useListingText } from './use-item-text'
import { type KeyboardEvent } from 'react'
import { Alert02Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { type CommunityItem } from '@shared/market-community'
import type { MarketThemeSummary } from '@shared/market-publish'
import { themeVariant } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { ThemePreview } from '@renderer/features/settings/theme-preview'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { formatPublisherLabel } from './discover-model'
import { MarketCardPart } from './item-parts'
import { PublisherField } from './market-card'
import { itemKey } from './model'
import { themePartsOf, useMarketplaceThemeAction } from './theme-hooks'
import { UseHerePill } from './theme-use-here'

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
  const { t } = useTranslation('marketplace')
  const { name, description } = useListingText(item)
  const publisher = formatPublisherLabel(item.handle, item.official)
  const open = () => openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab })

  // A theme follows the account to every computer, so it has no picker of computers.
  const action = useMarketplaceThemeAction(item.id, name)
  const summary = item.theme
  const installed = action.installed
  const installedOn =
    action.hostName !== null && installed
      ? t('themes.installedOnHost', { host: action.hostName })
      : null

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

  const icon = (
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
  )
  const picture = item.themeImage ? (
    <img
      src={item.themeImage}
      alt=""
      loading="lazy"
      decoding="async"
      className="mx-theme-card__img"
    />
  ) : (
    <ThemePreview light={lightPreview} dark={darkPreview} className="mx-theme-card__swatch" />
  )
  const button =
    action.hostName !== null ? (
      <UseHerePill action={action} name={name} onOpen={open} />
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
      <Button
        size="sm"
        variant="secondary"
        disabled={action.cloudOff}
        loading={action.busy === 'install'}
        aria-label={t('row.action', { action: t('get.verb.use'), name })}
        onClick={() => void action.install()}
      >
        {t('get.verb.use')}
      </Button>
    )

  return (
    <>
      <MarketCardPart
        kind="theme"
        kindName={hideKind ? null : t('kind.theme')}
        name={name}
        publisher={publisher}
        verified={item.official}
        description={description}
        icon={icon}
        picture={rich && picture}
        action={button}
        onOpen={open}
      >
        <article
          data-kettu-slot="marketplace-card"
          className={rich ? 'mx-card mx-theme-card' : 'mx-card'}
          tabIndex={0}
          role="link"
          onClick={open}
          onKeyDown={onKeyDown}
        >
          {rich && (
            <div className="mx-theme-card__stage">
              {picture}
              {singleMode && (
                <span className="mx-theme-card__mode">{t(`themes.modeOnly.${singleMode}`)}</span>
              )}
            </div>
          )}

          <div className="mx-card__top">
            {!rich && icon}
            <div className="mx-id">
              <span className="mx-id__name">
                <span title={name}>{name}</span>
                <SummaryContrastBadge contrast={summary?.contrast} />
              </span>
              <span className="mx-id__by">
                <PublisherField name={publisher} verified={item.official} size={12} />
                {!hideKind && !installedOn && <span>{t('kind.theme')}</span>}
                {installedOn && (
                  <span className="mx-id__host" title={installedOn}>
                    {installedOn}
                  </span>
                )}
              </span>
            </div>
            <div
              className="mx-card__act"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              {button}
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
      </MarketCardPart>
      {action.conflictDialog}
    </>
  )
}

/** Compact row action for CommunityRow when rendering a theme listing. */
export function ThemeRowAction({
  item,
  name,
  onOpen,
}: {
  item: CommunityItem
  name: string
  onOpen: () => void
}) {
  const { t } = useTranslation('marketplace')
  const action = useMarketplaceThemeAction(item.id, name)
  return (
    <>
      {action.hostName !== null ? (
        <UseHerePill action={action} name={name} onOpen={onOpen} />
      ) : action.inUse ? (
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
          onClick={() => void action.install()}
        >
          {t('get.verb.use')}
        </Button>
      )}
      {action.conflictDialog}
    </>
  )
}
