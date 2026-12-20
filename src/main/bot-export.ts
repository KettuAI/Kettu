// Export a Bot before it is deleted or save a copy of one of its local workspace files:
// main validates paths against the Bot's workspace boundary and saves where the user chooses.

import { realpath, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { app, type BrowserWindow, dialog } from 'electron'
import { BOT_EXPORT_MAX_BYTES } from '@shared/bots'
import { safeName } from '@shared/file-name'
import type { Platform } from '@shared/platform'
import { BOT_ID_RE } from '../agent-host/bots/storage'
import { isAbsolutePath, isInside } from '../agent-host/paths'
import { copyExportFileAtomic, writeExportFileAtomic } from './export-write'
import { t } from './i18n'

const MAX_NAME_CHARS = 1000
const MAX_REL_PATH_CHARS = 4096

function currentPlatform(): Platform {
  if (process.platform === 'win32') return 'win32'
  if (process.platform === 'darwin') return 'darwin'
  return 'linux'
}

/**
 * Resolves a workspace-relative path for a local Bot to its verified real path inside
 * `<userData>/bots/<botId>/workspace`, rejecting invalid Bot IDs, traversal, symlinks escaping
 * the workspace, and non-regular files.
 */
export async function resolveLocalBotWorkspaceFile(
  userDataPath: string,
  botId: unknown,
  relPath: unknown,
  platform: Platform = currentPlatform(),
): Promise<{ targetReal: string; fileName: string }> {
  if (typeof botId !== 'string' || !BOT_ID_RE.test(botId)) {
    throw new Error('Invalid botId')
  }
  if (
    typeof relPath !== 'string' ||
    relPath.length === 0 ||
    relPath.length > MAX_REL_PATH_CHARS ||
    relPath.includes('\0')
  ) {
    throw new Error('Invalid workspace file path')
  }
  if (isAbsolutePath(relPath, platform) || relPath.startsWith('/') || relPath.startsWith('\\')) {
    throw new Error('Workspace file path must be relative')
  }
  const segments: string[] = []
  for (const segment of relPath.split(/[\\/]+/)) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') throw new Error('Workspace file path must not contain ".."')
    segments.push(segment)
  }
  if (segments.length === 0) throw new Error('Workspace file path must refer to a file')

  const rootDir = join(userDataPath, 'bots', botId, 'workspace')
  const rootReal = await realpath(rootDir)
  const candidate = resolve(rootReal, ...segments)
  if (!isInside(candidate, rootReal, platform)) {
    throw new Error('Path escapes Bot workspace')
  }
  const targetReal = await realpath(candidate)
  if (!isInside(targetReal, rootReal, platform)) {
    throw new Error('Path escapes Bot workspace via symlink')
  }
  const info = await stat(targetReal)
  if (!info.isFile()) throw new Error('Workspace path is not a file')
  return { targetReal, fileName: basename(targetReal) }
}

/** Asks where to save a copy of a local Bot's workspace file; returns false when cancelled. */
export async function saveBotWorkspaceFile(
  window: BrowserWindow | null,
  botId: unknown,
  relPath: unknown,
  userDataPath: string = app.getPath('userData'),
): Promise<boolean> {
  const { targetReal, fileName } = await resolveLocalBotWorkspaceFile(userDataPath, botId, relPath)
  const options: Electron.SaveDialogOptions = {
    defaultPath: join(app.getPath('downloads'), safeName(fileName, 'file')),
  }
  const result = window
    ? await dialog.showSaveDialog(window, options)
    : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return false
  await copyExportFileAtomic(targetReal, result.filePath)
  return true
}

/** Asks where to save a Bot's export; returns the written path, or false when cancelled. */
export async function exportBotFile(
  window: BrowserWindow | null,
  name: unknown,
  zip: unknown,
): Promise<string | false> {
  if (typeof name !== 'string' || name.length > MAX_NAME_CHARS) {
    throw new Error(`An export name must be a string of at most ${MAX_NAME_CHARS} characters`)
  }
  const bytes =
    zip instanceof ArrayBuffer ? new Uint8Array(zip) : zip instanceof Uint8Array ? zip : null
  // The host's budget covers the files it reads, not the chats, so leave room for them.
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > BOT_EXPORT_MAX_BYTES * 2) {
    throw new Error('A Bot export must be bytes, not empty and within the export limit')
  }
  const stem = safeName(name.replace(/\.zip$/i, ''), 'bot')
  const options: Electron.SaveDialogOptions = {
    title: t('dialogs.exportBot'),
    defaultPath: join(app.getPath('downloads'), `${stem}.zip`),
    filters: [{ name: 'ZIP', extensions: ['zip'] }],
  }
  const result = window
    ? await dialog.showSaveDialog(window, options)
    : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return false
  await writeExportFileAtomic(result.filePath, bytes)
  return result.filePath
}
