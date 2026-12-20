// What the Files tree does to the project's files and folders through its host: new, rename,
// move, copy and delete, with the open tabs following and the list read again after.

import {
  findDuplicateBatchMoveTarget,
  findSelfContainedBatchTarget,
  resolveMovedPairs,
  shouldRestoreCutClipboard,
} from '@shared/files'
import type { Platform } from '@shared/platform'
import { toast } from '@renderer/components/ui/toast'
import { emitAppEvent } from '@renderer/app/events'
import { botWorkspaceHost, errorCode, errorMessage, host } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { hostPlatform, isWeb } from '@renderer/lib/platform'
import {
  closeRemoved,
  followMoves,
  loadFiles,
  openFile,
  useFilesStore,
  type FileClipboard,
} from '@renderer/stores/files'
import { hostPlatformById, useHostPlatformsStore } from '@renderer/stores/host-platforms'
import { useWebHostStore } from '@renderer/stores/web-host'
import { hostFilePath, isLocalProject as isLocalProjectFor } from './file-location'
import { folderOf, joinPath, nameOf, outermost } from './paths'

export { hostFilePath } from './file-location'

/** Whether `projectPath` lives on this computer and runs in the desktop app. */
export function isLocalProject(projectPath: string): boolean {
  return isLocalProjectFor(projectPath, isWeb)
}

/** What a failure says: a name already taken in the user's words, anything else as it came. */
function failed(error: unknown): void {
  toast(
    errorCode(error) === 'conflict'
      ? i18n.t('files:tree.taken')
      : i18n.t('files:tree.failed', { message: errorMessage(error) }),
  )
}

/** A new empty file, which opens in a tab, or folder. False when it could not be made. */
export async function createEntry(
  projectPath: string,
  path: string,
  kind: 'file' | 'folder',
): Promise<boolean> {
  try {
    await host('files.create', { projectPath, path, kind })
  } catch (error) {
    failed(error)
    return false
  }
  await loadFiles(projectPath, { queue: true })
  if (kind === 'file') openFile(projectPath, path, null, { fromPanel: true })
  return true
}

/** Renames or moves one file or folder; its open tabs follow. */
export async function renameEntry(projectPath: string, from: string, to: string): Promise<boolean> {
  if (from === to) return true
  try {
    await host('files.rename', { projectPath, from, to })
  } catch (error) {
    failed(error)
    return false
  }
  followMoves(projectPath, [{ from, to }])
  await loadFiles(projectPath, { queue: true })
  return true
}

async function runMoveEntries(
  projectPath: string,
  paths: readonly string[],
  folder: string,
  hostId?: string | null,
): Promise<{ moved: string[]; failed: boolean }> {
  const outer = outermost(paths)
  if (outer.length === 0) return { moved: [], failed: false }
  const selfContained = findSelfContainedBatchTarget(outer, folder)
  if (selfContained !== null) {
    toast(
      i18n.t('files:tree.failed', {
        message: i18n.t('files:tree.moveIntoItself', { path: selfContained }),
      }),
    )
    return { moved: [], failed: true }
  }
  try {
    const arrived = await host('files.move', { projectPath, paths: outer, folder })
    const moves = resolveMovedPairs(outer, folder, arrived)
    followMoves(projectPath, moves)
    if (moves.length > 0) await loadFiles(projectPath, { queue: true })
    return { moved: arrived, failed: false }
  } catch (error) {
    if (errorCode(error) !== 'unknown_method') {
      failed(error)
      await loadFiles(projectPath, { queue: true })
      return { moved: [], failed: true }
    }
  }
  // Older paired remote hosts predate atomic `files.move`; pre-check duplicate destination names
  // using the target host's path rules before falling back to per-entry `files.rename`.
  const targetPlatform = resolveTargetHostPlatform(projectPath, hostId)
  if (findDuplicateBatchMoveTarget(outer, folder, targetPlatform) !== null) {
    toast(i18n.t('files:tree.taken'))
    return { moved: [], failed: true }
  }
  const moves: { from: string; to: string }[] = []
  let failure: unknown = null
  for (const from of outer) {
    const to = joinPath(folder, nameOf(from))
    if (to === from) continue
    try {
      await host('files.rename', { projectPath, from, to })
      moves.push({ from, to })
    } catch (error) {
      failure ??= error
    }
  }
  if (failure !== null) failed(failure)
  followMoves(projectPath, moves)
  if (moves.length > 0 || failure !== null) await loadFiles(projectPath, { queue: true })
  return { moved: moves.map(({ to }) => to), failed: failure !== null }
}

/**
 * Moves files and folders into `folder`, keeping their names; invalid batch targets fail before
 * mutating the filesystem. Returns the paths they moved to.
 */
export async function moveEntries(
  projectPath: string,
  paths: readonly string[],
  folder: string,
  hostId?: string | null,
): Promise<string[]> {
  return (await runMoveEntries(projectPath, paths, folder, hostId)).moved
}

/** Copies files and folders into `folder`, a taken name getting a copy's name. The copies. */
export async function copyEntries(
  projectPath: string,
  paths: readonly string[],
  folder: string,
): Promise<string[]> {
  const outer = outermost(paths)
  if (outer.length === 0) return []
  const selfContained = findSelfContainedBatchTarget(outer, folder)
  if (selfContained !== null) {
    toast(
      i18n.t('files:tree.failed', {
        message: i18n.t('files:tree.copyIntoItself', { path: selfContained }),
      }),
    )
    return []
  }
  try {
    const copies = await host('files.copy', { projectPath, paths: outer, folder })
    await loadFiles(projectPath, { queue: true })
    return copies
  } catch (error) {
    failed(error)
    await loadFiles(projectPath, { queue: true })
    return []
  }
}

const WINDOWS_ROOT_PATH = /^(?:[a-z]:(?:[\\/]|$)|\\\\)/i

function inferPlatformFromPath(projectPath: string): Platform | undefined {
  return WINDOWS_ROOT_PATH.test(hostPath(projectPath)) ? 'win32' : undefined
}

function resolveTargetHostPlatform(
  projectPath: string,
  explicitHostId?: string | null,
): Platform | undefined {
  const routedHostId = hostOfPath(projectPath) ?? botWorkspaceHost(projectPath)
  const webHost = useWebHostStore.getState?.().host ?? null

  if (routedHostId !== null) {
    if (webHost && webHost.id === routedHostId && webHost.platform) {
      return webHost.platform
    }
    return (
      hostPlatformById(useHostPlatformsStore.getState(), routedHostId) ??
      inferPlatformFromPath(projectPath)
    )
  }

  if (explicitHostId !== undefined) {
    const normalized = normalizeHostId(explicitHostId)
    if (normalized.ok && normalized.hostId !== null) {
      if (webHost && webHost.id === normalized.hostId) {
        return (
          webHost.platform ??
          inferPlatformFromPath(projectPath) ??
          (isWeb ? hostPlatform() : undefined)
        )
      }
      return (
        hostPlatformById(useHostPlatformsStore.getState(), normalized.hostId) ??
        inferPlatformFromPath(projectPath)
      )
    }
  }

  if (isWeb) {
    return webHost?.platform ?? inferPlatformFromPath(projectPath) ?? hostPlatform()
  }

  return hostPlatform()
}

type ResolvedHostId = { ok: true; hostId: string | null } | { ok: false }

function normalizeHostId(hostId: unknown): ResolvedHostId {
  if (hostId === null) return { ok: true, hostId: null }
  if (typeof hostId !== 'string') return { ok: false }
  const trimmed = hostId.trim()
  return trimmed.length > 0 ? { ok: true, hostId: trimmed } : { ok: false }
}

function resolveClipboardHost(projectPath: string, explicitHostId?: string | null): ResolvedHostId {
  const fromPath = hostOfPath(projectPath)
  if (fromPath !== null) {
    if (explicitHostId !== undefined) {
      const explicit = normalizeHostId(explicitHostId)
      if (!explicit.ok || explicit.hostId !== fromPath) return { ok: false }
    }
    return { ok: true, hostId: fromPath }
  }
  if (explicitHostId !== undefined) return normalizeHostId(explicitHostId)
  const fromBotWorkspace = botWorkspaceHost(projectPath)
  if (fromBotWorkspace !== null) return { ok: true, hostId: fromBotWorkspace }
  if (isWeb) {
    const webHost = useWebHostStore.getState?.().host
    if (!webHost) return { ok: true, hostId: null }
    return normalizeHostId(webHost.id)
  }
  return { ok: true, hostId: null }
}

/**
 * The host owning `projectPath` for file clipboard isolation: the path's `kettu-host:` prefix,
 * an explicit host id, a learned remote Bot workspace host, the connected web host, or null for
 * this computer.
 */
export function clipboardHostId(
  projectPath: string,
  explicitHostId?: string | null,
): string | null {
  const resolved = resolveClipboardHost(projectPath, explicitHostId)
  return resolved.ok ? resolved.hostId : null
}

/**
 * Whether `clipboard` belongs to the same host and project as `projectPath`. Cross-host entries
 * never match even when their host-native paths collide.
 */
export function clipboardMatchesProject(
  clipboard: FileClipboard | null,
  projectPath: string,
  hostId?: string | null,
): clipboard is FileClipboard {
  if (!clipboard) return false
  const source = normalizeHostId(clipboard.hostId)
  if (!source.ok) return false
  const sourcePathHost = hostOfPath(clipboard.projectPath)
  if (sourcePathHost !== null && sourcePathHost !== source.hostId) return false
  const target = resolveClipboardHost(projectPath, hostId)
  if (!target.ok) return false
  if (source.hostId !== target.hostId) return false
  return hostPath(clipboard.projectPath) === hostPath(projectPath)
}

/** Keeps the paths for a paste in the same project and host; a cut moves them when pasted. */
export function putOnClipboard(
  projectPath: string,
  paths: readonly string[],
  cut: boolean,
  hostId?: string | null,
): void {
  if (paths.length === 0) return
  const resolved = resolveClipboardHost(projectPath, hostId)
  if (!resolved.ok) return
  useFilesStore.setState({
    clipboard: {
      hostId: resolved.hostId,
      projectPath,
      paths: outermost(paths),
      cut,
    },
  })
}

/** Whether something cut or copied in this project and host waits to be pasted. */
export const canPaste = (projectPath: string, hostId?: string | null): boolean =>
  clipboardMatchesProject(useFilesStore.getState().clipboard, projectPath, hostId)

/** Pastes what was cut or copied into `folder`: a cut moves once, a copy copies each time. */
export async function pasteInto(
  projectPath: string,
  folder: string,
  hostId?: string | null,
): Promise<string[]> {
  const clipboard = useFilesStore.getState().clipboard
  if (!clipboardMatchesProject(clipboard, projectPath, hostId)) return []
  if (!clipboard.cut) return copyEntries(projectPath, clipboard.paths, folder)
  useFilesStore.setState({ clipboard: null })
  const result = await runMoveEntries(projectPath, clipboard.paths, folder, hostId)
  if (shouldRestoreCutClipboard(result) && useFilesStore.getState().clipboard === null) {
    useFilesStore.setState({ clipboard })
  }
  return result.moved
}

/**
 * Deletes files and folders, to the trash unless `permanently`, and closes their tabs.
 * `no-trash` when the host could put them in no trash, so the user may delete them for good.
 */
export async function deleteEntries(
  projectPath: string,
  paths: readonly string[],
  permanently: boolean,
  hostId?: string | null,
): Promise<'done' | 'no-trash' | 'failed'> {
  const outer = outermost(paths)
  try {
    await host('files.delete', { projectPath, paths: outer, permanently })
  } catch (error) {
    await loadFiles(projectPath, { queue: true })
    if (!permanently && errorCode(error) === 'unavailable') return 'no-trash'
    failed(error)
    return 'failed'
  }
  closeRemoved(projectPath, outer)
  const clipboard = useFilesStore.getState().clipboard
  if (
    clipboardMatchesProject(clipboard, projectPath, hostId) &&
    clipboard.paths.some((p) => outer.includes(p))
  ) {
    useFilesStore.setState({ clipboard: null })
  }
  await loadFiles(projectPath, { queue: true })
  return 'done'
}

export { openFileInDefaultApp, showFileInManager, type LocalFileAccessScope } from './shell-open'

/** Copies formatted path text to the clipboard and tells once copied. */
export function copyFilePathText(text: string, count = 1): void {
  void navigator.clipboard.writeText(text).then(
    () => toast(i18n.t('files:tree.copiedPath', { count })),
    (error: unknown) => toast(errorMessage(error)),
  )
}

/** Copies the paths, one a line, telling once they are copied. */
export function copyPaths(projectPath: string, paths: readonly string[], relative: boolean): void {
  const text = paths.map((path) => (relative ? path : hostFilePath(projectPath, path))).join('\n')
  copyFilePathText(text, paths.length)
}

/** Opens a terminal in the side panel `panel`, starting in `folder` of the project (or `projectPath`). */
export function openTerminalIn(panel: string, folder: string, projectPath?: string): void {
  emitAppEvent({
    kind: 'open-terminal',
    panel,
    folder,
    ...(projectPath ? { projectPath } : {}),
  })
}

/** The folder a new file or a paste goes into for a row: a folder itself, a file's folder. */
export const folderFor = (path: string | null, isFolder: boolean): string =>
  path === null ? '' : isFolder ? path : folderOf(path)
