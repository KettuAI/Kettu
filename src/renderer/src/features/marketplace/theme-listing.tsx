// Theme listing detail page: the big preview first (light / dark, a few typical views, the
// package's picture for the mode when it has one), then the header, the facts grid, contrast and
// custom CSS notes, what installing changes and the description.

import { useMemo, useState, type CSSProperties } from 'react'
import {
  Alert02Icon,
  ArrowReloadHorizontalIcon,
  Copy01Icon,
  Delete02Icon,
  FileExportIcon,
  Flag02Icon,
  FolderOpenIcon,
  InformationCircleIcon,
  MoreHorizontalIcon,
  PaintBoardIcon,
  RefreshIcon,
  Shield01Icon,
  SourceCodeIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { communityDescription, communityName } from '@shared/market-community'
import type { MarketListing, MarketThemePart } from '@shared/market-publish'
import { cleanItemCopy } from '@shared/marketplace-item'
import {
  parseStandaloneThemeFile,
  THEME_MODES,
  themeNeedsPackageExport,
  themeVariant,
  type ThemeColors,
  type ThemeMode,
} from '@shared/themes'
import { resolvePreviewStageColors } from '@shared/theme-style'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Alert, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { toast } from '@renderer/components/ui/toast'
import {
  BUILTIN_COLORS,
  themeColors,
  themeContrast,
  themeFile,
} from '@renderer/features/settings/theme-colors'
import { ThemePreview } from '@renderer/features/settings/theme-preview'
import { useReason } from '@renderer/features/settings/theme-reason'
import { useDark } from '@renderer/hooks/use-dark'
import { basename, dirname } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { checkCommunityListingUpdate } from './detail-update-check'
import { formatPublisherLabel } from './discover-model'
import type { NeedItem } from './item-page-model'
import { ItemFactsStrip, ItemHero, type FactItem } from './item-page-parts'
import {
  linkFacts,
  listingFacts,
  listingLinks,
  listingReadme,
  listingTextLanguages,
} from './item-page-facts'
import { ListingReadme, ScreenshotsSection, WhatHappensSection } from './item-page-sections'
import { publisherItem } from './published-keys'
import { ReportDialog } from './report-dialog'
import { useInstalledLine, useNeededKettu } from './share-hooks'
import { CopyLinkButton, UpdateKettuButton } from './share-link'
import { SaveThemeDialog } from './save-theme-dialog'
import {
  summaryContrastTotal,
  themePartsOf,
  uninstallMarketplaceTheme,
  useMarketplaceThemeAction,
} from './theme-hooks'
import { useThemePreviewImages } from './theme-preview-image'
import { ThemeStage } from './theme-stage'

const formatRatio = (ratio: number) => (Math.floor(ratio * 100) / 100).toFixed(2)

export function ThemeListingPage({
  listing,
  themeImage,
  screenshots = [],
  tab,
  back,
  preview = false,
}: {
  listing: MarketListing
  themeImage: string | null
  /** The listing's screenshots as the host's data URLs. */
  screenshots?: readonly string[]
  tab: MarketplaceTab
  back: () => void
  preview?: boolean
}) {
  const { t, i18n } = useTranslation(['marketplace', 'settings', 'common', 'files'])
  const scope = useHostScope()
  const formatReason = useReason()
  const locale = i18n.language
  const appDark = useDark()
  const [reporting, setReporting] = useState(false)
  const [savePackageOpen, setSavePackageOpen] = useState(false)
  const [checkingUpdates, setCheckingUpdates] = useState(false)

  const localizedName = communityName(listing, locale)
  const localizedDescription = communityDescription(listing, locale)
  const publisherName = formatPublisherLabel(listing.handle, listing.official)
  const updated = Date.parse(listing.updatedAt)

  const action = useMarketplaceThemeAction(listing.id, localizedName)
  const installed = preview ? undefined : action.installed
  const summary = listing.theme
  const installedLine = useInstalledLine()
  const needsKettu = useNeededKettu(listing, !preview && !installed)

  const supportedModes: ThemeMode[] = useMemo(() => {
    if (summary?.modes && summary.modes.length > 0) return [...summary.modes]
    if (installed) {
      const list = THEME_MODES.filter((mode) => installed.theme[mode] !== undefined)
      if (list.length > 0) return list
    }
    return ['light', 'dark']
  }, [summary, installed])

  const defaultMode: ThemeMode = supportedModes.includes(appDark ? 'dark' : 'light')
    ? appDark
      ? 'dark'
      : 'light'
    : supportedModes[0]!
  const [pickedMode, setPickedMode] = useState<ThemeMode | null>(null)
  const activeMode: ThemeMode =
    pickedMode && supportedModes.includes(pickedMode) ? pickedMode : defaultMode

  const parts: MarketThemePart[] = useMemo(() => {
    if (summary?.parts && summary.parts.length > 0) return [...summary.parts]
    if (installed) return themePartsOf(installed.theme, installed.hasCss)
    return ['colors']
  }, [summary, installed])

  const hasCss = summary?.css === true || installed?.hasCss === true
  const installedContrast = useMemo(
    () => (installed ? themeContrast(installed.theme) : null),
    [installed],
  )
  const summaryContrastCount = summaryContrastTotal(summary?.contrast)
  const hasContrastWarning = installedContrast
    ? installedContrast.length > 0
    : summaryContrastCount > 0

  const lightPreview =
    summary?.preview.light ??
    (installed ? themeVariant(installed.theme, 'light')?.colors : undefined)
  const darkPreview =
    summary?.preview.dark ?? (installed ? themeVariant(installed.theme, 'dark')?.colors : undefined)

  const resolvedColors = useMemo(() => {
    const resolved: Record<string, string> = installed
      ? themeColors(installed.theme, activeMode)
      : resolvePreviewStageColors(
          summary?.preview[activeMode] as ThemeColors | undefined,
          BUILTIN_COLORS[activeMode],
        )
    return resolved
  }, [installed, summary, activeMode])

  const stageStyle = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(resolvedColors).map(([token, value]) => [`--${token}`, value]),
      ) as CSSProperties,
    [resolvedColors],
  )

  const swatches = useMemo(() => {
    const keys = [
      'bg-app',
      'bg-sidebar',
      'text-primary',
      'control-on',
      'success',
      'warning',
    ] as const
    return keys.map((k) => resolvedColors[k]).filter((color): color is string => Boolean(color))
  }, [resolvedColors])

  const modesFact =
    supportedModes.length === 2
      ? t('marketplace:themes.modesBoth')
      : t(`marketplace:themes.modeOnly.${supportedModes[0]!}`)

  const hasCustomFonts = parts.includes('fonts')
  const changeParts = parts.filter((part) => part !== 'fonts')

  const facts: FactItem[] = listingFacts(
    {
      version: listing.version,
      updated: Number.isNaN(updated) ? null : updated,
      installs: listing.visibility === 'private' ? null : listing.installs,
      languages: listingTextLanguages(listing),
      license: listing.license ?? installed?.theme.license ?? null,
      swap: {
        size: { label: t('marketplace:themes.facts.modes'), value: modesFact },
        source: {
          label: t('marketplace:itemPage.facts.changes'),
          value: (changeParts.length > 0 ? changeParts : parts)
            .map((part) => t(`marketplace:themes.parts.${part}`))
            .join(' · '),
        },
      },
    },
    t,
  )
  facts.push(
    {
      label: t('marketplace:itemPage.facts.fonts'),
      value: hasCustomFonts
        ? t('marketplace:itemPage.theme.fontsCustom')
        : t('marketplace:itemPage.theme.fontsKeepsYours'),
    },
    ...linkFacts(listingLinks(listing), t),
  )
  const readme = listingReadme(listing)
  const previewImages = useThemePreviewImages(
    installed?.id ?? null,
    installed?.theme,
    themeImage,
    activeMode,
  )

  const needs: NeedItem[] = [
    hasCss
      ? {
          group: 'adds',
          icon: SourceCodeIcon,
          title: t('marketplace:themes.before.cssTitle'),
          detail: t('marketplace:themes.before.cssDetail'),
        }
      : {
          group: 'adds',
          icon: PaintBoardIcon,
          title: t('marketplace:itemPage.theme.colorsOnlyTitle'),
          detail: t('marketplace:itemPage.theme.colorsOnlyDetail'),
        },
    {
      icon: Shield01Icon,
      title: t('marketplace:itemPage.theme.warningsTitle'),
      detail: t('marketplace:itemPage.theme.warningsDetail'),
    },
    {
      icon: RefreshIcon,
      title: t('marketplace:itemPage.theme.staysOnTitle'),
      detail: t('marketplace:itemPage.theme.staysOnDetail'),
    },
    ...(hasContrastWarning
      ? [
          {
            icon: Alert02Icon,
            title: t('marketplace:themes.contrastWarningTitle'),
            detail: t('marketplace:themes.contrastBeforeDetail'),
            tone: 'warn' as const,
          },
        ]
      : []),
  ]

  const localInstalled = scope.hostId === null ? installed : undefined
  const needsPackageExport = useMemo(
    () => (localInstalled ? themeNeedsPackageExport(localInstalled) : false),
    [localInstalled],
  )

  const exportInstalled = async () => {
    if (!localInstalled) return
    if (needsPackageExport) {
      setSavePackageOpen(true)
      return
    }
    const text = themeFile(localInstalled.theme)
    const checked = parseStandaloneThemeFile(text)
    if (!checked.ok && checked.error.code === 'missing-asset') {
      setSavePackageOpen(true)
      return
    }
    try {
      const saved = await window.kettu.themes.export(text)
      if (saved) {
        toast(
          t('settings:appearance.theme.exported', {
            file: basename(saved),
            folder: basename(dirname(saved)),
          }),
        )
      }
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }

  const revealInstalled = async () => {
    if (!localInstalled) return
    try {
      await window.kettu.themes.reveal(localInstalled.id)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }

  const handleCheckUpdates = async () => {
    if (!installed || checkingUpdates) return
    setCheckingUpdates(true)
    try {
      await checkCommunityListingUpdate({
        scope,
        listingId: listing.id,
        installedVersion: installed.marketplace?.version ?? null,
        name: localizedName,
        cloudOff: action.cloudOff,
      })
    } finally {
      setCheckingUpdates(false)
    }
  }

  const overflowItems: MenuItem[] = [
    ...(localInstalled
      ? [
          {
            label: checkingUpdates
              ? t('marketplace:updates.checking')
              : t('marketplace:updates.check'),
            icon: ArrowReloadHorizontalIcon,
            disabled: checkingUpdates,
            onSelect: () => void handleCheckUpdates(),
          },
          {
            label: needsPackageExport
              ? t('marketplace:themes.home.export.savePackage')
              : t('settings:appearance.theme.export'),
            icon: FileExportIcon,
            onSelect: () => void exportInstalled(),
          },
          {
            label: isWeb
              ? t('files:preview.copyPath')
              : t('settings:agents.showIn', { name: fileManagerName() }),
            icon: isWeb ? Copy01Icon : FolderOpenIcon,
            onSelect: () => void revealInstalled(),
          },
          {
            label: t('settings:appearance.theme.removeImmediate'),
            icon: Delete02Icon,
            danger: true,
            divider: true,
            onSelect: () => {
              if (!localInstalled) return
              void uninstallMarketplaceTheme({
                id: localInstalled.id,
                name: localInstalled.theme.name,
                listingId: listing.id,
                formatReason,
                onRemoved: () => {
                  setSavePackageOpen(false)
                  if (tab === 'installed') back()
                },
              })
            },
          },
        ]
      : []),
    ...(preview || !listing.mine
      ? [
          {
            label: t('marketplace:redesign.item.reportProblem'),
            icon: Flag02Icon,
            disabled: preview,
            divider: Boolean(localInstalled),
            onSelect: () => setReporting(true),
          },
        ]
      : []),
  ]

  return (
    <>
      <ThemeStage
        name={localizedName}
        modes={supportedModes}
        mode={activeMode}
        onMode={setPickedMode}
        images={previewImages}
        colorsStyle={stageStyle}
      />

      <ItemHero
        kind="theme"
        tile={
          <ThemePreview
            light={lightPreview}
            dark={darkPreview}
            mode={activeMode}
            className="mx-theme-hero-tile"
          />
        }
        name={localizedName}
        publisher={publisherName}
        verified={listing.official}
        kindLabel={t('marketplace:kind.theme')}
        description={localizedDescription}
        note={
          needsKettu
            ? t('marketplace:share.needsKettu', {
                needed: needsKettu.kettu,
                current: needsKettu.current,
              })
            : installedLine(installed?.marketplace?.version, action.updateVersion)
        }
        onPublisher={
          preview ? undefined : () => openMarketplace({ item: publisherItem(listing.handle), tab })
        }
        actions={
          <>
            {preview ? (
              <Button disabled>{t('marketplace:get.verb.use')}</Button>
            ) : installed ? (
              scope.hostId === null ? (
                <>
                  {action.updateVersion && (
                    <Button
                      size="md"
                      variant="primary"
                      loading={action.busy === 'update'}
                      onClick={() => void action.install({ update: true })}
                    >
                      {t('marketplace:community.update', { version: action.updateVersion })}
                    </Button>
                  )}
                  {action.inUse ? (
                    <span className="mx-done mx-done--hero">
                      <Icon icon={Tick02Icon} size={14} />
                      {t('marketplace:themes.inUse')}
                    </span>
                  ) : (
                    <Button
                      size="md"
                      variant={action.updateVersion ? 'secondary' : 'primary'}
                      loading={action.busy === 'use'}
                      onClick={() => void action.useTheme()}
                    >
                      {t('marketplace:get.verb.use')}
                    </Button>
                  )}
                </>
              ) : (
                <span className="mx-done mx-done--hero">
                  <Icon icon={Tick02Icon} size={14} />
                  {t('marketplace:listing.installed')}
                </span>
              )
            ) : needsKettu ? (
              <UpdateKettuButton />
            ) : (
              <Button
                size="md"
                variant="secondary"
                disabled={action.cloudOff}
                loading={action.busy === 'install'}
                onClick={() => void action.install()}
              >
                {t('marketplace:get.verb.use')}
              </Button>
            )}
            <CopyLinkButton url={listing.shareUrl} />
            {overflowItems.length > 0 && (
              <Dropdown
                align="end"
                items={overflowItems}
                trigger={({ open, toggle }) => (
                  <Button
                    size="md"
                    variant="ghost"
                    icon={<Icon icon={MoreHorizontalIcon} size={16} />}
                    aria-label={t('marketplace:listing.more', { name: localizedName })}
                    aria-haspopup="menu"
                    aria-expanded={open}
                    onClick={toggle}
                  />
                )}
              />
            )}
          </>
        }
      />

      <ItemFactsStrip facts={facts} />

      <div className="mx-cols">
        {hasContrastWarning && (
          <Alert variant="warning" className="mx-theme-alert">
            <Icon icon={Alert02Icon} size={16} />
            <AlertTitle>{t('marketplace:themes.contrastWarningTitle')}</AlertTitle>
            <AlertDescription>
              {installedContrast ? (
                <>
                  <p>
                    {t('marketplace:themes.contrastWarningInstalled', {
                      count: installedContrast.length,
                    })}
                  </p>
                  <div className="mx-theme-contrast-list">
                    {[...installedContrast]
                      .sort((a, b) => a.ratio - b.ratio)
                      .slice(0, 4)
                      .map((issue) => (
                        <span key={`${issue.mode}-${issue.fg}-${issue.bg}`}>
                          {t('settings:appearance.theme.contrastPair', {
                            mode: t(`settings:appearance.colorMode.${issue.mode}`),
                            fg: issue.fg,
                            bg: issue.bg,
                            ratio: formatRatio(issue.ratio),
                          })}
                        </span>
                      ))}
                  </div>
                </>
              ) : (
                <p>
                  {t('marketplace:themes.contrastWarningSummary', {
                    count: summaryContrastCount,
                  })}
                </p>
              )}
            </AlertDescription>
          </Alert>
        )}

        {hasCss && (
          <Alert variant="info" className="mx-theme-alert">
            <Icon icon={InformationCircleIcon} size={16} />
            <AlertTitle>{t('marketplace:themes.cssNote.title')}</AlertTitle>
            <AlertDescription>{t('marketplace:themes.cssNote.description')}</AlertDescription>
          </Alert>
        )}

        {screenshots.length > 0 && (
          <ScreenshotsSection
            images={screenshots.map((src, index) => ({
              src,
              alt: t('marketplace:itemPage.v5.screenshotAlt', {
                name: localizedName,
                count: index + 1,
              }),
            }))}
          />
        )}

        <WhatHappensSection items={needs} />

        {readme && (
          <ListingReadme
            original={readme.original}
            versions={readme.versions}
            render={(text) => <p className="mx-prose mx-prose--pre">{cleanItemCopy(text)}</p>}
          />
        )}

        <section>
          <div className="mx-tprev-foot">
            {swatches.length > 0 && (
              <span className="mx-swatches" aria-hidden="true">
                {swatches.map((color, idx) => (
                  <i key={`${color}-${idx}`} style={{ background: color }} />
                ))}
              </span>
            )}
            <span className="mx-tprev-note">{t('marketplace:itemPage.theme.previewNote')}</span>
          </div>
        </section>
      </div>

      {action.conflictDialog}

      {localInstalled && (
        <SaveThemeDialog
          key={localInstalled.id}
          open={savePackageOpen}
          onOpenChange={setSavePackageOpen}
          themeId={localInstalled.id}
          baseTheme={localInstalled.theme}
        />
      )}

      <ReportDialog listing={listing} open={reporting} onOpenChange={setReporting} />
    </>
  )
}
