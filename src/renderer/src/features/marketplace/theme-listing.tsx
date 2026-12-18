// Theme listing detail page: large preview with light/dark & screen switcher, parts list,
// amber contrast warning, custom CSS note, and install/use/update/remove actions.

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
  Moon02Icon,
  MoreHorizontalIcon,
  PaintBoardIcon,
  RefreshIcon,
  Shield01Icon,
  SourceCodeIcon,
  Sun03Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  communityDescription,
  communityName,
  resolveCommunityAbout,
} from '@shared/market-community'
import type { MarketListing, MarketThemePart } from '@shared/market-publish'
import { cleanItemCopy } from '@shared/marketplace-item'
import { THEME_MODES, themeVariant, type ThemeColors, type ThemeMode } from '@shared/themes'
import { resolvePreviewStageColors } from '@shared/theme-style'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Alert, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { toast } from '@renderer/components/ui/toast'
import { CONFIRM } from '@renderer/features/settings/controls'
import {
  BUILTIN_COLORS,
  themeColors,
  themeContrast,
  themeFile,
} from '@renderer/features/settings/theme-colors'
import { ThemePreview } from '@renderer/features/settings/theme-preview'
import { useDark } from '@renderer/hooks/use-dark'
import { basename, dirname, mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { receiveThemes } from '@renderer/stores/themes'
import { installMarketplaceThemeOnHost, useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { checkCommunityListingUpdate } from './detail-update-check'
import { formatPublisherLabel } from './discover-model'
import { useInstallsLabel } from './hooks'
import { itemKey } from './model'
import type { NeedItem } from './item-page-model'
import {
  BeforeYouInstallBox,
  ItemFactsStrip,
  ItemHero,
  ItemHostsSection,
  PublisherBox,
  type FactItem,
} from './item-page-parts'
import { runBatchHostInstall, useMarketplaceScopeInfo, useMultiHostThemeStatus } from './multi-host'
import { MultiHostInstallAction } from './multi-host-ui'
import { publisherItem } from './published-keys'
import { ReportDialog } from './report-dialog'
import { summaryContrastTotal, themePartsOf, useMarketplaceThemeAction } from './theme-hooks'

const formatRatio = (ratio: number) => (Math.floor(ratio * 100) / 100).toFixed(2)

export function ThemeListingPage({
  listing,
  themeImage,
  tab,
  back,
  preview = false,
}: {
  listing: MarketListing
  themeImage: string | null
  tab: MarketplaceTab
  back: () => void
  preview?: boolean
}) {
  const { t, i18n } = useTranslation(['marketplace', 'settings', 'common', 'files'])
  const scope = useHostScope()
  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
  const locale = i18n.language
  const appDark = useDark()
  const installsLabel = useInstallsLabel()
  const [reporting, setReporting] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)
  const showMultiHost = !preview && isMultiHost
  const multi = useMultiHostThemeStatus(listing.id, showMultiHost)

  const localizedName = communityName(listing, locale)
  const localizedDescription = communityDescription(listing, locale)
  const resolvedAbout = resolveCommunityAbout(listing, locale)
  const publisherName = formatPublisherLabel(listing.handle, listing.official)
  const installsText =
    listing.visibility === 'private'
      ? null
      : listing.installs > 0
        ? installsLabel(listing.installs)
        : null
  const updated = Date.parse(listing.updatedAt)

  const action = useMarketplaceThemeAction(listing.id, localizedName)
  const installed = preview ? undefined : action.installed
  const summary = listing.theme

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
  const [showPhoto, setShowPhoto] = useState(false)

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

  const facts: FactItem[] = [
    { label: t('marketplace:themes.facts.modes'), value: modesFact },
    {
      label: t('marketplace:itemPage.facts.changes'),
      value: (changeParts.length > 0 ? changeParts : parts)
        .slice(0, 3)
        .map((part) => t(`marketplace:themes.parts.${part}`))
        .join(' · '),
    },
    {
      label: t('marketplace:itemPage.facts.fonts'),
      value: hasCustomFonts
        ? t('marketplace:itemPage.theme.fontsCustom')
        : t('marketplace:itemPage.theme.fontsKeepsYours'),
    },
    {
      label: t('marketplace:listing.facts.version'),
      value: <span className="mx-mono">{listing.version}</span>,
    },
    ...(!Number.isNaN(updated)
      ? [{ label: t('marketplace:listing.facts.updated'), value: mediumAgo(updated) }]
      : []),
  ]

  const needs: NeedItem[] = [
    hasCss
      ? {
          icon: SourceCodeIcon,
          title: t('marketplace:themes.before.cssTitle'),
          detail: t('marketplace:themes.before.cssDetail'),
        }
      : {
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

  const exportInstalled = async () => {
    if (!installed) return
    try {
      const saved = await window.kettu.themes.export(themeFile(installed.theme))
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
    if (!installed) return
    try {
      await window.kettu.themes.reveal(installed.id)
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

  const localInstalled = !showMultiHost && scope.hostId === null ? installed : undefined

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
            label: t('settings:appearance.theme.export'),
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
            label: t('settings:appearance.theme.remove'),
            icon: Delete02Icon,
            danger: true,
            divider: true,
            onSelect: () => setRemoveOpen(true),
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

  const handleMultiInstallAll = (hostIds: (string | null)[]) => {
    if (batchBusy) return
    setBatchBusy(true)
    void runBatchHostInstall(localizedName, targetHosts, hostIds, async (targetScope) => {
      const res = await installMarketplaceThemeOnHost(targetScope.hostId, listing.id, {
        use: false,
      })
      if (res.status === 'installed') {
        void targetScope.useMarketplaceStore.getState().loadCommunityInstalled(true)
        return true
      }
      return false
    }).finally(() => setBatchBusy(false))
  }

  return (
    <>
      <ItemHero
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
        installs={installsText}
        description={localizedDescription}
        actions={
          <>
            {preview ? (
              <Button disabled>{t('marketplace:row.install')}</Button>
            ) : showMultiHost ? (
              <MultiHostInstallAction
                itemName={localizedName}
                hosts={targetHosts}
                summary={multi.summary}
                busy={batchBusy || action.busy !== null}
                size="md"
                heroPrimary
                allowInstallAllOnline={!action.cloudOff}
                onInstallHost={(targetHostId) =>
                  void action.installOnHost(targetHostId, { use: false })
                }
                onInstallAllOnline={handleMultiInstallAll}
              />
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
                      {t('marketplace:themes.home.useTheme')}
                    </Button>
                  )}
                </>
              ) : (
                <span className="mx-done mx-done--hero">
                  <Icon icon={Tick02Icon} size={14} />
                  {t('marketplace:listing.installed')}
                </span>
              )
            ) : (
              <Button
                size="md"
                variant="secondary"
                disabled={action.cloudOff}
                loading={action.busy === 'install'}
                onClick={() => void action.install({ use: false })}
              >
                {t('marketplace:row.install')}
              </Button>
            )}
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

      {showMultiHost && (
        <ItemHostsSection
          hosts={targetHosts}
          isHostInstalled={multi.isHostInstalled}
          isHostBusy={() => batchBusy || action.busy !== null}
          installedSubtitle={(hostId) =>
            hostId === null && multi.localInUse
              ? t('marketplace:multiHost.detail.installedInUse')
              : t('marketplace:multiHost.detail.installedSimple')
          }
          onInstallHost={(targetHostId) => void action.installOnHost(targetHostId, { use: false })}
          onManageHost={(targetHostId) => {
            const themeId = multi.themeIdForHost(targetHostId)
            if (targetHostId === null && themeId) {
              openMarketplace({
                item: itemKey({ kind: 'theme', id: themeId }),
                tab: 'installed',
                subtab: 'themes',
                hostId: null,
              })
            } else {
              openMarketplace({
                tab: 'installed',
                subtab: 'themes',
                hostId: targetHostId,
              })
            }
          }}
        />
      )}

      <ItemFactsStrip facts={facts} />

      <div className="mx-cols">
        <div className="mx-main">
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

          <section>
            <div className="mx-tprev-head">
              <h2>{t('marketplace:itemPage.theme.previewHeading')}</h2>
              <div className="mx-tprev-controls">
                {themeImage && (
                  <button
                    type="button"
                    className="mx-inline-link"
                    onClick={() => setShowPhoto((v) => !v)}
                  >
                    {showPhoto
                      ? t('marketplace:themes.preview.screens.session')
                      : t('marketplace:themes.preview.screens.image')}
                  </button>
                )}
                {!showPhoto && (
                  <div
                    className="mx-tprev-mode"
                    role="group"
                    aria-label={t('settings:appearance.colorMode.name')}
                  >
                    {THEME_MODES.map((mode) => {
                      const supported = supportedModes.includes(mode)
                      return (
                        <button
                          key={mode}
                          type="button"
                          className="mx-tprev-mode__btn"
                          disabled={!supported}
                          aria-pressed={activeMode === mode}
                          onClick={() => setPickedMode(mode)}
                        >
                          <Icon icon={mode === 'light' ? Sun03Icon : Moon02Icon} size={13} />
                          <span>{t(`settings:appearance.colorMode.${mode}`)}</span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>

            {showPhoto && themeImage ? (
              <div className="mx-theme-stage mx-theme-stage--image">
                <img
                  src={themeImage}
                  alt={localizedName}
                  decoding="async"
                  className="mx-theme-stage__photo"
                />
              </div>
            ) : (
              <div className="mx-tprev" data-theme={activeMode} style={stageStyle} aria-hidden>
                <div className="mx-tprev__side">
                  <span className="mx-tprev__side-lbl">
                    {t('marketplace:itemPage.theme.previewSessions')}
                  </span>
                  <span className="mx-tprev__side-item" data-active="">
                    {t('marketplace:itemPage.theme.previewSession1')}
                  </span>
                  <span className="mx-tprev__side-item">
                    {t('marketplace:itemPage.theme.previewSession2')}
                  </span>
                  <span className="mx-tprev__side-item">
                    {t('marketplace:itemPage.theme.previewSession3')}
                  </span>
                </div>
                <div className="mx-tprev__main">
                  <div className="mx-tprev__bubble">
                    {t('marketplace:itemPage.theme.previewUserBubble')}
                  </div>
                  <div className="mx-tprev__text">
                    {t('marketplace:itemPage.theme.previewReplyBefore')}
                    <code>{t('marketplace:itemPage.theme.previewReplyCode')}</code>
                    {t('marketplace:itemPage.theme.previewReplyAfter')}
                  </div>
                  <div className="mx-tprev__code">
                    <span className="tok-kw">{t('marketplace:itemPage.theme.previewCodeCmd')}</span>{' '}
                    <span className="tok-cmt">
                      {t('marketplace:itemPage.theme.previewCodeComment')}
                    </span>
                  </div>
                  <div className="mx-tprev__composer">
                    <span>{t('marketplace:itemPage.theme.previewComposer')}</span>
                    <span className="mx-tprev__send" />
                  </div>
                </div>
              </div>
            )}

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

          {hasCss && (
            <Alert variant="info" className="mx-theme-alert">
              <Icon icon={InformationCircleIcon} size={16} />
              <AlertTitle>{t('marketplace:themes.cssNote.title')}</AlertTitle>
              <AlertDescription>{t('marketplace:themes.cssNote.description')}</AlertDescription>
            </Alert>
          )}

          {resolvedAbout && (
            <section className="mx-theme-section">
              <div className="mx-about-head">
                <h2>{t('marketplace:redesign.item.about')}</h2>
                {resolvedAbout.englishFallback && (
                  <span
                    className="mx-pill"
                    title={t('marketplace:redesign.item.originalLanguageHint')}
                  >
                    {t('marketplace:redesign.item.originalEnglish')}
                  </span>
                )}
              </div>
              <p
                className="mx-prose mx-prose--pre"
                lang={resolvedAbout.englishFallback ? 'en' : undefined}
              >
                {cleanItemCopy(resolvedAbout.text)}
              </p>
            </section>
          )}
        </div>

        <aside className="mx-side">
          <BeforeYouInstallBox items={needs} />
          <PublisherBox
            name={publisherName}
            verified={listing.official}
            subtitle={
              listing.official
                ? `@${listing.handle} · ${t('marketplace:itemPage.officialPublisher')}`
                : `@${listing.handle}`
            }
            onOpenPublisher={() =>
              openMarketplace({
                item: publisherItem(listing.handle),
                tab,
              })
            }
            onReport={preview || !listing.mine ? () => setReporting(true) : undefined}
            reportDisabled={preview}
          />
        </aside>
      </div>

      {action.conflictDialog}

      <AlertDialog surface="confirm" open={removeOpen} onOpenChange={setRemoveOpen}>
        <AlertDialogContent className={CONFIRM}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('settings:appearance.theme.removeTitle', { name: installed?.theme.name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('settings:appearance.theme.removeDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setRemoveOpen(false)
                if (!installed) return
                const { id, theme } = installed
                void window.kettu.themes
                  .remove(id)
                  .then(async () => {
                    receiveThemes(await window.kettu.themes.get())
                    toast(t('settings:appearance.theme.removed', { name: theme.name }))
                    if (tab === 'installed') back()
                  })
                  .catch((error: unknown) => {
                    toast(errorMessage(error), undefined, { tone: 'warning' })
                  })
              }}
            >
              {t('settings:appearance.theme.removeConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ReportDialog listing={listing} open={reporting} onOpenChange={setReporting} />
    </>
  )
}
