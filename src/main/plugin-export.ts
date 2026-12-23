// A file a plugin made of what the user exports in its format: the user says where it goes, and a
// name that would run as a program is never offered.

import { join } from 'node:path'
import { app, type BrowserWindow, dialog } from 'electron'
import { safeName } from '@shared/file-name'
import { isBlockedExecutablePath } from './executable-path'
import { writeExportFileAtomic } from './export-write'
import { t } from './i18n'

const MAX_NAME_CHARS = 200
const MAX_BYTES = 256 * 1024 * 1024

/** The path written, or false when the user cancelled. */
export async function exportPluginFile(
  window: BrowserWindow | null,
  name: unknown,
  content: unknown,
): Promise<string | false> {
  if (typeof name !== 'string' || name.length > MAX_NAME_CHARS) {
    throw new Error(`An export name must be a string of at most ${MAX_NAME_CHARS} characters`)
  }
  if (!(content instanceof ArrayBuffer) || content.byteLength > MAX_BYTES) {
    throw new Error('A plugin’s export must be bytes within the export limit')
  }
  const file = safeName(name, 'export.txt')
  const runs = (['win32', 'darwin', 'linux'] as const).some((platform) =>
    isBlockedExecutablePath(file, platform, {}),
  )
  if (runs) throw new Error(t('dialogs.exportRuns', { name: file }))
  const options: Electron.SaveDialogOptions = {
    title: t('dialogs.exportPlugin'),
    defaultPath: join(app.getPath('downloads'), file),
  }
  const result = window
    ? await dialog.showSaveDialog(window, options)
    : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return false
  await writeExportFileAtomic(result.filePath, new Uint8Array(content))
  return result.filePath
}
