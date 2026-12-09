// Built-in remote file download / archive / upload transfer store and action helpers.

import { create } from 'zustand'
import type { RemoteTransferItem } from '@shared/remote/transfers'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { loadFiles } from '@renderer/stores/files'
import { useWebHostStore } from '@renderer/stores/web-host'
import { nameOf } from '@renderer/features/files/paths'

const MAX_ITEMS = 20

export interface TransfersStore {
  items: RemoteTransferItem[]
  collapsed: boolean
}

export const useTransfersStore = create<TransfersStore>()(() => ({
  items: [],
  collapsed: false,
}))

let listenerRefs = 0
let stopListening: (() => void) | null = null
const projectRefreshByTransferId = new Map<string, string>()

/** Subscribes once to main/web transfer progress events. Returns an unsubscribe handle. */
export function startTransferListener(): () => void {
  listenerRefs += 1
  if (!stopListening) {
    stopListening = window.kettu.remote.onTransferEvent((item) => {
      upsertTransfer(item)
      if (item.state === 'done') {
        const projectPath = projectRefreshByTransferId.get(item.id)
        if (projectPath) {
          projectRefreshByTransferId.delete(item.id)
          void loadFiles(projectPath, { queue: true })
        }
      } else if (item.state === 'error' || item.state === 'cancelled') {
        projectRefreshByTransferId.delete(item.id)
      }
    })
  }
  return () => {
    listenerRefs = Math.max(0, listenerRefs - 1)
    if (listenerRefs === 0 && stopListening) {
      stopListening()
      stopListening = null
    }
  }
}

export function upsertTransfer(item: RemoteTransferItem): void {
  useTransfersStore.setState((state) => {
    const idx = state.items.findIndex((existing) => existing.id === item.id)
    const isNew = idx === -1
    const next = isNew
      ? [item, ...state.items].slice(0, MAX_ITEMS)
      : state.items.map((existing, i) => (i === idx ? item : existing))
    return {
      items: next,
      collapsed: isNew && item.state === 'running' ? false : state.collapsed,
    }
  })
}

export function toggleTransferTray(): void {
  useTransfersStore.setState((state) => ({ collapsed: !state.collapsed }))
}

export function dismissTransfer(id: string): void {
  useTransfersStore.setState((state) => ({
    items: state.items.filter((item) => item.id !== id),
  }))
}

export function clearCompletedTransfers(): void {
  useTransfersStore.setState((state) => ({
    items: state.items.filter((item) => item.state === 'running'),
  }))
}

export async function cancelTransfer(id: string): Promise<void> {
  try {
    await window.kettu.remote.cancelTransfer(id)
  } catch (error) {
    toast(i18n.t('files:transfer.failed', { error: errorMessage(error) }))
  }
}

/** Whether a project belongs to a remote host (Web client or Desktop paired host). */
export function canDownloadFromProject(projectPath: string): boolean {
  return isWeb || hostOfPath(projectPath) !== null
}

/** Whether Desktop can stream local files to this remote project via Data Lane. */
export function canUploadToRemoteProject(projectPath: string): boolean {
  return !isWeb && hostOfPath(projectPath) !== null
}

/** Resolves the host identifier for transfer APIs (`web` fallback in browser mode). */
export function transferHostIdOf(projectPath: string): string | null {
  const hostId = hostOfPath(projectPath)
  if (hostId !== null) return hostId
  if (isWeb) return useWebHostStore.getState().host?.id ?? 'web'
  return null
}

/** Downloads a single file from a remote project to the local computer or browser. */
export async function downloadProjectFile(
  projectPath: string,
  relativePath: string,
  suggestedName?: string,
): Promise<void> {
  const hostId = transferHostIdOf(projectPath)
  if (!hostId) return
  try {
    await window.kettu.remote.downloadFile({
      hostId,
      path: relativePath,
      projectPath: hostPath(projectPath),
      suggestedName: suggestedName ?? nameOf(relativePath),
    })
  } catch (error) {
    toast(i18n.t('files:transfer.failed', { error: errorMessage(error) }))
  }
}

/** Downloads one or more files/folders from a remote project as a streaming ZIP archive. */
export async function downloadProjectArchive(
  projectPath: string,
  relativePaths: string[],
  archiveName?: string,
): Promise<void> {
  const hostId = transferHostIdOf(projectPath)
  if (!hostId || relativePaths.length === 0) return
  const baseName =
    archiveName ??
    (relativePaths.length === 1
      ? `${nameOf(relativePaths[0]!) || 'archive'}.zip`
      : `${nameOf(hostPath(projectPath)) || 'files'}.zip`)
  try {
    await window.kettu.remote.downloadArchive({
      hostId,
      paths: relativePaths,
      projectPath: hostPath(projectPath),
      archiveName: baseName,
    })
  } catch (error) {
    toast(i18n.t('files:transfer.failed', { error: errorMessage(error) }))
  }
}

/** Picks local files on Desktop and streams them into a remote project directory. */
export async function uploadProjectFiles(
  projectPath: string,
  targetRelativeDir?: string,
): Promise<void> {
  const hostId = hostOfPath(projectPath)
  if (isWeb || !hostId) return
  try {
    const res = await window.kettu.remote.uploadFile({
      hostId,
      projectPath: hostPath(projectPath),
      ...(targetRelativeDir ? { targetDir: targetRelativeDir } : {}),
    })
    if (res) {
      for (const transferId of res.transferIds) {
        projectRefreshByTransferId.set(transferId, projectPath)
      }
    }
  } catch (error) {
    toast(i18n.t('files:transfer.failed', { error: errorMessage(error) }))
  }
}

/** Downloads an arbitrary host-wide file (absolute host path) from a remote host. */
export async function downloadHostFile(
  hostId: string,
  absolutePath: string,
  suggestedName?: string,
): Promise<void> {
  try {
    await window.kettu.remote.downloadFile({
      hostId,
      path: absolutePath,
      suggestedName: suggestedName ?? nameOf(absolutePath),
    })
  } catch (error) {
    toast(i18n.t('files:transfer.failed', { error: errorMessage(error) }))
  }
}

/** Downloads arbitrary host-wide files/directories as a live ZIP archive. */
export async function downloadHostArchive(
  hostId: string,
  absolutePaths: string[],
  archiveName?: string,
): Promise<void> {
  if (absolutePaths.length === 0) return
  const baseName =
    archiveName ??
    (absolutePaths.length === 1
      ? `${nameOf(absolutePaths[0]!) || 'archive'}.zip`
      : 'kettu-archive.zip')
  try {
    await window.kettu.remote.downloadArchive({
      hostId,
      paths: absolutePaths,
      archiveName: baseName,
    })
  } catch (error) {
    toast(i18n.t('files:transfer.failed', { error: errorMessage(error) }))
  }
}

/**
 * Picks local files on Desktop and streams them to a remote host:
 * into `targetDir` when specified, or into the host's configured File Inbox when omitted.
 */
export async function uploadHostFiles(
  hostId: string,
  targetDir?: string,
): Promise<{ transferIds: string[] } | null> {
  if (isWeb) return null
  try {
    return await window.kettu.remote.uploadFile({
      hostId,
      ...(targetDir ? { targetDir } : {}),
    })
  } catch (error) {
    toast(i18n.t('files:transfer.failed', { error: errorMessage(error) }))
    return null
  }
}
