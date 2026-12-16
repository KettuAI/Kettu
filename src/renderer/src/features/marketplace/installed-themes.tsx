// Marketplace > Installed > Themes: clean list for built-in Kettu, Marketplace, plugin-provided,
// and file-installed themes; protected recovery/failure alerts; file/folder install; and on-demand Mix.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  CodeIcon,
  Copy01Icon,
  Delete02Icon,
  FileExportIcon,
  Folder01Icon,
  FolderOpenIcon,
  Image01Icon,
  InformationCircleIcon,
  MoreHorizontalIcon,
  PaintBoardIcon,
  PuzzleIcon,
  Tick02Icon,
  Upload01Icon,
  VolumeHighIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { toHandle } from '@shared/market-publish'
import { readThemeMix } from '@shared/theme-mix'
import { hasThemeTweaks, resolveEffectiveTheme } from '@shared/theme-tweaks'
import {
  BUILTIN_THEME_ID,
  THEME_MIX_PARTS,
  THEME_MODES,
  themeHasMixPart,
  themeVariant,
  type FailedPluginTheme,
  type InstalledTheme,
  type Theme,
  type ThemeFileError,
  type ThemeInstallResult,
  type ThemeLoadFailure,
  type ThemeMarketplaceInstallError,
  type ThemeMix,
  type ThemeMixPart,
} from '@shared/themes'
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
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { toast } from '@renderer/components/ui/toast'
import { isCodeTheme } from '@renderer/features/session/markdown/code-themes'
import { CONFIRM, SettingSelect } from '@renderer/features/settings/controls'
import { themeContrast, themeFile } from '@renderer/features/settings/theme-colors'
import { ThemePreview } from '@renderer/features/settings/theme-preview'
import { useReason } from '@renderer/features/settings/theme-reason'
import {
  ContrastWarning,
  ReplaceDialog,
  type Conflict,
} from '@renderer/features/settings/theme-section'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { basename, dirname } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { fileManagerName, isMac, isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSettingsStore } from '@renderer/stores/settings'
import { receiveThemes, useThemesStore } from '@renderer/stores/themes'
import { openMarketplace } from '@renderer/stores/view'
import { formatPublisherLabel } from './discover-model'
import { itemKey, matchesText, updateFor } from './model'
import { openPluginPage } from './plugin-landing'
import { usePublishedStore } from './published-hooks'
import { themePartsOf } from './theme-hooks'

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

export function InstalledThemesSection({
  query = '',
  compact = false,
  onOpenAllThemes,
  onPublishPath,
}: {
  query?: string
  /** When shown inline inside Installed > All, omit the Mix section and show a link to Themes. */
  compact?: boolean
  onOpenAllThemes?: () => void
  onPublishPath?: (path: string) => void
}) {
  const { t } = useTranslation(['marketplace', 'settings', 'common', 'files'])
  const scope = useHostScope()
  const cloudOff = useCloudOffHere()
  const publishedStore = usePublishedStore()
  const published = publishedStore((s) => s.published)
  const themesState = useThemesStore((s) => s.state)
  const { installed, chosen, failed, failedPlugins } = themesState
  const communityInstalled = scope.useMarketplaceStore((s) => s.communityInstalled)
  const [localPaths, setLocalPaths] = useState<Map<string, string>>(() => new Map())
  const [notice, setNotice] = useState<InstallNotice | null>(null)
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [removing, setRemoving] = useState<InstalledTheme | null>(null)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [reinstalling, setReinstalling] = useState(false)
  const asker = useRef<HTMLElement | null>(null)

  useEffect(() => {
    window.kettu.themes
      .get()
      .then(receiveThemes, (e: unknown) => setNotice({ kind: 'error', message: errorMessage(e) }))
  }, [])

  useEffect(() => {
    if (!onPublishPath || isWeb) return
    let active = true
    void scope
      .request('market.localThemes', undefined)
      .then((res) => {
        if (!active) return
        setLocalPaths(new Map(res.themes.map((item) => [item.id, item.path])))
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [scope, onPublishPath, installed.length])

  const publishedThemeSlugs = useMemo(() => {
    const slugs = new Set<string>()
    for (const listing of published?.mine?.listings ?? []) {
      if (listing.kind === 'theme') slugs.add(listing.slug)
    }
    return slugs
  }, [published])

  const applyColorTheme = async (id: string) => {
    setNotice(null)
    try {
      await useSettingsStore.getState().update({ appearance: { colorTheme: id } })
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
  const installFolder = () => run(async () => answered(await window.kettu.themes.installFolder()))

  const reinstallFailed = () => {
    if (!failed) return
    const listingId = failed.marketplace?.listingId
    if (!listingId || cloudOff) {
      installFile()
      return
    }
    setNotice(null)
    setReinstalling(true)
    void window.kettu.themes
      .installMarketplace(listingId, { use: true })
      .then(async (result) => {
        if (result.status === 'conflict') {
          setConflict(result)
          setReplaceOpen(true)
        } else if (result.status === 'failed') {
          setNotice({ kind: 'failed', file: failed.id, error: result.error })
        } else if (result.status === 'installed') {
          receiveThemes(await window.kettu.themes.get())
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
    void window.kettu.themes
      .installMarketplace(listingId, { update: true })
      .then(async (result) => {
        if (result.status === 'conflict') {
          setConflict(result)
          setReplaceOpen(true)
        } else if (result.status === 'failed') {
          setNotice({ kind: 'failed', file: item.theme.name, error: result.error })
        } else if (result.status === 'installed') {
          receiveThemes(await window.kettu.themes.get())
          void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
          toast(t('marketplace:themes.toast.updated', { name: item.theme.name }), undefined, {
            tone: 'success',
          })
        }
      })
      .catch((error: unknown) => setNotice({ kind: 'error', message: errorMessage(error) }))
      .finally(() => setBusyId(null))
  }

  const exportTheme = (theme: Theme | null) =>
    run(async () => {
      const saved = await window.kettu.themes.export(themeFile(theme))
      if (saved) {
        toast(
          t('settings:appearance.theme.exported', {
            file: basename(saved),
            folder: basename(dirname(saved)),
          }),
        )
      }
    })

  const filtered = useMemo(() => {
    const q = query.trim()
    if (!q) return installed
    return installed.filter((item) =>
      matchesText(
        [
          item.theme.name,
          item.theme.author,
          item.theme.description,
          item.plugin?.title,
          item.marketplace?.handle,
        ],
        q,
      ),
    )
  }, [installed, query])

  const showBuiltIn = !query.trim() || matchesText(['Kettu'], query)
  const visiblePluginFailures = (failedPlugins ?? []).filter((item) => item.id !== failed?.id)
  const usingCustomTheme = chosen !== BUILTIN_THEME_ID
  const standings = communityInstalled?.standings

  const installFromFileButton =
    isWeb || isMac ? (
      <Button
        size="sm"
        variant="secondary"
        icon={<Icon icon={Upload01Icon} size={14} />}
        onClick={installFile}
      >
        {t('marketplace:themes.installFromFile')}
      </Button>
    ) : (
      <Dropdown
        align="end"
        items={[
          {
            label: t('marketplace:themes.installFileOption'),
            icon: Upload01Icon,
            onSelect: installFile,
          },
          {
            label: t('marketplace:themes.installFolderOption'),
            icon: FolderOpenIcon,
            onSelect: installFolder,
          },
        ]}
        trigger={({ open, toggle }) => (
          <Button
            size="sm"
            variant="secondary"
            icon={<Icon icon={Upload01Icon} size={14} />}
            iconRight={<Icon icon={ArrowDown01Icon} size={13} />}
            aria-expanded={open}
            aria-haspopup="menu"
            onClick={toggle}
          >
            {t('marketplace:themes.installFromFile')}
          </Button>
        )}
      />
    )

  const openThemeHome = (id: string) =>
    openMarketplace({
      item: itemKey({ kind: 'theme', id }),
      tab: 'installed',
      subtab: compact ? 'overview' : 'themes',
    })

  return (
    <div className="mx-themes-installed">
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

      {!compact && cloudOff && (
        <div className="mx-note" role="status">
          <Icon icon={InformationCircleIcon} size={15} />
          <span className="mx-note__text">{t('marketplace:themes.cloudOffNote')}</span>
        </div>
      )}

      <section className="mx-group">
        <div className="mx-themes-head">
          <h3>
            {t('marketplace:page.tabs.themes')}
            <small>{(showBuiltIn ? 1 : 0) + filtered.length}</small>
          </h3>
          <div className="mx-themes-head__acts">
            {compact && onOpenAllThemes ? (
              <Button size="sm" variant="ghost" onClick={onOpenAllThemes}>
                {t('marketplace:themes.customizeMix')}
              </Button>
            ) : (
              installFromFileButton
            )}
          </div>
        </div>

        <div className="mx-list">
          {showBuiltIn && (
            <BuiltInThemeRow
              active={chosen === BUILTIN_THEME_ID && !failed}
              tweaked={hasThemeTweaks(themesState, BUILTIN_THEME_ID)}
              effectiveTheme={resolveEffectiveTheme(themesState, BUILTIN_THEME_ID)}
              onOpen={() => openThemeHome(BUILTIN_THEME_ID)}
              onUse={() => void applyColorTheme(BUILTIN_THEME_ID)}
              onExport={() => exportTheme(resolveEffectiveTheme(themesState, BUILTIN_THEME_ID))}
            />
          )}

          {filtered.map((item) => {
            const updateVer =
              item.marketplace && !cloudOff
                ? updateFor(standings?.[item.marketplace.listingId], item.marketplace.version)
                : null
            const effectiveItemTheme = resolveEffectiveTheme(themesState, item.id) ?? item.theme
            const diskPath =
              !item.plugin && !item.marketplace && !isWeb ? localPaths.get(item.id) : undefined
            const isPublished = publishedThemeSlugs.has(toHandle(item.theme.name))
            return (
              <InstalledThemeRow
                key={item.id}
                item={item}
                effectiveTheme={effectiveItemTheme}
                tweaked={hasThemeTweaks(themesState, item.id)}
                active={chosen === item.id && !failed}
                updateVersion={updateVer}
                updating={busyId === item.id}
                onOpen={() => openThemeHome(item.id)}
                onUse={() => void applyColorTheme(item.id)}
                onUpdate={() => updateMarketplaceTheme(item)}
                onExport={() => exportTheme(effectiveItemTheme)}
                onPublish={diskPath && onPublishPath ? () => onPublishPath(diskPath) : undefined}
                isPublished={isPublished}
                onReveal={
                  item.plugin ? undefined : () => run(() => window.kettu.themes.reveal(item.id))
                }
                onRemove={
                  item.plugin
                    ? undefined
                    : (from) => {
                        asker.current = from
                        setRemoving(item)
                        setRemoveOpen(true)
                      }
                }
              />
            )
          })}
        </div>
      </section>

      {!compact && <ThemeMixSection installed={installed} />}

      <ReplaceDialog
        conflict={conflict}
        open={replaceOpen}
        onOpenChange={setReplaceOpen}
        onReplace={(token) => run(async () => answered(await window.kettu.themes.replace(token)))}
      />

      <AlertDialog surface="confirm" open={removeOpen} onOpenChange={setRemoveOpen}>
        <AlertDialogContent finalFocus={asker} className={CONFIRM}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('settings:appearance.theme.removeTitle', { name: removing?.theme.name })}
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
                if (!removing) return
                const { id, theme } = removing
                run(async () => {
                  await window.kettu.themes.remove(id)
                  receiveThemes(await window.kettu.themes.get())
                  toast(t('settings:appearance.theme.removed', { name: theme.name }))
                })
              }}
            >
              {t('settings:appearance.theme.removeConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function BuiltInThemeRow({
  active,
  tweaked,
  effectiveTheme,
  onOpen,
  onUse,
  onExport,
}: {
  active: boolean
  tweaked: boolean
  effectiveTheme: Theme | null
  onOpen: () => void
  onUse: () => void
  onExport: () => void
}) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const issues = useMemo(
    () => (effectiveTheme ? themeContrast(effectiveTheme) : []),
    [effectiveTheme],
  )
  const items: MenuItem[] = [
    { label: t('settings:appearance.theme.export'), icon: FileExportIcon, onSelect: onExport },
  ]
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpen()
    }
  }
  return (
    <div
      className="mx-row mx-theme-row mx-theme-row--clickable"
      data-active={active || undefined}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={onKeyDown}
    >
      <ThemePreview
        light={effectiveTheme ? themeVariant(effectiveTheme, 'light')?.colors : undefined}
        dark={effectiveTheme ? themeVariant(effectiveTheme, 'dark')?.colors : undefined}
        className="mx-theme-row__swatch"
      />
      <div className="mx-row__text">
        <b className="mx-theme-row__title">
          <span>Kettu</span>
          {tweaked && (
            <span className="mx-tweak-badge">{t('marketplace:themes.configuredBadge')}</span>
          )}
          {issues.length > 0 && <ContrastWarning issues={issues} className="mx-theme-warn" />}
        </b>
        <small className="mx-theme-row__meta">
          <span>{t('settings:appearance.theme.builtIn')}</span>
          <span>{t('marketplace:themes.modesBoth')}</span>
        </small>
      </div>
      <div
        className="mx-row__end"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {active ? (
          <span className="mx-done">
            <Icon icon={Tick02Icon} size={14} />
            {t('marketplace:themes.inUse')}
          </span>
        ) : (
          <Button size="sm" variant="secondary" onClick={onUse}>
            {t('marketplace:themes.use')}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onOpen}>
          {t('marketplace:themes.configure')}
        </Button>
        <Dropdown
          align="end"
          items={items}
          trigger={({ open, toggle }) => (
            <Button
              size="sm"
              variant="ghost"
              icon={<Icon icon={MoreHorizontalIcon} size={15} />}
              aria-label={t('settings:appearance.theme.more', { name: 'Kettu' })}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggle}
            />
          )}
        />
        <span className="mx-row__chev" aria-hidden onClick={onOpen}>
          <Icon icon={ArrowRight01Icon} size={15} />
        </span>
      </div>
    </div>
  )
}

function InstalledThemeRow({
  item,
  effectiveTheme,
  tweaked,
  active,
  updateVersion,
  updating,
  onOpen,
  onUse,
  onUpdate,
  onExport,
  onPublish,
  isPublished,
  onReveal,
  onRemove,
}: {
  item: InstalledTheme
  effectiveTheme: Theme
  tweaked: boolean
  active: boolean
  updateVersion: string | null
  updating: boolean
  onOpen: () => void
  onUse: () => void
  onUpdate: () => void
  onExport: () => void
  onPublish?: () => void
  isPublished?: boolean
  onReveal?: () => void
  onRemove?: (from: HTMLElement | null) => void
}) {
  const { t } = useTranslation(['marketplace', 'settings', 'files'])
  const issues = useMemo(() => themeContrast(effectiveTheme), [effectiveTheme])
  const parts = useMemo(
    () => themePartsOf(effectiveTheme, item.hasCss),
    [effectiveTheme, item.hasCss],
  )
  const optionsCount = item.theme.options?.length ?? 0
  const [more, setMore] = useState<HTMLButtonElement | null>(null)

  const openListing = item.marketplace
    ? () =>
        openMarketplace({
          item: itemKey({ kind: 'community', id: item.marketplace!.listingId }),
          tab: 'all',
        })
    : undefined
  const openPlugin = item.plugin ? () => openPluginPage(item.plugin!.id) : undefined

  const menuItems: MenuItem[] = []
  if (openListing) {
    menuItems.push({
      label: t('marketplace:themes.viewListing'),
      icon: PaintBoardIcon,
      onSelect: openListing,
    })
  }
  if (openPlugin) {
    menuItems.push({
      label: t('marketplace:themes.openPlugin'),
      icon: PuzzleIcon,
      onSelect: openPlugin,
    })
  }
  menuItems.push({
    label: t('settings:appearance.theme.export'),
    icon: FileExportIcon,
    onSelect: onExport,
  })
  if (onReveal) {
    menuItems.push({
      label: isWeb
        ? t('files:preview.copyPath')
        : t('settings:agents.showIn', { name: fileManagerName() }),
      icon: isWeb ? Copy01Icon : FolderOpenIcon,
      onSelect: onReveal,
    })
  }
  if (onRemove) {
    menuItems.push({
      label: t('settings:appearance.theme.remove'),
      icon: Delete02Icon,
      danger: true,
      divider: true,
      onSelect: () => onRemove(more),
    })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpen()
    }
  }

  return (
    <div
      className="mx-row mx-theme-row mx-theme-row--clickable"
      data-active={active || undefined}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={onKeyDown}
    >
      <ThemePreview
        light={themeVariant(effectiveTheme, 'light')?.colors}
        dark={themeVariant(effectiveTheme, 'dark')?.colors}
        className="mx-theme-row__swatch"
      />
      <div className="mx-row__text">
        <b className="mx-theme-row__title">
          <span>{item.theme.name}</span>
          {tweaked && (
            <span className="mx-tweak-badge">{t('marketplace:themes.configuredBadge')}</span>
          )}
          {issues.length > 0 && <ContrastWarning issues={issues} className="mx-theme-warn" />}
        </b>
        <small className="mx-theme-row__meta">
          {item.plugin ? (
            <span>{t('settings:appearance.theme.plugin', { plugin: item.plugin.title })}</span>
          ) : item.marketplace ? (
            <span>
              {item.marketplace.handle
                ? t('marketplace:themes.fromMarketplaceBy', {
                    publisher: formatPublisherLabel(
                      item.marketplace.handle,
                      item.marketplace.official === true,
                    ),
                  })
                : t('marketplace:themes.fromMarketplace')}
              {` \u00b7 v${item.marketplace.version}`}
            </span>
          ) : item.github ? (
            <span>
              {`GitHub \u00b7 ${item.github.repo}`}
              {item.theme.version ? ` \u00b7 v${item.theme.version}` : ''}
            </span>
          ) : (
            <span>
              {t('settings:appearance.theme.file')}
              {item.theme.version ? ` \u00b7 v${item.theme.version}` : ''}
            </span>
          )}
          {parts.length > 0 && (
            <span className="mx-theme-row__parts">
              {parts
                .slice(0, 4)
                .map((part) => t(`marketplace:themes.parts.${part}`))
                .join(' \u00b7 ')}
            </span>
          )}
          {optionsCount > 0 && (
            <span className="mx-theme-row__parts">
              {t('marketplace:themes.optionsCount', { count: optionsCount })}
            </span>
          )}
        </small>
      </div>
      <div
        className="mx-row__end"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {onPublish && (
          <Button size="sm" variant={isPublished ? 'secondary' : 'primary'} onClick={onPublish}>
            {isPublished
              ? t('marketplace:redesign.publish.newVersionShort')
              : t('marketplace:published.publish')}
          </Button>
        )}
        {updateVersion && (
          <Button size="sm" variant="secondary" loading={updating} onClick={onUpdate}>
            {t('marketplace:themes.update')}
          </Button>
        )}
        {active ? (
          <span className="mx-done">
            <Icon icon={Tick02Icon} size={14} />
            {t('marketplace:themes.inUse')}
          </span>
        ) : (
          <Button size="sm" variant="secondary" onClick={onUse}>
            {t('marketplace:themes.use')}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onOpen}>
          {t('marketplace:themes.configure')}
        </Button>
        <Dropdown
          align="end"
          items={menuItems}
          trigger={({ open, toggle }) => (
            <button
              ref={setMore}
              type="button"
              className="ui-as-icon-btn"
              aria-label={t('settings:appearance.theme.more', { name: item.theme.name })}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggle}
            >
              <Icon icon={MoreHorizontalIcon} size={15} />
            </button>
          )}
        />
        <span className="mx-row__chev" aria-hidden onClick={onOpen}>
          <Icon icon={ArrowRight01Icon} size={15} />
        </span>
      </div>
    </div>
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
      <div className="mx-list">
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
