// Marketplace > Installed > Themes: the theme in use as a full-width card, the others in two
// columns of large cards (never a switch), protected recovery alerts, and Theme Mix.

import { useInstalledText } from './use-item-text'
import {
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Alert02Icon,
  CodeIcon,
  Folder01Icon,
  Image01Icon,
  InformationCircleIcon,
  SparklesIcon,
  Tick02Icon,
  VolumeHighIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { isComponentPack, packInUse, readThemeMix } from '@shared/theme-mix'
import { resolveEffectiveTheme } from '@shared/theme-tweaks'
import {
  BUILTIN_THEME_ID,
  THEME_MIX_PARTS,
  THEME_MODES,
  themeHasMixPart,
  type FailedPluginTheme,
  type InstalledTheme,
  type Theme,
  type ThemeFileError,
  type ThemeInstallResult,
  type ThemeLoadFailure,
  type ThemeMarketplaceInstallError,
  type ThemeMix,
  type ThemeMixPart,
  type ThemeMode,
} from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Alert, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { toast } from '@renderer/components/ui/toast'
import { isCodeTheme } from '@renderer/features/session/markdown/code-themes'
import { SettingSelect } from '@renderer/features/settings/controls'
import { themeColors, themeContrast } from '@renderer/features/settings/theme-colors'
import { useReason } from '@renderer/features/settings/theme-reason'
import { ReplaceDialog, type Conflict } from '@renderer/features/settings/theme-replace-dialog'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { useDark } from '@renderer/hooks/use-dark'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  chooseTheme,
  loadLocalThemes,
  localThemesPushVersion,
  syncLocalThemesAfterMutation,
  useThemesStore,
} from '@renderer/stores/themes'
import { openMarketplace, setMarketplaceTab } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { formatPublisherLabel } from './discover-model'
import { GetPill } from './discover-views'
import { PublisherField } from './market-card'
import { itemKey, matchesText, updateFor } from './model'
import { glideListRows } from './list-glide'
import { ComponentPackPreview, ThemeComponentsMix } from './theme-components'
import { ThemeGalleryPreview } from './theme-gallery'
import { useListingCover, useThemePreviewImages } from './theme-preview-image'

type InstallError = ThemeFileError | ThemeMarketplaceInstallError | { code: 'unreadable' }

type InstallNotice =
  | { kind: 'installed'; id: string; ignored: string[] }
  | { kind: 'failed'; file: string; error: InstallError }
  | { kind: 'error'; message: string }

const MIX_ICONS: Record<ThemeMixPart, IconSvgElement> = {
  backgrounds: Image01Icon,
  fileIcons: Folder01Icon,
  sounds: VolumeHighIcon,
  code: CodeIcon,
}

/** Compact 30px theme swatch tile for the Installed Overview kind card tile stack. */
export function ThemeStackTile({ theme }: { theme: Theme | null }) {
  const appDark = useDark()
  const mode: ThemeMode = useMemo(() => {
    if (!theme) return appDark ? 'dark' : 'light'
    const hasLight = theme.light !== undefined
    const hasDark = theme.dark !== undefined
    if (appDark) return hasDark || !hasLight ? 'dark' : 'light'
    return hasLight || !hasDark ? 'light' : 'dark'
  }, [theme, appDark])

  const palette = useMemo(() => {
    const c = themeColors(theme, mode)
    return {
      app: c['bg-app'],
      side: c['bg-sidebar'],
      accent: c['send'] ?? c['control-on'],
    }
  }, [theme, mode])

  return (
    <span
      className="k-mkt-tile mk4-theme-tile"
      data-filled=""
      style={
        {
          '--tt-app': palette.app,
          '--tt-side': palette.side,
          '--tt-accent': palette.accent,
        } as CSSProperties
      }
      aria-hidden="true"
    >
      <span className="mk4-theme-tile__sd" />
      <span className="mk4-theme-tile__mn">
        <i />
      </span>
    </span>
  )
}

/** Small window preview drawn in a theme's own resolved colors (light/dark aware). */
export function ThemeMiniPreview({ theme }: { theme: Theme | null }) {
  const appDark = useDark()
  const mode: ThemeMode = useMemo(() => {
    if (!theme) return appDark ? 'dark' : 'light'
    const hasLight = theme.light !== undefined
    const hasDark = theme.dark !== undefined
    if (appDark) return hasDark || !hasLight ? 'dark' : 'light'
    return hasLight || !hasDark ? 'light' : 'dark'
  }, [theme, appDark])

  const style = useMemo(() => {
    const c = themeColors(theme, mode)
    return {
      '--pv-app': c['bg-app'],
      '--pv-sidebar': c['bg-sidebar'],
      '--pv-ink': c['text-primary'],
      '--pv-bubble': c['bg-hover'],
      '--pv-card': c['bg-subtle'],
      '--pv-accent': c['send'] ?? c['control-on'],
    } as CSSProperties
  }, [theme, mode])

  return (
    <div className="mx-tc__pv" style={style} aria-hidden="true">
      <span className="mx-tc__sd">
        <i />
        <i />
        <i />
      </span>
      <span className="mx-tc__bb" />
      <span className="mx-tc__ln" />
      <span className="mx-tc__ln mx-tc__ln--short" />
      <span className="mx-tc__cd">
        <span className="mx-tc__accent" />
      </span>
    </div>
  )
}

/** Returns the i18n suffix describing whether a theme supports light, dark, or both modes. */
function themeModeKey(
  theme: Theme | null,
): 'themeLightAndDark' | 'themeLightOnly' | 'themeDarkOnly' {
  if (!theme) return 'themeLightAndDark'
  const hasLight = theme.light !== undefined
  const hasDark = theme.dark !== undefined
  if (hasLight && hasDark) return 'themeLightAndDark'
  if (hasDark) return 'themeDarkOnly'
  return 'themeLightOnly'
}

export function InstalledThemesSection({
  query = '',
  compact = false,
  liftedIds,
}: {
  query?: string
  /** When shown inline inside Installed > All, omit recovery banners, file install, and Mix. */
  compact?: boolean
  /** Theme ids currently lifted into Needs you so each theme appears at most once. */
  liftedIds?: ReadonlySet<string>
}) {
  const { t } = useTranslation(['marketplace', 'settings', 'common', 'components'])
  const picks = useSettingsStore((s) => s.settings.appearance.themeComponents)
  const scope = useHostScope()
  const host = useHostName()(null)
  const catalogOff = useMarketplaceCatalogOffHere()
  const themesState = useThemesStore((s) => s.state)
  const { installed, chosen, failed, failedPlugins } = themesState
  const communityInstalled = scope.useMarketplaceStore((s) => s.communityInstalled)
  const [notice, setNotice] = useState<InstallNotice | null>(null)
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [reinstalling, setReinstalling] = useState(false)

  useEffect(() => {
    void loadLocalThemes().catch((e: unknown) =>
      setNotice({ kind: 'error', message: errorMessage(e) }),
    )
  }, [])

  const texts = useInstalledText()
  const applyColorTheme = async (id: string) => {
    setNotice(null)
    try {
      await chooseTheme(id)
    } catch (error) {
      setNotice({ kind: 'error', message: errorMessage(error) })
    }
  }

  const run = (action: () => Promise<void>) => {
    setNotice(null)
    action().catch((e: unknown) => setNotice({ kind: 'error', message: errorMessage(e) }))
  }

  const answered = (result: ThemeInstallResult) => {
    if (result.status === 'conflict') {
      setConflict(result)
      setReplaceOpen(true)
    } else if (result.status === 'failed') {
      setNotice({ kind: 'failed', file: result.file, error: result.error })
    } else if (result.status === 'installed') {
      setNotice({ kind: 'installed', id: result.id, ignored: result.ignored })
    }
  }

  const installFile = () => run(async () => answered(await window.kettu.themes.install()))

  const reinstallFailed = () => {
    if (!failed) return
    const listingId = failed.marketplace?.listingId
    if (!listingId || catalogOff) {
      installFile()
      return
    }
    setNotice(null)
    setReinstalling(true)
    const pushVersion = localThemesPushVersion()
    void window.kettu.themes
      .installMarketplace(listingId, { use: true })
      .then(async (result) => {
        if (result.status === 'conflict') {
          setConflict(result)
          setReplaceOpen(true)
        } else if (result.status === 'failed') {
          setNotice({ kind: 'failed', file: failed.id, error: result.error })
        } else if (result.status === 'installed') {
          await syncLocalThemesAfterMutation(pushVersion)
          void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
          toast(t('marketplace:themes.toast.reinstalled'), undefined, { tone: 'success' })
        }
      })
      .catch((error: unknown) => setNotice({ kind: 'error', message: errorMessage(error) }))
      .finally(() => setReinstalling(false))
  }

  const updateMarketplaceTheme = (item: InstalledTheme) => {
    const listingId = item.marketplace?.listingId
    if (!listingId || busyId) return
    setNotice(null)
    setBusyId(item.id)
    const pushVersion = localThemesPushVersion()
    void window.kettu.themes
      .installMarketplace(listingId, { update: true })
      .then(async (result) => {
        if (result.status === 'conflict') {
          setConflict(result)
          setReplaceOpen(true)
        } else if (result.status === 'failed') {
          setNotice({ kind: 'failed', file: texts.theme(item).name, error: result.error })
        } else if (result.status === 'installed') {
          await syncLocalThemesAfterMutation(pushVersion)
          void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
          toast(
            t('marketplace:themes.toast.updated', { name: texts.theme(item).name }),
            undefined,
            {
              tone: 'success',
            },
          )
        }
      })
      .catch((error: unknown) => setNotice({ kind: 'error', message: errorMessage(error) }))
      .finally(() => setBusyId(null))
  }

  const filtered = useMemo(() => {
    const q = query.trim()
    return installed.filter((item) => {
      if (liftedIds?.has(item.id)) return false
      if (!q) return true
      return matchesText(
        [
          texts.theme(item).name,
          item.theme.name,
          item.theme.author,
          item.theme.description,
          item.plugin?.title,
          item.marketplace?.handle,
        ],
        q,
      )
    })
  }, [installed, liftedIds, query, texts])

  const showBuiltIn = !query.trim() || matchesText(['Kettu'], query)
  const visiblePluginFailures = (failedPlugins ?? []).filter((item) => item.id !== failed?.id)
  const usingCustomTheme = chosen !== BUILTIN_THEME_ID
  const standings = communityInstalled?.standings

  const openThemeHome = (id: string) =>
    openMarketplace({
      item: itemKey({ kind: 'theme', id }),
      tab: 'installed',
      subtab: 'themes',
    })

  if (compact && !showBuiltIn && filtered.length === 0) return null

  return (
    <div className="mx-themes-installed">
      {!compact && (
        <div className="mx-hint">
          <span className="mx-hint__ic" aria-hidden="true">
            <Icon icon={InformationCircleIcon} size={15} />
          </span>
          <span className="mx-hint__text">
            {t(isWeb ? 'marketplace:themes.listServed' : 'marketplace:themes.listHere', { host })}
          </span>
        </div>
      )}

      {!compact && failed && (
        <ProtectedSurface surface="theme-recovery" scope="settings" elevated>
          <ThemeLoadFailureAlert
            id={failed.id}
            failure={failed.failure}
            reinstalling={reinstalling}
            onUseBuiltIn={() => void applyColorTheme(BUILTIN_THEME_ID)}
            onReinstall={reinstallFailed}
          />
        </ProtectedSurface>
      )}

      {!compact && usingCustomTheme && !failed && (
        <ProtectedSurface surface="theme-recovery" scope="settings" elevated>
          <RestoreDefaultAlert onRestore={() => void applyColorTheme(BUILTIN_THEME_ID)} />
        </ProtectedSurface>
      )}

      {!compact &&
        visiblePluginFailures.map((item) => (
          <ProtectedSurface key={item.id} surface="theme-recovery" scope="settings" elevated>
            <PluginThemeFailureAlert item={item} />
          </ProtectedSurface>
        ))}

      {!compact && notice && (
        <ProtectedSurface
          surface="theme-recovery"
          scope="settings"
          elevated={notice.kind !== 'installed'}
        >
          <ThemeInstallAlert
            notice={notice}
            installed={installed}
            onDismiss={() => setNotice(null)}
          />
        </ProtectedSurface>
      )}

      {!compact && catalogOff && (
        <div className="mx-hint" role="status">
          <span className="mx-hint__ic" aria-hidden="true">
            <Icon icon={InformationCircleIcon} size={15} />
          </span>
          <span className="mx-hint__text">{t('marketplace:themes.cloudOffNote')}</span>
        </div>
      )}

      {(() => {
        const cards = [
          ...(showBuiltIn
            ? [
                {
                  id: BUILTIN_THEME_ID,
                  name: 'Kettu',
                  theme: resolveEffectiveTheme(themesState, BUILTIN_THEME_ID),
                  publisherName: 'Kettu',
                  publisherVerified: true,
                  factOverride: t('marketplace:v5.installed.themes.builtIn'),
                  version: null as string | null,
                  description: null as string | null,
                  updateVersion: null as string | null,
                  item: null as InstalledTheme | null,
                },
              ]
            : []),
          ...filtered.map((item) => {
            const publisherVerified = item.marketplace?.official === true
            return {
              id: item.id,
              name: texts.theme(item).name,
              theme: resolveEffectiveTheme(themesState, item.id) ?? item.theme,
              publisherName: item.plugin
                ? item.plugin.title
                : item.marketplace
                  ? item.marketplace.handle
                    ? formatPublisherLabel(item.marketplace.handle, publisherVerified)
                    : t('marketplace:themes.fromMarketplace')
                  : item.github
                    ? 'GitHub'
                    : t('settings:appearance.theme.file'),
              publisherVerified,
              factOverride: isComponentPack(item)
                ? t('components:choose.count', { count: item.components!.length })
                : undefined,
              version: item.marketplace?.version ?? null,
              description: texts.theme(item).description,
              updateVersion:
                item.marketplace && !catalogOff
                  ? updateFor(standings?.[item.marketplace.listingId], item.marketplace.version)
                  : null,
              item,
            }
          }),
        ]
        const activeId = failed ? null : chosen
        const inUse = cards.find((card) => card.id === activeId) ?? null
        const others = cards.filter((card) => card !== inUse)
        return (
          <>
            {inUse && (
              <ThemeInUseCard
                themeId={inUse.id === BUILTIN_THEME_ID ? null : inUse.id}
                listingId={inUse.item?.marketplace?.listingId ?? null}
                name={inUse.name}
                theme={inUse.theme}
                publisherName={inUse.publisherName}
                publisherVerified={inUse.publisherVerified}
                version={inUse.version}
                description={inUse.description}
                updateVersion={inUse.updateVersion}
                updating={busyId === inUse.id}
                onOpen={() => openThemeHome(inUse.id)}
                onUpdate={inUse.item ? () => updateMarketplaceTheme(inUse.item!) : undefined}
              />
            )}
            <section className="mx-igroup">
              {inUse && (
                <div className="mx-igroup__head">
                  <h2>{t('marketplace:v5.installed.themes.others')}</h2>
                  <span className="mx-igroup__n">{others.length}</span>
                </div>
              )}
              <div className="mk4-themes mk4-themes--installed" data-cols="2">
                {others.map((card) => (
                  <ThemeCard
                    key={card.id}
                    themeId={card.id === BUILTIN_THEME_ID ? null : card.id}
                    listingId={card.item?.marketplace?.listingId}
                    name={card.name}
                    theme={card.theme}
                    publisherName={card.publisherName}
                    publisherVerified={card.publisherVerified}
                    factOverride={card.factOverride}
                    pack={card.item && isComponentPack(card.item) ? card.item : null}
                    active={
                      !!card.item && isComponentPack(card.item) && packInUse(card.item, picks)
                    }
                    updateVersion={card.updateVersion}
                    updating={busyId === card.id}
                    onOpen={() => openThemeHome(card.id)}
                    onUse={() => void applyColorTheme(card.id)}
                    onUpdate={card.item ? () => updateMarketplaceTheme(card.item!) : undefined}
                  />
                ))}
                {!compact && <FindAnotherThemeCard />}
              </div>
            </section>
          </>
        )
      })()}

      {!compact && <ThemeMixSection installed={installed} />}
      {!compact && <ThemeComponentsMix installed={installed} />}

      <ReplaceDialog
        conflict={conflict}
        open={replaceOpen}
        onOpenChange={setReplaceOpen}
        onReplace={(token) => run(async () => answered(await window.kettu.themes.replace(token)))}
      />
    </div>
  )
}

/** The theme in use, as a full-width card: its preview beside its name, facts and actions. */
function ThemeInUseCard({
  themeId,
  listingId,
  name,
  theme,
  publisherName,
  publisherVerified,
  version,
  description,
  updateVersion,
  updating,
  onOpen,
  onUpdate,
}: {
  themeId: string | null
  listingId: string | null
  name: string
  theme: Theme | null
  publisherName: string
  publisherVerified: boolean
  version: string | null
  description: string | null
  updateVersion: string | null
  updating: boolean
  onOpen: () => void
  onUpdate?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const previewImages = useThemePreviewImages(themeId, theme, useListingCover(listingId))
  const modes = useMemo<readonly ('light' | 'dark')[]>(() => {
    if (!theme) return ['light', 'dark']
    const list: ('light' | 'dark')[] = []
    if (theme.light !== undefined) list.push('light')
    if (theme.dark !== undefined) list.push('dark')
    return list.length > 0 ? list : ['light', 'dark']
  }, [theme])
  return (
    <article
      data-kettu-slot="marketplace-card"
      className="mk5-inuse"
      role="link"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      }}
    >
      <div className="mk5-inuse__preview">
        <ThemeGalleryPreview images={previewImages} modes={modes} fullTheme={theme} />
      </div>
      <div className="mk5-inuse__body">
        <span className="mk5-inuse__tag">{t('themes.inUse')}</span>
        <h3 className="mk5-inuse__name">{name}</h3>
        <div className="mk5-inuse__meta">
          <PublisherField name={publisherName} verified={publisherVerified} size={12} />
          {version && <span> · {version}</span>}
          {updateVersion && (
            <span className="mk5-inuse__up">
              {' · '}
              {t('v5.installed.themes.hasUpdate')}
            </span>
          )}
        </div>
        {description && <p className="mk5-inuse__desc">{description}</p>}
        <div
          className="mk5-inuse__acts"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <Button size="sm" variant="primary" onClick={onOpen}>
            {t('v5.installed.themes.customize')}
          </Button>
          {updateVersion && onUpdate && (
            <Button size="sm" variant="secondary" loading={updating} onClick={onUpdate}>
              {t('v5.installed.themes.updateTo', { version: updateVersion })}
            </Button>
          )}
        </div>
      </div>
    </article>
  )
}

/** The last card of the other themes: find another one in the Marketplace. */
function FindAnotherThemeCard() {
  const { t } = useTranslation('marketplace')
  return (
    <div className="mk5-findtheme">
      <Icon icon={SparklesIcon} size={20} />
      <b>{t('v5.installed.themes.findAnother')}</b>
      <Button size="sm" variant="secondary" onClick={() => setMarketplaceTab('themes')}>
        {t('v5.installed.themes.findInMarket')}
      </Button>
    </div>
  )
}

/** Single 3-up Theme gallery card: promo image when supplied or 150px diagonal light/dark preview, blue ring when active. */
export function ThemeCard({
  themeId = null,
  listingId = null,
  name,
  theme,
  publisherName,
  publisherVerified = false,
  factOverride,
  pack = null,
  active,
  updateVersion = null,
  updating = false,
  onOpen,
  onUse,
  onUpdate,
  action = null,
}: {
  /** Local installed theme id so `theme.preview` resolves via the theme asset protocol. */
  themeId?: string | null
  /** The Marketplace listing it came from, whose cover stands in for a missing image. */
  listingId?: string | null
  name: string
  theme: Theme | null
  publisherName: string
  publisherVerified?: boolean
  factOverride?: string
  /** Set for a theme that brings components alone: the card shows one of them. */
  pack?: InstalledTheme | null
  active: boolean
  updateVersion?: string | null
  updating?: boolean
  onOpen: () => void
  onUse?: () => void
  onUpdate?: () => void
  /** Stands in place of Use. */
  action?: ReactNode
}) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const previewImages = useThemePreviewImages(themeId, theme, useListingCover(listingId))
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpen()
    }
  }
  const modes = useMemo<readonly ('light' | 'dark')[]>(() => {
    if (!theme) return ['light', 'dark']
    const list: ('light' | 'dark')[] = []
    if (theme.light !== undefined) list.push('light')
    if (theme.dark !== undefined) list.push('dark')
    return list.length > 0 ? list : ['light', 'dark']
  }, [theme])
  const modeText = factOverride ?? t(`marketplace:installedView.${themeModeKey(theme)}`)

  return (
    <article
      className="mk4-tc"
      data-inuse={active ? '' : undefined}
      role="link"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={onKeyDown}
    >
      {pack ? (
        <ComponentPackPreview item={pack} />
      ) : (
        <ThemeGalleryPreview images={previewImages} modes={modes} fullTheme={theme} />
      )}
      <div className="mk4-tc__b">
        <div className="mk4-tc__id">
          <div className="mk4-tc__n" title={name}>
            {name}
          </div>
          <div className="mk4-tc__m">
            <PublisherField name={publisherName} verified={publisherVerified} size={12} />
            <span> · {modeText}</span>
          </div>
        </div>
        <div
          className="mk4-tc__act"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {active ? (
            <span className="mk4-inuse">
              <Icon icon={Tick02Icon} size={14} />
              <span>{t('marketplace:themes.inUse')}</span>
            </span>
          ) : updateVersion && onUpdate ? (
            <GetPill
              state={updating ? 'busy' : 'update'}
              label={updating ? t('marketplace:row.updating') : t('marketplace:themes.update')}
              ariaLabel={`${t('marketplace:themes.update')} ${name}`}
              onClick={onUpdate}
            />
          ) : onUse ? (
            <GetPill
              state="use"
              label={t('marketplace:themes.use')}
              ariaLabel={`${t('marketplace:themes.use')} ${name}`}
              onClick={onUse}
            />
          ) : (
            action
          )}
        </div>
      </div>
    </article>
  )
}

/**
 * On-demand Mix section: shown only for parts where at least one installed theme provides that
 * part (or a Mix override is already active). Hidden completely for plain color/font collections.
 */
function ThemeMixSection({ installed }: { installed: InstalledTheme[] }) {
  const { t } = useTranslation('marketplace')
  const appearance = useSettingsStore((s) => s.settings.appearance)
  const themeMix = appearance.themeMix
  const resolvedMix = useMemo(() => readThemeMix(appearance), [appearance])

  const visibleParts = useMemo(
    () =>
      THEME_MIX_PARTS.map((part) => ({
        part,
        current: resolvedMix[part],
        providers: installed.filter((item) => themeHasMixPart(item.theme, part)),
      })).filter(({ current, providers }) => providers.length > 0 || current !== 'theme'),
    [installed, resolvedMix],
  )

  if (visibleParts.length === 0) return null

  const setPart = (part: ThemeMixPart, nextValue: string) => {
    const next: ThemeMix = { ...themeMix }
    if (nextValue === 'theme') {
      delete next[part]
    } else {
      next[part] = nextValue
    }
    void useSettingsStore
      .getState()
      .update({ appearance: { themeMix: next } })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  return (
    <section className="mx-group mx-mix">
      <div className="mx-mix__head">
        <h3>{t('themes.mix.title')}</h3>
        <p>{t('themes.mix.description')}</p>
      </div>
      <div ref={glideListRows} className="mx-list">
        {visibleParts.map(({ part, current, providers }) => {
          const options: { value: string; label: string }[] = [
            { value: 'theme', label: t('themes.mix.followTheme') },
            { value: 'builtin', label: 'Kettu' },
            ...providers.map((item) => ({ value: item.id, label: item.theme.name })),
          ]
          if (
            current !== 'theme' &&
            current !== 'builtin' &&
            !options.some((o) => o.value === current)
          ) {
            const match = installed.find((item) => item.id === current)
            options.push({ value: current, label: match?.theme.name ?? current })
          }
          return (
            <div key={part} className="mx-row mx-mix-row">
              <span className="mx-icon-tile" aria-hidden>
                <Icon icon={MIX_ICONS[part]} size={16} />
              </span>
              <div className="mx-row__text">
                <b>{t(`themes.mix.parts.${part}.title`)}</b>
                <small>{t(`themes.mix.parts.${part}.description`)}</small>
              </div>
              <div className="mx-row__end">
                <SettingSelect
                  label={t(`themes.mix.parts.${part}.title`)}
                  value={current}
                  options={options}
                  onChange={(value) => setPart(part, value)}
                />
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

/** Protected alert shown when the chosen theme failed to load (reuses Alert component). */
function ThemeLoadFailureAlert({
  id,
  failure,
  reinstalling,
  onUseBuiltIn,
  onReinstall,
}: {
  id: string
  failure: ThemeLoadFailure
  reinstalling: boolean
  onUseBuiltIn: () => void
  onReinstall: () => void
}) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const reason = useReason()
  return (
    <Alert variant="warning">
      <Icon icon={Alert02Icon} size={16} />
      <AlertTitle>{t('settings:appearance.theme.loadFailed', { id })}</AlertTitle>
      <AlertDescription>
        <p>
          {t('settings:appearance.theme.loadFailedDescription', {
            reason: reason(failure.code === 'invalid' ? failure.error : failure),
          })}
        </p>
        <div className="mx-theme-alert__acts">
          <Button size="sm" variant="secondary" onClick={onUseBuiltIn}>
            {t('settings:appearance.theme.useBuiltIn')}
          </Button>
          <Button size="sm" variant="secondary" loading={reinstalling} onClick={onReinstall}>
            {t('marketplace:themes.reinstall')}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  )
}

/** Protected recovery strip moved from Settings > Appearance so built-in appearance stays reachable. */
function RestoreDefaultAlert({ onRestore }: { onRestore: () => void }) {
  const { t } = useTranslation('settings')
  return (
    <Alert variant="info">
      <Icon icon={InformationCircleIcon} size={16} />
      <AlertTitle>{t('appearance.theme.restoreDefaultTitle')}</AlertTitle>
      <AlertDescription>
        <p>{t('appearance.theme.restoreDefaultDescription')}</p>
        <div className="mx-theme-alert__acts">
          <Button size="sm" variant="secondary" onClick={onRestore}>
            {t('appearance.theme.restoreDefault')}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  )
}

function PluginThemeFailureAlert({ item }: { item: FailedPluginTheme }) {
  const { t } = useTranslation('settings')
  const reason = useReason()
  return (
    <Alert variant="warning">
      <Icon icon={Alert02Icon} size={16} />
      <AlertTitle>
        {t('appearance.theme.pluginLoadFailed', { id: item.id, plugin: item.plugin.title })}
      </AlertTitle>
      <AlertDescription>
        {t('appearance.theme.pluginLoadFailedDescription', {
          reason: reason(item.failure.code === 'invalid' ? item.failure.error : item.failure),
        })}
      </AlertDescription>
    </Alert>
  )
}

function ThemeInstallAlert({
  notice,
  installed,
  onDismiss,
}: {
  notice: InstallNotice
  installed: InstalledTheme[]
  onDismiss: () => void
}) {
  const { t } = useTranslation('settings')
  const reason = useReason()
  if (notice.kind === 'error') {
    return (
      <Alert variant="warning">
        <Icon icon={Alert02Icon} size={16} />
        <AlertTitle>{t('appearance.theme.installErrorTitle')}</AlertTitle>
        <AlertDescription>
          <p>{notice.message}</p>
          <div className="mx-theme-alert__acts">
            <Button size="sm" variant="secondary" onClick={onDismiss}>
              {t('appearance.theme.gotIt')}
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    )
  }
  if (notice.kind === 'failed') {
    return (
      <Alert variant="warning">
        <Icon icon={Alert02Icon} size={16} />
        <AlertTitle>{t('appearance.theme.installErrorTitle')}</AlertTitle>
        <AlertDescription>
          <p>
            {t('appearance.theme.installFailed', {
              file: notice.file,
              reason: reason(notice.error),
            })}
          </p>
          <div className="mx-theme-alert__acts">
            <Button size="sm" variant="secondary" onClick={onDismiss}>
              {t('appearance.theme.gotIt')}
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    )
  }
  const item = installed.find(({ id }) => id === notice.id)
  if (!item) return null
  const unused = [
    ...notice.ignored,
    ...THEME_MODES.flatMap((mode) => {
      const code = item.theme[mode]?.code
      return code !== undefined && !code.startsWith('assets/') && !isCodeTheme(code)
        ? [`${mode}.code`]
        : []
    }),
  ]
  const low = themeContrast(item.theme).length > 0
  if (unused.length === 0 && !low) return null
  return (
    <Alert variant="warning">
      <Icon icon={Alert02Icon} size={16} />
      <AlertTitle>{t('appearance.theme.installed', { name: item.theme.name })}</AlertTitle>
      <AlertDescription>
        {unused.length > 0 && (
          <p data-selectable="">{t('appearance.theme.unused', { list: unused.join(', ') })}</p>
        )}
        {low && <p>{t('appearance.theme.lowContrastNotice')}</p>}
        <div className="mx-theme-alert__acts">
          <Button size="sm" variant="secondary" onClick={onDismiss}>
            {t('appearance.theme.gotIt')}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  )
}
