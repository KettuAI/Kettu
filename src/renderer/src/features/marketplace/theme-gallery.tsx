// Appearance > Themes gallery: two columns of large cards, each previewing the theme in the app's
// current color mode (the package's image for that mode, else the interface drawn in its colors),
// publisher-zero meta, mode filter chips, and the dashed "Make your own" card at the end.

import { useListingText } from './use-item-text'
import { useMemo, useRef, type KeyboardEvent } from 'react'
import { AiMagicIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { type CommunityItem } from '@shared/market-community'
import { resolveThemeColors } from '@shared/theme-style'
import { resolveEffectiveTheme } from '@shared/theme-tweaks'
import {
  BUILTIN_THEME_ID,
  themeFallbacks,
  themeVariant,
  type Theme,
  type ThemeColors,
  type ThemeMode,
} from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { BUILTIN_COLORS, themeColors } from '@renderer/features/settings/theme-colors'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { chooseTheme, useThemesStore } from '@renderer/stores/themes'
import { openMarketplace } from '@renderer/stores/view'
import {
  buildThemesGalleryModel,
  formatPublisherLabel,
  type CatalogSort,
  type DiscoverSources,
  type ThemeModeFilter,
} from './discover-model'
import { GetPill } from './discover-views'
import { useInstallsLabel } from './hooks'
import { MarketCardPart } from './item-parts'
import { PublisherField } from './market-card'
import { itemKey } from './model'
import { MarketPagination } from './pagination'
import { useMarketPagination } from './pagination-model'
import { askAgent } from './published-model'
import { SummaryContrastBadge } from './theme-cards'
import { useMarketplaceThemeAction } from './theme-hooks'
import { UseHerePill } from './theme-use-here'
import { useColorMode, useFirstLoadable, useThemePreviewImages } from './theme-preview-image'

interface MiniPalette {
  side: string
  main: string
  ink: string
  bubble: string
  code: string
  accent: string
}

function resolveMiniPalette(
  mode: ThemeMode,
  colors?: ThemeColors,
  fullTheme?: Theme | null,
): MiniPalette {
  if (fullTheme !== undefined) {
    const resolved = themeColors(fullTheme, mode)
    return {
      side: resolved['bg-sidebar'],
      main: resolved['bg-app'],
      ink: resolved['text-primary'],
      bubble: resolved['bg-subtle'],
      code: resolved['bg-code-block'],
      accent: resolved.send || resolved['control-on'],
    }
  }
  const resolved = resolveThemeColors(colors, BUILTIN_COLORS[mode])
  const hasCodeBlock =
    typeof colors?.['bg-code-block'] === 'string' && colors['bg-code-block'].trim() !== ''
  const hasSendChain =
    (typeof colors?.send === 'string' && colors.send.trim() !== '') ||
    themeFallbacks(colors ?? {}).some(([token]) => token === 'send')
  const customPrimary =
    (typeof colors?.['primary-from'] === 'string' && colors['primary-from'].trim()) ||
    (typeof colors?.['primary-to'] === 'string' && colors['primary-to'].trim()) ||
    undefined
  return {
    side: resolved['bg-sidebar'],
    main: resolved['bg-app'],
    ink: resolved['text-primary'],
    bubble: resolved['bg-subtle'],
    code: hasCodeBlock ? resolved['bg-code-block'] : resolved['bg-selected'],
    accent: hasSendChain ? resolved.send : (customPrimary ?? resolved.send),
  }
}

function MiniWindowHalf({ palette }: { palette: MiniPalette }) {
  return (
    <>
      <div className="mk4-tc__sd" style={{ background: palette.side }}>
        <b className="mk4-tc__sd-on" style={{ background: palette.ink }} />
        <b className="mk4-tc__sd-a" style={{ background: palette.ink }} />
        <b className="mk4-tc__sd-b" style={{ background: palette.ink }} />
        <b className="mk4-tc__sd-c" style={{ background: palette.ink }} />
      </div>
      <div className="mk4-tc__mn" style={{ background: palette.main }}>
        <span className="mk4-tc__bb" style={{ background: palette.bubble }} />
        <span className="mk4-tc__ln" style={{ background: palette.ink }} />
        <span className="mk4-tc__ln mk4-tc__ln--sub" style={{ background: palette.ink }} />
        <span className="mk4-tc__cd" style={{ background: palette.code }}>
          <i className="mk4-tc__cd-accent" style={{ background: palette.accent }} />
          <i className="mk4-tc__cd-dim" style={{ background: palette.ink }} />
        </span>
        <span
          className="mk4-tc__cp"
          style={{
            background: palette.main,
            boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${palette.ink} 12%, transparent)`,
          }}
        >
          <i style={{ background: palette.accent }} />
        </span>
      </div>
    </>
  )
}

const NO_IMAGES: readonly string[] = []

/** 150px preview: renders the theme's promo image when available, falling back to a mini-window preview. */
export function ThemeGalleryPreview({
  images = NO_IMAGES,
  modes,
  lightColors,
  darkColors,
  fullTheme,
  mode,
}: {
  /** Preview image URLs in the order to try them; the mini window shows once all have failed. */
  images?: readonly string[]
  modes: readonly ('light' | 'dark')[]
  lightColors?: ThemeColors
  darkColors?: ThemeColors
  /** Pass `null` for built-in Kettu or a full `Theme` when installed. */
  fullTheme?: Theme | null
  /** Draw only this color mode (the app's current one), not light and dark side by side. */
  mode?: ThemeMode
}) {
  const { image, onError } = useFirstLoadable(images)
  const hasLight = modes.includes('light')
  const hasDark = modes.includes('dark')
  const hasBoth = hasLight && hasDark && !mode

  const primaryMode: ThemeMode = mode && modes.includes(mode) ? mode : hasLight ? 'light' : 'dark'
  const primaryPalette = useMemo(
    () =>
      resolveMiniPalette(
        primaryMode,
        primaryMode === 'light' ? lightColors : darkColors,
        fullTheme !== undefined ? fullTheme : undefined,
      ),
    [primaryMode, lightColors, darkColors, fullTheme],
  )
  const darkPalette = useMemo(
    () =>
      hasBoth
        ? resolveMiniPalette('dark', darkColors, fullTheme !== undefined ? fullTheme : undefined)
        : null,
    [hasBoth, darkColors, fullTheme],
  )

  if (image) {
    return (
      <div className="mk4-tc__pv mk4-tc__pv--img" aria-hidden="true">
        <img
          src={image}
          alt=""
          loading="lazy"
          decoding="async"
          className="mk4-tc__img"
          onError={onError}
        />
      </div>
    )
  }

  return (
    <div className="mk4-tc__pv" aria-hidden="true">
      <MiniWindowHalf palette={primaryPalette} />
      {darkPalette && (
        <div className="mk4-tc__half">
          <MiniWindowHalf palette={darkPalette} />
        </div>
      )}
    </div>
  )
}

function cardKeyDown(open: () => void) {
  return (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      open()
    }
  }
}

function BuiltinThemeGalleryCard() {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const themesState = useThemesStore((s) => s.state)
  const active = themesState.chosen === BUILTIN_THEME_ID && !themesState.failed
  const effectiveTheme = resolveEffectiveTheme(themesState, BUILTIN_THEME_ID)
  const colorMode = useColorMode()
  const open = () =>
    openMarketplace({
      item: itemKey({ kind: 'theme', id: BUILTIN_THEME_ID }),
      tab: 'themes',
    })

  const picture = (
    <ThemeGalleryPreview modes={['light', 'dark']} fullTheme={effectiveTheme} mode={colorMode} />
  )
  const remote = scope.hostId !== null
  const button = remote ? (
    <UseHerePill
      action={{
        inUse: active,
        canUseHere: true,
        busy: null,
        useTheme: () =>
          chooseTheme(BUILTIN_THEME_ID).catch((error: unknown) => {
            toast(errorMessage(error), undefined, { tone: 'warning' })
          }),
      }}
      name="Kettu"
      onOpen={open}
    />
  ) : active ? (
    <span className="mk4-inuse">
      <Icon icon={Tick02Icon} size={14} />
      <span>{t('themes.inUse')}</span>
    </span>
  ) : (
    <GetPill
      state="done"
      label={t('listing.installed')}
      ariaLabel={t('mcp.openNamed', { name: 'Kettu' })}
      onClick={open}
    />
  )

  return (
    <MarketCardPart
      kind="theme"
      kindName={null}
      name="Kettu"
      publisher="Kettu"
      verified
      description={null}
      fact={t('themes.gallery.builtInFact')}
      used={active}
      picture={picture}
      action={button}
      onOpen={open}
    >
      <article
        className="mk4-tc"
        data-inuse={active ? '' : undefined}
        role="link"
        tabIndex={0}
        onClick={open}
        onKeyDown={cardKeyDown(open)}
      >
        {picture}
        <div className="mk4-tc__b">
          <div className="mk4-tc__id">
            <div className="mk4-tc__n">Kettu</div>
            <div className="mk4-tc__m">
              <PublisherField name="Kettu" verified size={12} />
              <span> · {t('themes.gallery.builtInFact')}</span>
            </div>
          </div>
          <div
            className="mk4-tc__act"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            {button}
          </div>
        </div>
      </article>
    </MarketCardPart>
  )
}

function MarketplaceThemeGalleryCard({
  item,
  modes,
}: {
  item: CommunityItem
  modes: readonly ('light' | 'dark')[]
}) {
  const { t } = useTranslation('marketplace')
  const { name } = useListingText(item)
  const publisher = formatPublisherLabel(item.handle, item.official)
  const installsLabel = useInstallsLabel()
  const action = useMarketplaceThemeAction(item.id, name)
  const open = () =>
    openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab: 'themes' })

  const summary = item.theme
  const colorMode = useColorMode()
  const installedTheme = action.installed?.theme
  const previewImages = useThemePreviewImages(
    action.installed?.id ?? null,
    installedTheme,
    item.themeImage,
  )
  const lightColors =
    summary?.preview.light ??
    (installedTheme ? themeVariant(installedTheme, 'light')?.colors : undefined)
  const darkColors =
    summary?.preview.dark ??
    (installedTheme ? themeVariant(installedTheme, 'dark')?.colors : undefined)

  const hasLight = modes.includes('light')
  const hasDark = modes.includes('dark')
  const fact =
    action.hostName !== null && action.installed
      ? t('themes.installedOnHost', { host: action.hostName })
      : hasLight && !hasDark
        ? t('themes.gallery.lightOnly')
        : !hasLight && hasDark
          ? t('themes.gallery.darkOnly')
          : item.installs !== null && item.installs > 0
            ? installsLabel(item.installs)
            : t('themes.gallery.lightAndDarkFact')

  const picture = (
    <ThemeGalleryPreview
      images={previewImages}
      modes={modes}
      lightColors={lightColors}
      darkColors={darkColors}
      fullTheme={installedTheme}
      mode={colorMode}
    />
  )
  const button =
    action.hostName !== null ? (
      <UseHerePill action={action} name={name} onOpen={open} />
    ) : action.inUse ? (
      <span className="mk4-inuse">
        <Icon icon={Tick02Icon} size={14} />
        <span>{t('themes.inUse')}</span>
      </span>
    ) : action.updateVersion ? (
      <GetPill
        state={action.busy === 'update' ? 'busy' : 'update'}
        label={action.busy === 'update' ? t('row.updating') : t('themes.update')}
        ariaLabel={t('row.action', { action: t('themes.update'), name })}
        onClick={() => void action.install({ update: true })}
      />
    ) : action.installed ? (
      <GetPill
        state={action.busy === 'use' ? 'busy' : 'install'}
        label={t('get.verb.use')}
        ariaLabel={t('row.action', { action: t('get.verb.use'), name })}
        onClick={() => void action.useTheme()}
      />
    ) : (
      <GetPill
        state={action.busy === 'install' ? 'busy' : 'install'}
        label={action.busy === 'install' ? t('row.installing') : t('get.verb.use')}
        ariaLabel={t('row.action', { action: t('get.verb.use'), name })}
        onClick={() => void action.install()}
      />
    )

  return (
    <>
      <MarketCardPart
        kind="theme"
        kindName={null}
        name={name}
        publisher={publisher}
        verified={item.official}
        description={null}
        fact={fact}
        used={action.inUse}
        picture={picture}
        action={button}
        onOpen={open}
      >
        <article
          className="mk4-tc"
          data-inuse={action.inUse ? '' : undefined}
          role="link"
          tabIndex={0}
          onClick={open}
          onKeyDown={cardKeyDown(open)}
        >
          {picture}
          <div className="mk4-tc__b">
            <div className="mk4-tc__id">
              <div className="mk4-tc__n">
                <span title={name}>{name}</span>
                <SummaryContrastBadge contrast={summary?.contrast} />
              </div>
              <div className="mk4-tc__m">
                <PublisherField name={publisher} verified={item.official} size={12} />
                <span> · {fact}</span>
              </div>
            </div>
            <div
              className="mk4-tc__act"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              {button}
            </div>
          </div>
        </article>
      </MarketCardPart>
      {action.conflictDialog}
    </>
  )
}

function MakeYourOwnThemeCard() {
  const { t } = useTranslation('marketplace')
  const startMakeTheme = () => askAgent(t('themes.gallery.makePrompt'), null)

  return (
    <article className="mk4-tc" data-make="">
      <div className="mk4-tc__pv">
        <span className="mk4-tc__mk">
          <Icon icon={AiMagicIcon} size={22} />
          <b>{t('themes.gallery.makeTitle')}</b>
          <span>{t('themes.gallery.makeDesc')}</span>
        </span>
      </div>
      <div className="mk4-tc__b">
        <div className="mk4-tc__id">
          <div className="mk4-tc__n">{t('themes.gallery.newTheme')}</div>
          <div className="mk4-tc__m">{t('themes.gallery.startsPrivate')}</div>
        </div>
        <div className="mk4-tc__act">
          <Button size="sm" variant="secondary" onClick={startMakeTheme}>
            {t('themes.gallery.makeAction')}
          </Button>
        </div>
      </div>
    </article>
  )
}

const THEMES_PAGE_SIZE = 12

const MODE_CHIPS: readonly { id: ThemeModeFilter; labelKey: string }[] = [
  { id: 'all', labelKey: 'page.tabs.all' },
  { id: 'both', labelKey: 'themes.gallery.filterBoth' },
  { id: 'light', labelKey: 'themes.gallery.filterLight' },
  { id: 'dark', labelKey: 'themes.gallery.filterDark' },
]

/** Two-column Themes gallery with Light and dark / Light / Dark filter chips and Make your own. */
export function ThemesGalleryView({
  src,
  sort,
  mode,
  onModeChange,
  showHeading = false,
}: {
  src: DiscoverSources
  sort: CatalogSort
  mode: ThemeModeFilter
  onModeChange: (next: ThemeModeFilter) => void
  showHeading?: boolean
}) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const sectionRef = useRef<HTMLElement | null>(null)

  const model = useMemo(
    () =>
      buildThemesGalleryModel(
        src,
        { mode, sort, includeBuiltIn: scope.hostId === null },
        i18n.language,
      ),
    [src, mode, sort, scope.hostId, i18n.language],
  )

  const pager = useMarketPagination({
    list: 'themes',
    scopeKey: `${mode}|${sort}`,
    entries: model.entries,
    totalCount: model.totalCount,
    totalIsOpen: model.totalIsOpen,
    hasMorePages: model.hasMorePages,
    nextCursor: model.nextCursor,
    needsFullBuffer: model.needsFullBuffer,
    readyCount: model.readyCount,
    loadingMore: model.loadingMore,
    moreError: model.moreError,
    pageSize: THEMES_PAGE_SIZE,
    localCount: model.localCount,
    loadedCommunityCount: model.loadedCommunityCount,
    communityScope: model.communityScope,
    sectionRef,
  })

  // Hide mode chips when every theme supports both light and dark (Light and dark just repeats All).
  const showModeChips = mode !== 'all' || model.modeCounts.light > 0 || model.modeCounts.dark > 0
  const skeletonCount = model.pending ? 4 : pager.pendingSlots
  const allOpen = mode === 'all' && model.totalIsOpen

  return (
    <section ref={sectionRef} className="mx-dsec" style={{ marginTop: showHeading ? 24 : 18 }}>
      {showHeading && (
        <div className="mx-sechead">
          <h2>{t('appearance.subThemes')}</h2>
          {!model.pending && (
            <span className="mx-sechead__n">
              {allOpen
                ? t('sections.countOpen', { count: model.modeCounts.all })
                : model.modeCounts.all}
            </span>
          )}
        </div>
      )}
      {showModeChips && (
        <div
          className="mx-filters"
          style={{ marginTop: showHeading ? 10 : 0 }}
          role="group"
          aria-label={t('themes.gallery.modeFilterLabel')}
        >
          {MODE_CHIPS.map((chip) => {
            const count = model.modeCounts[chip.id]
            if (chip.id !== 'all' && count === 0 && mode !== chip.id) return null
            const chipOpen = chip.id === 'all' ? allOpen : model.hasMorePages && count > 0
            return (
              <button
                key={chip.id}
                type="button"
                className="mx-fchip"
                aria-pressed={mode === chip.id}
                onClick={() => onModeChange(chip.id)}
              >
                <span>{t(chip.labelKey as 'page.tabs.all')}</span>
                <small>{chipOpen ? t('sections.countOpen', { count }) : count}</small>
              </button>
            )
          })}
        </div>
      )}

      <div className="mk4-themes mk4-themes--gallery">
        {pager.shown.map((entry) =>
          entry.kind === 'builtin' ? (
            <BuiltinThemeGalleryCard key={entry.key} />
          ) : (
            <MarketplaceThemeGalleryCard key={entry.key} item={entry.item} modes={entry.modes} />
          ),
        )}
        {skeletonCount > 0 &&
          Array.from({ length: skeletonCount }, (_, idx) => (
            <div key={`skel-${idx}`} className="mk4-tc mk4-tc--skeleton" aria-hidden="true">
              <Skeleton className="mk4-tc__pv" />
              <div className="mk4-tc__b">
                <div className="mk4-tc__id">
                  <Skeleton className="k-mkt-skeleton__name" />
                  <Skeleton className="k-mkt-skeleton__line" style={{ marginTop: 6 }} />
                </div>
              </div>
            </div>
          ))}
        {!model.pending && !pager.pageLoading && pager.isLastPage && <MakeYourOwnThemeCard />}
      </div>

      {!model.pending && (
        <MarketPagination
          page={pager.page}
          totalPages={pager.totalPages}
          totalCount={pager.totalCount}
          totalIsOpen={pager.totalIsOpen}
          hasMorePages={pager.hasMorePages}
          rangeStart={pager.rangeStart}
          rangeEnd={pager.rangeEnd}
          loading={pager.pageLoading}
          error={pager.moreError}
          onPageChange={pager.goToPage}
          onRetry={pager.retryLoad}
        />
      )}
    </section>
  )
}
