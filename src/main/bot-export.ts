// Export a Bot before it is deleted: its host builds the zip, and main saves it where the user
// chooses.

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app, type BrowserWindow, dialog } from 'electron'
import { BOT_EXPORT_MAX_BYTES } from '@shared/bots'
import { safeName } from '@shared/file-name'
import { t } from './i18n'

const MAX_NAME_CHARS = 1000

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
  await writeFile(result.filePath, bytes)
  return result.filePath
}
