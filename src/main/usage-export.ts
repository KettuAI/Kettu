// Export usage: the renderer serializes CSV or JSON from the active filters, and main saves it
// where the user chooses.

import { join } from 'node:path'
import { app, type BrowserWindow, dialog } from 'electron'
import { safeName } from '@shared/file-name'
import { writeExportFileAtomic } from './export-write'
import { t } from './i18n'

const MAX_NAME_CHARS = 1000
// Far beyond any usage export, to refuse a runaway string before it reaches the disk.
const MAX_EXPORT_CHARS = 64 * 1024 * 1024

export type UsageExportFormat = 'csv' | 'json'

/** Asks where to save a usage report; returns the written path, or false when cancelled. */
export async function exportUsageFile(
  window: BrowserWindow | null,
  name: unknown,
  format: unknown,
  content: unknown,
): Promise<string | false> {
  if (typeof name !== 'string' || name.length > MAX_NAME_CHARS) {
    throw new Error(`An export name must be a string of at most ${MAX_NAME_CHARS} characters`)
  }
  if (format !== 'csv' && format !== 'json') {
    throw new Error('format must be csv or json')
  }
  if (typeof content !== 'string' || content.length > MAX_EXPORT_CHARS) {
    throw new Error('Usage export content must be a string within the export limit')
  }
  const filters =
    format === 'csv'
      ? [{ name: 'CSV', extensions: ['csv'] }]
      : [{ name: 'JSON', extensions: ['json'] }]
  const options: Electron.SaveDialogOptions = {
    title: t('dialogs.exportUsage'),
    defaultPath: join(app.getPath('downloads'), `${safeName(name, 'usage')}.${format}`),
    filters,
  }
  const result = window
    ? await dialog.showSaveDialog(window, options)
    : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return false
  await writeExportFileAtomic(result.filePath, content)
  return result.filePath
}
