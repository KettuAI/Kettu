// Shared theme helpers and install/update/use hook for Marketplace theme cards and detail pages.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { MarketThemePart, MarketThemeSummary } from '@shared/market-publish'
import {
  themeHasMixPart,
  type InstalledTheme,
  type Theme,
  type ThemeMarketplaceInstallResult,
} from '@shared/themes'
import { toast } from '@renderer/components/ui/toast'
import { useReason } from '@renderer/features/settings/theme-reason'
import { ReplaceDialog, type Conflict } from '@renderer/features/settings/theme-section'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSettingsStore } from '@renderer/stores/settings'
import { receiveThemes, useThemesStore } from '@renderer/stores/themes'
import { updateFor } from './model'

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

/** Finds an installed theme that came from a Marketplace listing id. */
export function useInstalledListingTheme(listingId: string | null): InstalledTheme | undefined {
  return useThemesStore((s) =>
    listingId
      ? s.state.installed.find((item) => item.marketplace?.listingId === listingId)
      : undefined,
  )
}

/** Total failing contrast pairs declared on a Marketplace theme summary. */
export function summaryContrastTotal(contrast: MarketThemeSummary['contrast'] | undefined): number {
  if (!contrast) return 0
  return (contrast.light ?? 0) + (contrast.dark ?? 0)
}

/** Shared Marketplace theme install/update/use action state with conflict dialog handling. */
export function useMarketplaceThemeAction(listingId: string, name: string) {
  const { t } = useTranslation('marketplace')
  const reason = useReason()
  const scope = useHostScope()
  const cloudOff = useCloudOffHere()
  const installed = useInstalledListingTheme(listingId)
  const chosen = useThemesStore((s) => s.state.chosen)
  const failed = useThemesStore((s) => s.state.failed)
  const standing = scope.useMarketplaceStore((s) => s.communityInstalled?.standings[listingId])
  const [busy, setBusy] = useState<'install' | 'update' | 'use' | null>(null)
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [replaceOpen, setReplaceOpen] = useState(false)

  const inUse = Boolean(installed && chosen === installed.id && !failed)
  const updateVersion =
    installed?.marketplace && !cloudOff ? updateFor(standing, installed.marketplace.version) : null

  const refreshAfter = async () => {
    receiveThemes(await window.kettu.themes.get())
    void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
  }

  const handleInstallResult = async (
    result: ThemeMarketplaceInstallResult,
    mode: 'install' | 'update',
  ) => {
    if (result.status === 'conflict') {
      setConflict(result)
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
      await refreshAfter()
      toast(
        t(mode === 'update' ? 'themes.toast.updated' : 'themes.toast.installed', { name }),
        undefined,
        { tone: 'success' },
      )
    }
  }

  const install = async (options?: { update?: boolean; use?: boolean }) => {
    if (busy) return
    const mode = options?.update ? 'update' : 'install'
    setBusy(mode)
    try {
      const result = await window.kettu.themes.installMarketplace(listingId, options)
      await handleInstallResult(result, mode)
    } catch (error) {
      toast(t('themes.installFailed', { name, reason: errorMessage(error) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const replace = async (token: string) => {
    setBusy('install')
    try {
      const result = await window.kettu.themes.replace(token)
      if (result.status === 'failed') {
        toast(t('themes.installFailed', { name, reason: reason(result.error) }), undefined, {
          tone: 'warning',
        })
      } else if (result.status === 'installed') {
        await refreshAfter()
        toast(t('themes.toast.installed', { name }), undefined, { tone: 'success' })
      }
    } catch (error) {
      toast(t('themes.installFailed', { name, reason: errorMessage(error) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const useTheme = async () => {
    if (!installed || busy) return
    setBusy('use')
    try {
      await useSettingsStore.getState().update({ appearance: { colorTheme: installed.id } })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(null)
    }
  }

  return {
    installed,
    inUse,
    updateVersion,
    cloudOff,
    busy,
    install,
    useTheme,
    conflictDialog: (
      <ReplaceDialog
        conflict={conflict}
        open={replaceOpen}
        onOpenChange={setReplaceOpen}
        onReplace={(token) => void replace(token)}
      />
    ),
  }
}
