// A theme's page: a window wearing it, light and dark, what it changes besides colors, and Install,
// which leaves the look as it is until the user puts the theme on.

import { useMemo, useState } from 'react'
import {
  ArrowDown01Icon,
  InformationCircleIcon,
  ArrowReloadHorizontalIcon,
  ArrowUp02Icon,
  ComputerIcon,
  Copy01Icon,
  Delete02Icon,
  FileExportIcon,
  FolderOpenIcon,
  PaintBoardIcon,
  SourceCodeIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import type { MarketThemePart } from '@shared/market-publish'
import {
  parseStandaloneThemeFile,
  THEME_MODES,
  themeNeedsPackageExport,
  themeVariant,
  type InstalledTheme,
  type ThemeColors,
  type ThemeMode,
} from '@shared/themes'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { toast } from '@renderer/components/ui/toast'
import { themeContrast, themeFile } from '@renderer/features/settings/theme-colors'
import { useReason } from '@renderer/features/settings/theme-reason'
import { basename, dirname } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { checkCommunityListingUpdate } from './detail-update-check'
import { ItemNotice } from './item-frame'
import { listingLinks } from './item-page-facts'
import { NeedsKettuNotice, PreviewButton, UpdateKettu } from './listed-parts'
import { listingAbout, useListedItem } from './use-listed-item'
import type { ListedPageProps } from './listed-page'
import { ItemButton, ItemPage, MoreMenu, type ItemAction } from './market-item'
import { AskShelf, ReadmeShelf, ShotsShelf } from './market-item-parts'
import { installsFact, licenseFact, linkFact, updatedFact, versionFact } from './market-facts'
import { ThemeWindow } from './market-pictures'
import { SwatchTile } from './market-tiles'
import { MarketButton, MarketStatus } from './market-ui'
import { itemKey } from './model'
import { Line, LinesShelf } from './plugin-lines'
import { SaveThemeDialog } from './save-theme-dialog'
import {
  summaryContrastTotal,
  themePartsOf,
  uninstallMarketplaceTheme,
  useMarketplaceThemeAction,
} from './theme-hooks'
import { useColorMode, useFirstLoadable, useThemePreviewImages } from './theme-preview-image'

export function ListedThemePage({
  listing,
  themeImage = null,
  screenshots = [],
  tab,
  back,
  preview = false,
}: ListedPageProps) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const appMode = useColorMode()
  const [picked, setPicked] = useState<ThemeMode | null>(null)
  const item = useListedItem(listing, { preview })
  const { name } = item
  const action = useMarketplaceThemeAction(listing.id, name)
  const installed = preview ? undefined : action.installed
  const inUse = !preview && action.inUse
  const summary = listing.theme

  const colors = (mode: ThemeMode): ThemeColors | undefined =>
    installed ? themeVariant(installed.theme, mode)?.colors : summary?.preview[mode]
  const declared = summary?.modes.length
    ? summary.modes
    : THEME_MODES.filter((mode) => colors(mode) !== undefined)
  const modes = declared.length > 0 ? declared : THEME_MODES
  const wanted = picked ?? appMode
  const mode = modes.includes(wanted) ? wanted : modes[0]!
  const { image, onError } = useFirstLoadable(
    useThemePreviewImages(installed?.id ?? null, installed?.theme, themeImage, mode),
  )

  const links = listingLinks(listing)
  const needs = installed ? null : item.needs
  const far = action.hostName
  const own = useThemeMenu(far === null ? installed : undefined, {
    name,
    listingId: listing.id,
    cloudOff: action.cloudOff,
    onRemoved: () => tab === 'installed' && back.onBack(),
  })
  const credit = installed?.theme.author ?? null
  const about = listingAbout(listing, {
    name,
    kind: 'theme',
    tile: <SwatchTile light={colors('light')} dark={colors('dark')} />,
    installed: installed !== undefined,
    version: installed?.marketplace?.version,
  })

  const install = () => void action.install()
  const button = preview ? (
    <PreviewButton>{t('market.do.install')}</PreviewButton>
  ) : needs && far === null ? (
    <UpdateKettu />
  ) : inUse ? (
    <ItemButton
      deed="own"
      onClick={() =>
        openMarketplace({
          item: itemKey({ kind: 'theme', id: (installed ?? { id: '' }).id }),
          tab,
          hostId: null,
        })
      }
      disabled={!installed}
    >
      {t('market.do.customize')}
    </ItemButton>
  ) : installed || far !== null ? (
    <ItemButton
      deed="own"
      busy={action.busy === 'use'}
      disabled={!action.canUseHere}
      onClick={() => void action.useTheme()}
    >
      {t(far === null ? 'market.do.use' : 'themes.useHere')}
    </ItemButton>
  ) : (
    <ItemButton
      deed="get"
      busy={action.busy === 'install'}
      disabled={offline || action.cloudOff}
      onClick={install}
    >
      {t(action.busy === 'install' ? 'market.is.installing' : 'market.do.install')}
    </ItemButton>
  )

  return (
    <>
      <ItemPage
        item={itemKey({ kind: 'community', id: listing.id })}
        back={back}
        tile={<SwatchTile light={colors('light')} dark={colors('dark')} size="big" />}
        name={name}
        kindLabel={t('market.one.theme')}
        line={item.line}
        about={about}
        action={button}
        menu={
          <MoreMenu
            name={name}
            actions={[
              item.share,
              far !== null &&
                !installed &&
                !needs && {
                  label: t('themes.installOnHost', { host: far }),
                  icon: ComputerIcon,
                  disabled: offline || action.cloudOff || action.busy !== null,
                  onSelect: install,
                },
              ...own.actions,
              item.report,
              own.remove,
            ]}
          />
        }
        state={
          inUse ? (
            <MarketStatus tone="ok">
              {t(far === null ? 'market.is.inUse' : 'themes.inUseHere')}
            </MarketStatus>
          ) : installed && action.updateVersion ? (
            <MarketStatus tone="new">
              {t('market.is.updateReady', { version: action.updateVersion })}
            </MarketStatus>
          ) : installed ? (
            <MarketStatus tone="off">
              {far === null ? t('market.is.installed') : t('market.is.onHost', { host: far })}
            </MarketStatus>
          ) : null
        }
        facts={[
          installsFact(t, listing.visibility === 'private' ? null : listing.installs),
          {
            label: t('market.facts.modes'),
            value:
              modes.length > 1 ? t('market.facts.bothModes') : t(`themes.modeOnly.${modes[0]!}`),
          },
          credit !== null &&
            credit !== about.maker?.name && { label: t('market.facts.colorsBy'), value: credit },
          versionFact(t, installed?.marketplace?.version ?? listing.version),
          updatedFact(t, listing.updatedAt),
          licenseFact(t, listing.license ?? installed?.theme.license),
          linkFact(t, links),
        ]}
        notice={
          needs ? (
            <NeedsKettuNotice needs={needs} />
          ) : installed && action.updateVersion ? (
            <ItemNotice
              icon={ArrowUp02Icon}
              title={t('market.is.updateReady', { version: action.updateVersion })}
            >
              <MarketButton
                deed="new"
                busy={action.busy === 'update'}
                disabled={offline}
                onClick={() => void action.install({ update: true })}
              >
                {t(action.busy === 'update' ? 'market.is.updating' : 'market.do.update')}
              </MarketButton>
            </ItemNotice>
          ) : null
        }
      >
        <div className="mkt-stage">
          <div className="mkt-pic__v">
            {image ? (
              <img className="mkt-pic__img" src={image} alt="" onError={onError} />
            ) : (
              <ThemeWindow colors={colors(mode)} mode={mode} />
            )}
          </div>
          <div className="mkt-stage__f">
            <span>
              {t(
                inUse
                  ? 'market.item.recolorNow'
                  : installed || far !== null
                    ? 'market.item.recolorReady'
                    : 'market.item.recolorBefore',
              )}
            </span>
            {modes.length > 1 && (
              <SegmentedControl
                variant="tray"
                aria-label={t('market.facts.modes')}
                value={mode}
                onChange={setPicked}
                options={THEME_MODES.map((value) => ({ value, label: t(`market.item.${value}`) }))}
              />
            )}
          </div>
        </div>
        <FaintColors installed={installed} listed={summaryContrastTotal(summary?.contrast)} />
        {screenshots.length > 0 && (
          <ShotsShelf
            images={screenshots.map((src, index) => ({
              src,
              alt: t('itemPage.v5.screenshotAlt', { name, count: index + 1 }),
            }))}
          />
        )}
        <AskShelf prompts={item.examples} installed={installed !== undefined} />
        <ThemeChanges
          parts={
            summary?.parts.length
              ? summary.parts
              : installed
                ? themePartsOf(installed.theme, installed.hasCss)
                : []
          }
          css={summary?.css === true || installed?.hasCss === true}
        />
        {item.readme && (
          <ReadmeShelf original={item.readme.original} versions={item.readme.versions} />
        )}
      </ItemPage>
      {item.dialogs}
      {own.dialog}
      {action.conflictDialog}
    </>
  )
}

const ratio = (value: number) => (Math.floor(value * 100) / 100).toFixed(2)

/** What a theme changes besides colors. */
function ThemeChanges({ parts, css }: { parts: readonly MarketThemePart[]; css: boolean }) {
  const { t } = useTranslation('marketplace')
  const more = parts.filter((part) => part !== 'colors' && part !== 'css')
  if (more.length === 0 && !css) return null
  return (
    <LinesShelf title={t('market.item.canDo')}>
      {more.length > 0 && (
        <Line
          icon={PaintBoardIcon}
          title={t('market.theme.changesTitle')}
          note={t('market.theme.changes', {
            parts: new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
              more.map((part) => t(`themes.parts.${part}`)),
            ),
          })}
        />
      )}
      {css && (
        <Line
          icon={SourceCodeIcon}
          title={t('themes.cssNote.title')}
          note={t('themes.cssNote.description')}
        />
      )}
    </LinesShelf>
  )
}

/** How many of the pairs are named, the hardest to read first. */
const WORST = 6

/** Its colors that are hard to read on one another, with the pairs folded away. */
function FaintColors({
  installed,
  listed,
}: {
  installed: InstalledTheme | undefined
  /** How many such pairs its listing counts. */
  listed: number
}) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const [shown, setShown] = useState(false)
  const issues = useMemo(
    () => (installed ? [...themeContrast(installed.theme)].sort((a, b) => a.ratio - b.ratio) : []),
    [installed],
  )
  const count = installed ? issues.length : listed
  if (count === 0) return null
  return (
    <div className="mkt-faint">
      <Icon icon={InformationCircleIcon} size={15} />
      <div>
        {t('market.theme.faint', { count })}
        {issues.length > 0 && (
          <button
            type="button"
            className="mkt-fold"
            aria-expanded={shown}
            onClick={() => setShown(!shown)}
          >
            {t('market.theme.faintWhich')}
            <Icon icon={ArrowDown01Icon} size={13} />
          </button>
        )}
        {shown &&
          issues.slice(0, WORST).map((issue) => (
            <small key={`${issue.mode}-${issue.fg}-${issue.bg}`}>
              {t('settings:appearance.theme.contrastPair', {
                mode: t(`settings:appearance.colorMode.${issue.mode}`),
                fg: issue.fg,
                bg: issue.bg,
                ratio: ratio(issue.ratio),
              })}
            </small>
          ))}
      </div>
    </div>
  )
}

/** What there is to do with a theme that is here: its updates, its file, and Uninstall. */
function useThemeMenu(
  installed: InstalledTheme | undefined,
  {
    name,
    listingId,
    cloudOff,
    onRemoved,
  }: { name: string; listingId: string; cloudOff: boolean; onRemoved: () => void },
) {
  const { t } = useTranslation(['marketplace', 'settings', 'files'])
  const scope = useHostScope()
  const formatReason = useReason()
  const [saving, setSaving] = useState(false)
  const [checking, setChecking] = useState(false)
  const asPackage = useMemo(
    () => (installed ? themeNeedsPackageExport(installed) : false),
    [installed],
  )
  if (!installed) return { actions: [] as ItemAction[], remove: null, dialog: null }

  const warn = (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })
  const check = async () => {
    setChecking(true)
    try {
      await checkCommunityListingUpdate({
        scope,
        listingId,
        installedVersion: installed.marketplace?.version ?? null,
        name,
        cloudOff,
      })
    } finally {
      setChecking(false)
    }
  }
  const save = async () => {
    const text = themeFile(installed.theme)
    const checked = parseStandaloneThemeFile(text)
    // One that brings pictures or fonts is saved with them, as a package.
    if (asPackage || (!checked.ok && checked.error.code === 'missing-asset')) {
      setSaving(true)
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
          undefined,
          { tone: 'success' },
        )
      }
    } catch (error) {
      warn(error)
    }
  }
  const actions: ItemAction[] = [
    {
      label: t(checking ? 'updates.checking' : 'updates.check'),
      icon: ArrowReloadHorizontalIcon,
      disabled: checking,
      onSelect: () => void check(),
    },
    {
      label: t(asPackage ? 'themes.home.export.savePackage' : 'settings:appearance.theme.export'),
      icon: FileExportIcon,
      onSelect: () => void save(),
    },
    {
      label: isWeb
        ? t('files:preview.copyPath')
        : t('settings:agents.showIn', { name: fileManagerName() }),
      icon: isWeb ? Copy01Icon : FolderOpenIcon,
      onSelect: () => void window.kettu.themes.reveal(installed.id).catch(warn),
    },
  ]
  return {
    actions,
    remove: {
      label: t('market.do.uninstall'),
      icon: Delete02Icon,
      danger: true,
      divider: true,
      onSelect: () =>
        void uninstallMarketplaceTheme({
          id: installed.id,
          name,
          listingId,
          formatReason,
          onRemoved: () => {
            setSaving(false)
            onRemoved()
          },
        }),
    } satisfies ItemAction,
    dialog: (
      <SaveThemeDialog
        key={installed.id}
        open={saving}
        onOpenChange={setSaving}
        themeId={installed.id}
        baseTheme={installed.theme}
      />
    ),
  }
}
