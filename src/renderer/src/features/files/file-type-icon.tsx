import { useContext, useMemo, useState, useSyncExternalStore } from 'react'
import { File01Icon, Folder01Icon, FolderOpenIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { resolveThemeFileIcon } from '@shared/theme-icons'
import { readThemeMix, resolveMixOwner } from '@shared/theme-mix'
import { resolveEffectiveTheme } from '@shared/theme-tweaks'
import { resolveThemeIcons } from '@shared/themes'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface'
import { useDark } from '@renderer/hooks/use-dark'
import { useThemeAssetUrl } from '@renderer/lib/theme-assets'
import { cn } from '@renderer/lib/utils'
import { useFilesStore, type ProjectFiles } from '@renderer/stores/files'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'
import { buildMContextIndex, iconId, isAmbiguousMFile, type MContextIndex } from './file-icons'
import { FileIconProjectContext, ProjectPathContext } from './file-refs'

const projectMContexts = new WeakMap<ProjectFiles, MContextIndex>()

function projectMContextOf(files: ProjectFiles | undefined): MContextIndex | null {
  if (!files) return null
  let cached = projectMContexts.get(files)
  if (!cached) {
    cached = buildMContextIndex(
      [...files.paths, ...files.ignored],
      [...files.folders, ...files.ignoredFolders, ...files.knownFolders],
    )
    projectMContexts.set(files, cached)
  }
  return cached
}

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
  projectPath,
  contextPaths,
  className,
}: {
  path: string
  folder?: boolean
  open?: boolean
  projectPath?: string | null
  contextPaths?: readonly string[]
  className?: string
}) {
  const protectedContainer = useProtectedContainer()
  const iconProjectPath = useContext(FileIconProjectContext)
  const sessionProjectPath = useContext(ProjectPathContext)
  const effectiveProjectPath = projectPath ?? iconProjectPath ?? sessionProjectPath
  const ambiguousM = !folder && isAmbiguousMFile(path)
  const projectFiles = useFilesStore((s) =>
    ambiguousM && effectiveProjectPath ? s.byProject[effectiveProjectPath] : undefined,
  )
  const mContext = useMemo(
    () => (ambiguousM ? projectMContextOf(projectFiles) : null),
    [ambiguousM, projectFiles],
  )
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
  const owner =
    protectedContainer !== null || safeMode
      ? null
      : resolveMixOwner(themesState.chosen, mix.fileIcons, installedIds)
  const packTheme = owner
    ? resolveEffectiveTheme(themesState, owner.id, { includeTweaks: owner.useTweaks })
    : null
  const packIcons = packTheme ? resolveThemeIcons(packTheme, mode) : undefined
  const themeAsset = packIcons
    ? resolveThemeFileIcon(packIcons, path, folder ? 'folder' : 'file', open)
    : null
  const themeUrl = useThemeAssetUrl(themeAsset && owner ? owner.id : null, themeAsset, revision)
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
    iconId(loaded.manifest, path, folder ? 'folder' : 'file', {
      open,
      light: !dark,
      projectPath: effectiveProjectPath,
      mContext,
      contextPaths: ambiguousM ? contextPaths : undefined,
    }),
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
