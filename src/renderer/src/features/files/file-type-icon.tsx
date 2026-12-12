import { useState, useSyncExternalStore } from 'react'
import { File01Icon, Folder01Icon, FolderOpenIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { resolveThemeFileIcon } from '@shared/theme-icons'
import { readThemeMix, resolveMixThemeId } from '@shared/theme-mix'
import { BUILTIN_THEME_ID, resolveThemeIcons } from '@shared/themes'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface'
import { useDark } from '@renderer/hooks/use-dark'
import { useThemeAssetUrl } from '@renderer/lib/theme-assets'
import { cn } from '@renderer/lib/utils'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'
import { iconId } from './file-icons'

type Theme = typeof import('./file-icon-theme')

let theme: Theme | null = null
let loading: Promise<void> | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  loading ??= import('./file-icon-theme').then(
    (loaded) => {
      theme = loaded
      for (const notify of listeners) notify()
    },
    () => {
      loading = null
    },
  )
  return () => listeners.delete(listener)
}

/**
 * A file's or folder's icon by its type, from the active theme's file icon pack (or mixed pack)
 * when matched, falling back to the built-in Material Icon Theme or a plain line icon.
 */
export function FileTypeIcon({
  path,
  folder = false,
  open = false,
  className,
}: {
  path: string
  folder?: boolean
  open?: boolean
  className?: string
}) {
  const protectedContainer = useProtectedContainer()
  const loaded = useSyncExternalStore(
    subscribe,
    () => theme,
    () => theme,
  )
  const dark = useDark()
  const mode = dark ? 'dark' : 'light'
  const themesState = useThemesStore((s) => s.state)
  const revision = useThemesStore((s) => s.revision)
  const appearance = useSettingsStore((s) => s.settings.appearance)

  const safeMode = themesState.safeMode?.active === true
  const installedIds = themesState.installed.map((entry) => entry.id)
  const mix = readThemeMix(appearance)
  const packThemeId =
    protectedContainer !== null || safeMode
      ? BUILTIN_THEME_ID
      : resolveMixThemeId(themesState.chosen, mix.fileIcons, installedIds)
  const packTheme =
    packThemeId === BUILTIN_THEME_ID
      ? null
      : (themesState.installed.find((entry) => entry.id === packThemeId)?.theme ?? null)
  const packIcons = packTheme ? resolveThemeIcons(packTheme, mode) : undefined
  const themeAsset = packIcons
    ? resolveThemeFileIcon(packIcons, path, folder ? 'folder' : 'file', open)
    : null
  const themeUrl = useThemeAssetUrl(themeAsset ? packThemeId : null, themeAsset, revision)
  const [failedThemeUrl, setFailedThemeUrl] = useState<string | null>(null)

  if (themeUrl && failedThemeUrl !== themeUrl) {
    return (
      <img
        src={themeUrl}
        alt=""
        aria-hidden
        draggable={false}
        onError={() => setFailedThemeUrl(themeUrl)}
        className={cn('shrink-0 select-none', className)}
      />
    )
  }

  const url = loaded?.iconUrl(
    iconId(loaded.manifest, path, folder ? 'folder' : 'file', { open, light: !dark }),
  )
  if (!url) {
    return (
      <HugeiconsIcon
        icon={folder ? (open ? FolderOpenIcon : Folder01Icon) : File01Icon}
        strokeWidth={1.9}
        aria-hidden
        className={cn('shrink-0 text-icon', className)}
      />
    )
  }
  return (
    <img
      src={url}
      alt=""
      aria-hidden
      draggable={false}
      className={cn('shrink-0 select-none', className)}
    />
  )
}
