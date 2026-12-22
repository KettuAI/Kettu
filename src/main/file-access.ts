// Main-process support for macOS file access permissions: Full Disk Access System Settings link,
// native Kettu.app bundle drag into System Settings, single-file open panel copy into session
// attachment storage, and fresh-child Full Disk Access probing.

import { access } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  nativeImage,
  shell,
  type OpenDialogOptions,
  type WebContents,
} from 'electron'
import type {
  FileAccessCopiedFile,
  FileAccessStatus,
  StartAccessRecovery,
} from '@shared/file-access'
import {
  copyFileToSessionAttachments,
  copyProtectedFileToDir,
} from '../agent-host/file-access/copy'
import { probeFullDiskAccess } from '../agent-host/file-access/probe'
import { startAccessRecovery } from '../agent-host/file-access/start-recovery'
import { normalizeMacAppPath } from './computer-use'
import { t } from './i18n'

export const FULL_DISK_ACCESS_PANE =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'

/** Opens macOS System Settings directly at Privacy & Security › Full Disk Access. */
export async function openFullDiskAccessSettings(): Promise<void> {
  if (process.platform !== 'darwin') return
  await shell.openExternal(FULL_DISK_ACCESS_PANE)
}

/** Whether a probe found Full Disk Access on earlier in this run. */
let grantedThisRun = false

/** Probes macOS Full Disk Access from a freshly spawned child process. */
export async function fullDiskAccessStatus(): Promise<FileAccessStatus> {
  const status = await probeFullDiskAccess()
  if (status === 'granted') grantedThisRun = true
  return status
}

/** What fixes an agent start that failed with `error`; null when macOS privacy did not block it. */
export function recoveryForFailedStart(error: string): Promise<StartAccessRecovery | null> {
  return startAccessRecovery(error, {
    status: fullDiskAccessStatus,
    grantedBefore: () => grantedThisRun,
  })
}

/** Resolves the outermost `.app` bundle path for this running Kettu process on macOS. */
export function kettuAppBundlePath(): string | null {
  if (process.platform !== 'darwin') return null
  const normalized = normalizeMacAppPath(process.execPath)
  return normalized.toLowerCase().endsWith('.app') ? normalized : null
}

function loadDragIcon(): Electron.NativeImage {
  const iconDir = app.isPackaged
    ? join(process.resourcesPath, 'app-icons')
    : join(app.getAppPath(), 'resources', 'app-icons')
  const file = join(iconDir, 'kettu.png')
  const image = nativeImage.createFromPath(file)
  if (!image.isEmpty()) {
    return image.resize({ width: 32, height: 32, quality: 'best' })
  }
  return nativeImage.createEmpty()
}

/**
 * Starts a native OS file drag carrying Kettu's `.app` bundle so the user can drop it directly
 * into macOS System Settings › Full Disk Access when Kettu is not yet in the list.
 */
export async function startKettuAppDrag(sender: WebContents): Promise<boolean> {
  if (process.platform !== 'darwin' || sender.isDestroyed()) return false
  const bundlePath = kettuAppBundlePath()
  if (!bundlePath) return false
  const exists = await access(bundlePath).then(
    () => true,
    () => false,
  )
  if (!exists || sender.isDestroyed()) return false
  let icon = loadDragIcon()
  if (icon.isEmpty()) {
    icon = await app
      .getFileIcon(bundlePath, { size: 'normal' })
      .catch(() => nativeImage.createEmpty())
  }
  if (sender.isDestroyed()) return false
  sender.startDrag({ file: bundlePath, icon })
  return true
}

function activeWindow(): BrowserWindow | null {
  return (
    BrowserWindow.getFocusedWindow() ??
    BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.isVisible()) ??
    BrowserWindow.getAllWindows().find((win) => !win.isDestroyed()) ??
    null
  )
}

async function resolveDefaultPath(targetPath: string): Promise<string> {
  if (!targetPath) return app.getPath('home')
  // Pass the target path itself when reachable or when its parent folder exists so macOS opens at
  // the folder with the file selected. Fall back to walking up until an existing folder is found.
  const reachable = await access(targetPath).then(
    () => true,
    () => false,
  )
  if (reachable) return targetPath
  let current = dirname(targetPath)
  for (let i = 0; i < 6 && current && current !== '/'; i++) {
    const ok = await access(current).then(
      () => true,
      () => false,
    )
    if (ok) return targetPath
    current = dirname(current)
  }
  return targetPath
}

export interface PickAndCopyResult {
  copied?: FileAccessCopiedFile
  cancelled?: boolean
  error?: string
}

/**
 * Shows the native single-file open panel at `defaultPath` and copies the user's chosen file into
 * the session's attachment storage directory while enforcing the attachment size limit.
 */
export async function pickAndCopyFile(options: {
  sessionId: string
  defaultPath: string
  userDataPath: string
  window?: BrowserWindow | null
}): Promise<PickAndCopyResult> {
  if (process.platform !== 'darwin') {
    return { error: 'Only available on macOS.' }
  }
  const win = options.window ?? activeWindow()
  const resolvedDefault = await resolveDefaultPath(options.defaultPath)
  const dialogOptions: OpenDialogOptions = {
    title: t('fileAccess.openTitle'),
    message: t('fileAccess.openTitle'),
    buttonLabel: t('fileAccess.openButton'),
    defaultPath: resolvedDefault,
    properties: ['openFile'],
  }
  const result = win
    ? await dialog.showOpenDialog(win, dialogOptions)
    : await dialog.showOpenDialog(dialogOptions)
  if (result.canceled || result.filePaths.length === 0) {
    return { cancelled: true }
  }
  const pickedPath = result.filePaths[0]!
  try {
    const copied = await copyFileToSessionAttachments({
      sourcePath: pickedPath,
      userDataPath: options.userDataPath,
      sessionId: options.sessionId,
    })
    return { copied }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** Copies a protected path-only attachment in main so agents can read it without EPERM. */
export async function copyProtectedAttachmentInMain(
  sourcePath: string,
  destDir: string,
): Promise<{ copiedPath: string | null; error?: string }> {
  try {
    const result = await copyProtectedFileToDir({ sourcePath, destDir })
    return { copiedPath: result.copiedPath }
  } catch (error) {
    return { copiedPath: null, error: error instanceof Error ? error.message : String(error) }
  }
}
