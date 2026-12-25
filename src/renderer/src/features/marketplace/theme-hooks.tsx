// Shared theme helpers and install/update/use hook for Marketplace theme cards and detail pages.

import { useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import type { MarketThemePart, MarketThemeSummary } from '@shared/market-publish'
import { marketplaceCatalogEnabled, type SettingsFile } from '@shared/settings'
import {
  themeHasMixPart,
  type InstalledTheme,
  type Theme,
  type ThemeMarketplaceInstallResult,
} from '@shared/themes'
import { toast } from '@renderer/components/ui/toast'
import { useReason } from '@renderer/features/settings/theme-reason'
import { ReplaceDialog, type Conflict } from '@renderer/features/settings/theme-replace-dialog'
import { requestThemeReplace } from '@renderer/features/settings/theme-replace-store'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import {
  getInstalledThemesForHost,
  installMarketplaceThemeOnHost,
  replaceThemeOnHost,
  scopeOfHost,
  subscribeHostThemes,
  useHostScope,
} from '@renderer/stores/host-scope'
import { resolveHostLabel, useResolvedHostLabel } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { openMarketplace } from '@renderer/stores/view'
import {
  chooseTheme,
  localThemesPushVersion,
  syncLocalThemesAfterMutation,
  useThemesStore,
} from '@renderer/stores/themes'
import { itemKey, updateFor } from './model'
import { readyToast } from './ready'

// Bound to the namespace only: each call reads the language shown at the time.
const tm = i18n.getFixedT(null, 'marketplace')

const SHAPE_TOKEN = /^(?:radius(?:$|[-])|hairline$|border-width|elevation-|blur-)/
const TYPE_TOKEN = /^(?:type-|line-height-|letter-spacing-|weight-)/
const DENSITY_TOKEN =
  /^(?:spacing-scale$|row-height$|sidebar-row-height$|control-height|button-height$|card-header$|top-bar$|sheet-gap$|composer-min$)/

/** Derives theme part badges from an installed theme manifest. */
export function themePartsOf(theme: Theme, hasCss?: boolean): MarketThemePart[] {
  const parts: MarketThemePart[] = []
  const hasColors =
    Boolean(theme.light?.colors && Object.keys(theme.light.colors).length > 0) ||
    Boolean(theme.dark?.colors && Object.keys(theme.dark.colors).length > 0)
  if (hasColors) parts.push('colors')
  if (
    theme.fonts &&
    Boolean(
      theme.fonts.ui ||
      theme.fonts.prose ||
      theme.fonts.code ||
      theme.fonts.heading ||
      (theme.fonts.faces && theme.fonts.faces.length > 0),
    )
  ) {
    parts.push('fonts')
  }
  const tokenKeys = Object.keys(theme.tokens ?? {})
  if (theme.window || tokenKeys.some((k) => SHAPE_TOKEN.test(k))) {
    parts.push('shape')
  }
  if (tokenKeys.some((k) => TYPE_TOKEN.test(k))) {
    parts.push('type')
  }
  if (tokenKeys.some((k) => DENSITY_TOKEN.test(k))) {
    parts.push('density')
  }
  if (
    tokenKeys.some((k) => !SHAPE_TOKEN.test(k) && !TYPE_TOKEN.test(k) && !DENSITY_TOKEN.test(k))
  ) {
    parts.push('components')
  }
  if (themeHasMixPart(theme, 'backgrounds')) parts.push('background')
  if (themeHasMixPart(theme, 'fileIcons')) parts.push('icons')
  if (themeHasMixPart(theme, 'sounds')) parts.push('sounds')
  if (themeHasMixPart(theme, 'code')) parts.push('code')
  if (hasCss) parts.push('css')
  return parts
}

/** Reactive installed themes list for a specific host (`null` = this computer). */
export function useInstalledThemesForHost(hostId: string | null): readonly InstalledTheme[] {
  return useSyncExternalStore(
    (onStoreChange) => subscribeHostThemes(hostId, onStoreChange),
    () => getInstalledThemesForHost(hostId),
    () => getInstalledThemesForHost(hostId),
  )
}

/** Finds an installed theme that came from a Marketplace listing id on the active host scope. */
export function useInstalledListingTheme(listingId: string | null): InstalledTheme | undefined {
  const { hostId } = useHostScope()
  const list = useInstalledThemesForHost(hostId)
  if (!listingId) return undefined
  return list.find((item) => item.marketplace?.listingId === listingId)
}

/** Total failing contrast pairs declared on a Marketplace theme summary. */
export function summaryContrastTotal(contrast: MarketThemeSummary['contrast'] | undefined): number {
  if (!contrast) return 0
  return (contrast.light ?? 0) + (contrast.dark ?? 0)
}

type ThemeLook = Pick<SettingsFile['appearance'], 'colorTheme' | 'themeComponents'>

/** What a theme put on takes the place of. */
function lookNow(): ThemeLook {
  const { colorTheme, themeComponents } = useSettingsStore.getState().settings.appearance
  return { colorTheme, themeComponents }
}

/**
 * Use: the theme is on now. Undo puts the theme before back and keeps this one installed;
 * Customize opens the theme's own page.
 */
export function themeUsedToast(name: string, themeId: string, before: ThemeLook): void {
  readyToast(
    tm('get.ready.themeUsed', { name }),
    tm('get.ready.themeWhere'),
    {
      label: tm('get.ready.customize'),
      onClick: () =>
        openMarketplace({ item: itemKey({ kind: 'theme', id: themeId }), hostId: null }),
    },
    before.colorTheme === themeId
      ? undefined
      : () =>
          void useSettingsStore
            .getState()
            .update({ appearance: before })
            .catch((error) => toast(errorMessage(error), undefined, { tone: 'warning' })),
  )
}

export type MarketplaceThemeAction = ReturnType<typeof useMarketplaceThemeAction>

/**
 * Shared Marketplace theme install/update/use action state with conflict dialog handling. The
 * computer shown is the one installed to and updated; use and `inUse` are about this device, whose
 * look a theme changes. A null `listingId` is a theme the Marketplace does not have.
 */
export function useMarketplaceThemeAction(listingId: string | null, name: string) {
  const { t } = useTranslation('marketplace')
  const reason = useReason()
  const scope = useHostScope()
  const catalogOff = useMarketplaceCatalogOffHere()
  const installed = useInstalledListingTheme(listingId)
  const installedHere = useThemesStore((s) =>
    listingId === null
      ? undefined
      : s.state.installed.find((item) => item.marketplace?.listingId === listingId),
  )
  const catalogOnHere = useSettingsStore((s) => marketplaceCatalogEnabled(s.settings.cloud))
  const hostLabel = useResolvedHostLabel(scope.hostId)
  const chosen = useThemesStore((s) => s.state.chosen)
  const failed = useThemesStore((s) => s.state.failed)
  const standing = scope.useMarketplaceStore((s) =>
    listingId === null ? undefined : s.communityInstalled?.standings[listingId],
  )
  const [busy, setBusy] = useState<'install' | 'update' | 'use' | null>(null)
  const [conflict, setConflict] = useState<{
    hostId: string | null
    data: Conflict
    usedOver?: ThemeLook
  } | null>(null)
  const [replaceOpen, setReplaceOpen] = useState(false)

  const isLocal = scope.hostId === null
  const inUse = Boolean(installedHere && chosen === installedHere.id && !failed)
  const updateVersion =
    installed?.marketplace && !catalogOff
      ? updateFor(standing, installed.marketplace.version)
      : null

  const handleInstallResult = async (
    targetHostId: string | null,
    result: ThemeMarketplaceInstallResult,
    mode: 'install' | 'update',
    usedOver?: ThemeLook,
  ) => {
    if (result.status === 'conflict') {
      setConflict({ hostId: targetHostId, data: result, usedOver })
      setReplaceOpen(true)
      return
    }
    if (result.status === 'failed') {
      toast(t('themes.installFailed', { name, reason: reason(result.error) }), undefined, {
        tone: 'warning',
      })
      return
    }
    if (result.status === 'installed') {
      void scopeOfHost(targetHostId).useMarketplaceStore.getState().loadCommunityInstalled(true)
      const remoteHost = targetHostId !== null ? resolveHostLabel(targetHostId) : null
      if (mode === 'update') {
        toast(t('themes.toast.updated', { name }), undefined, { tone: 'success' })
      } else if (usedOver !== undefined && !remoteHost) {
        themeUsedToast(name, result.id, usedOver)
      } else if (remoteHost) {
        toast(t('multiHost.toast.themeInstalledOn', { name, host: remoteHost }), undefined, {
          tone: 'success',
        })
      } else {
        const installedId = result.id
        toast(
          t('itemPage.theme.toastInstalledStaysOn', { name }),
          {
            label: t('itemPage.theme.toastUseNow'),
            onClick: () => {
              void chooseTheme(installedId).catch((error) =>
                toast(errorMessage(error), undefined, { tone: 'warning' }),
              )
            },
          },
          { tone: 'success' },
        )
      }
    }
  }

  const installOnHost = async (
    targetHostId: string | null,
    options?: { update?: boolean; use?: boolean },
    shownBusy: 'install' | 'update' | 'use' = options?.update ? 'update' : 'install',
  ) => {
    if (busy || listingId === null) return
    const mode = options?.update ? 'update' : 'install'
    setBusy(shownBusy)
    try {
      // Use installs a theme and puts it on, on this computer; an update keeps the theme in use.
      const effectiveOptions = {
        ...options,
        use: options?.use ?? (!options?.update && targetHostId === null),
      }
      const before = lookNow()
      const result = await installMarketplaceThemeOnHost(targetHostId, listingId, effectiveOptions)
      await handleInstallResult(
        targetHostId,
        result,
        mode,
        effectiveOptions.use && targetHostId === null ? before : undefined,
      )
    } catch (error) {
      toast(t('themes.installFailed', { name, reason: errorMessage(error) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const install = async (options?: { update?: boolean; use?: boolean }) => {
    await installOnHost(scope.hostId, options)
  }

  const replace = async (token: string) => {
    const targetHostId = conflict?.hostId ?? scope.hostId
    setBusy('install')
    try {
      const result = await replaceThemeOnHost(targetHostId, token)
      if (result.status === 'failed') {
        toast(t('themes.installFailed', { name, reason: reason(result.error) }), undefined, {
          tone: 'warning',
        })
      } else if (result.status === 'installed') {
        void scopeOfHost(targetHostId).useMarketplaceStore.getState().loadCommunityInstalled(true)
        const remoteHost = targetHostId !== null ? resolveHostLabel(targetHostId) : null
        if (remoteHost) {
          toast(t('multiHost.toast.themeInstalledOn', { name, host: remoteHost }), undefined, {
            tone: 'success',
          })
        } else if (conflict?.usedOver) {
          await chooseTheme(result.id)
          themeUsedToast(name, result.id, conflict.usedOver)
        } else {
          const installedId = result.id
          toast(
            t('itemPage.theme.toastInstalledStaysOn', { name }),
            {
              label: t('itemPage.theme.toastUseNow'),
              onClick: () => {
                void chooseTheme(installedId).catch((error) =>
                  toast(errorMessage(error), undefined, { tone: 'warning' }),
                )
              },
            },
            { tone: 'success' },
          )
        }
      }
    } catch (error) {
      toast(t('themes.installFailed', { name, reason: errorMessage(error) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  /** Puts the theme on, on this device, which installs it here first when it is not. */
  const useTheme = async () => {
    if (busy) return
    if (!installedHere) {
      await installOnHost(null, { use: true }, 'use')
      return
    }
    setBusy('use')
    try {
      const before = lookNow()
      await chooseTheme(installedHere.id)
      themeUsedToast(name, installedHere.id, before)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(null)
    }
  }

  return {
    installed,
    /** The other computer's name while its Marketplace is shown; null on this one. */
    hostName: isLocal ? null : hostLabel,
    inUse,
    /** Whether this device has the theme or may install it. */
    canUseHere: installedHere !== undefined || (listingId !== null && catalogOnHere),
    updateVersion,
    cloudOff: catalogOff,
    busy,
    install,
    installOnHost,
    useTheme,
    conflictDialog: (
      <ReplaceDialog
        conflict={conflict?.data ?? null}
        open={replaceOpen}
        onOpenChange={setReplaceOpen}
        onReplace={(token) => void replace(token)}
      />
    ),
  }
}

/**
 * Uninstalls a Marketplace-installed theme immediately without a confirmation dialog and offers an
 * Undo toast that reinstalls it from the Marketplace (and re-applies it if it was active).
 */
export async function uninstallMarketplaceTheme({
  id,
  name,
  listingId,
  formatReason,
  onRemoved,
}: {
  id: string
  name: string
  listingId: string
  formatReason: ReturnType<typeof useReason>
  onRemoved?: () => void
}): Promise<void> {
  const wasChosen = useThemesStore.getState().state.chosen === id
  const pushVersion = localThemesPushVersion()
  try {
    await window.kettu.themes.remove(id)
    await syncLocalThemesAfterMutation(pushVersion)
    void scopeOfHost(null).useMarketplaceStore.getState().loadCommunityInstalled(true)
    onRemoved?.()
    toast(i18n.t('settings:appearance.theme.removed', { name }), {
      label: i18n.t('common:actions.undo'),
      onClick: () => {
        const undoVersion = localThemesPushVersion()
        void window.kettu.themes
          .installMarketplace(listingId, { use: wasChosen })
          .then(async (result) => {
            if (result.status === 'conflict') {
              requestThemeReplace(result, (token) => {
                const replaceVersion = localThemesPushVersion()
                void window.kettu.themes
                  .replace(token)
                  .then(async (replaced) => {
                    if (replaced.status === 'installed') {
                      await syncLocalThemesAfterMutation(replaceVersion)
                      void scopeOfHost(null)
                        .useMarketplaceStore.getState()
                        .loadCommunityInstalled(true)
                    } else if (replaced.status === 'failed') {
                      toast(
                        i18n.t('marketplace:themes.installFailed', {
                          name,
                          reason: formatReason(replaced.error),
                        }),
                        undefined,
                        { tone: 'warning' },
                      )
                    }
                  })
                  .catch((error: unknown) => {
                    toast(
                      i18n.t('marketplace:themes.installFailed', {
                        name,
                        reason: errorMessage(error),
                      }),
                      undefined,
                      { tone: 'warning' },
                    )
                  })
              })
              return
            }
            if (result.status === 'installed') {
              await syncLocalThemesAfterMutation(undoVersion)
              void scopeOfHost(null).useMarketplaceStore.getState().loadCommunityInstalled(true)
            } else if (result.status === 'failed') {
              toast(
                i18n.t('marketplace:themes.installFailed', {
                  name,
                  reason: formatReason(result.error),
                }),
                undefined,
                { tone: 'warning' },
              )
            }
          })
          .catch((error: unknown) => {
            toast(
              i18n.t('marketplace:themes.installFailed', { name, reason: errorMessage(error) }),
              undefined,
              { tone: 'warning' },
            )
          })
      },
    })
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
  }
}
