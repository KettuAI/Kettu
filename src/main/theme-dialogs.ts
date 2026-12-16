// The desktop app's system dialogs and file manager for the themes folder, which the daemon has none
// of; the store checks and writes the files and packages.

import { lstat, mkdir, open, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { app, type BrowserWindow, dialog, shell } from 'electron'
import { safeName } from '@shared/file-name'
import {
  allowedKindsForTweakAssetCategory,
  extensionsForTweakAssetCategory,
  type ThemePackageExportOptions,
  type ThemePackageExportResult,
  type ThemeTweakAssetCategory,
  type ThemeTweakAssetResult,
} from '@shared/theme-tweaks'
import { THEME_ASSET_MAX_BYTES, themeSlug, type ThemeInstallResult } from '@shared/themes'
import { t } from './i18n'
import {
  readThemeFile,
  readThemePackageFolder,
  zipThemePackageFiles,
  type ThemeStore,
} from './themes'

const THEME_FILTER = { name: 'Theme', extensions: ['json', 'zip'] }
const JSON_FILTER = { name: 'JSON', extensions: ['json'] }
const ZIP_FILTER = { name: 'Theme Package (.zip)', extensions: ['zip'] }

async function readCappedFile(path: string, max: number): Promise<Buffer | null> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(max + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return length > max ? null : buffer.subarray(0, length)
  } finally {
    await handle.close()
  }
}

async function uniqueFolderPath(parent: string, baseSlug: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const candidate = join(parent, i === 0 ? baseSlug : `${baseSlug}-${i + 1}`)
    try {
      await lstat(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return candidate
      throw error
    }
  }
  return join(parent, `${baseSlug}-${Date.now()}`)
}

/**
 * `themes:install`: asks for a theme file (`.json` or `.zip`, plus folders on macOS), checks the
 * whole package and installs it, or names what it would replace.
 */
export async function installThemeFile(
  store: ThemeStore,
  window: BrowserWindow | null,
): Promise<ThemeInstallResult> {
  const properties: Electron.OpenDialogOptions['properties'] =
    process.platform === 'darwin'
      ? ['openFile', 'openDirectory', 'dontAddToRecent']
      : ['openFile', 'dontAddToRecent']
  const options: Electron.OpenDialogOptions = {
    title: t('dialogs.installTheme'),
    properties,
    filters: [THEME_FILTER],
  }
  const result = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options)
  const [path] = result.filePaths
  if (result.canceled || !path) return { status: 'cancelled' }
  return store.add(basename(path), await readThemeFile(path))
}

/** `themes:install-folder`: asks for a theme package folder, checks all of it, and installs it. */
export async function installThemeFolder(
  store: ThemeStore,
  window: BrowserWindow | null,
): Promise<ThemeInstallResult> {
  const options: Electron.OpenDialogOptions = {
    title: t('dialogs.installTheme'),
    properties: ['openDirectory', 'dontAddToRecent'],
  }
  const result = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options)
  const [path] = result.filePaths
  if (result.canceled || !path) return { status: 'cancelled' }
  return store.add(basename(path), await readThemePackageFolder(path))
}

/** `themes:export`: checks the file the renderer built, then saves it where the user says. */
export async function exportThemeFile(
  store: ThemeStore,
  window: BrowserWindow | null,
  text: unknown,
): Promise<string | null> {
  const name = store.exportName(text)
  const options: Electron.SaveDialogOptions = {
    title: t('dialogs.exportTheme'),
    defaultPath: join(app.getPath('downloads'), `${safeName(name, 'theme')}.json`),
    filters: [JSON_FILTER],
  }
  const result = window
    ? await dialog.showSaveDialog(window, options)
    : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return null
  await writeFile(result.filePath, text as string, 'utf8')
  return result.filePath
}

/** `themes:pick-tweak-asset`: picks a local media/font/icon/audio/code file, checks and stores it. */
export async function pickThemeTweakAsset(
  store: ThemeStore,
  window: BrowserWindow | null,
  id: unknown,
  category: ThemeTweakAssetCategory,
): Promise<ThemeTweakAssetResult> {
  const extensions = extensionsForTweakAssetCategory(category)
  const options: Electron.OpenDialogOptions = {
    title: t('dialogs.pickThemeAsset'),
    properties: ['openFile', 'dontAddToRecent'],
    filters: [{ name: t('dialogs.themeAssetFilter'), extensions }],
  }
  const result = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options)
  const [path] = result.filePaths
  if (result.canceled || !path) return { status: 'cancelled' }

  const fileName = basename(path)
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink()) {
      return {
        status: 'failed',
        file: fileName,
        error: { code: 'unsafe-path', file: fileName, line: 1 },
      }
    }
    if (!info.isFile()) return { status: 'failed', file: fileName, error: { code: 'unreadable' } }
  } catch {
    return { status: 'failed', file: fileName, error: { code: 'unreadable' } }
  }

  const maxBytes = Math.max(
    ...allowedKindsForTweakAssetCategory(category).map((kind) => THEME_ASSET_MAX_BYTES[kind]),
  )
  let bytes: Buffer | null
  try {
    bytes = await readCappedFile(path, maxBytes)
  } catch {
    return { status: 'failed', file: fileName, error: { code: 'unreadable' } }
  }
  if (!bytes) {
    return {
      status: 'failed',
      file: fileName,
      error: { code: 'file-too-large', file: fileName, line: 1 },
    }
  }
  return store.addTweakAssetBytes(id, category, fileName, bytes)
}

/**
 * `themes:export-package`: builds and validates a complete format 2 theme package merging base
 * theme + tweaks + CSS + referenced assets, then writes it as a folder or `.zip` archive.
 */
export async function exportThemePackage(
  store: ThemeStore,
  window: BrowserWindow | null,
  options: ThemePackageExportOptions,
): Promise<ThemePackageExportResult> {
  const built = await store.buildMergedPackage(options.id, options.metadata)
  if (!built.ok) return { status: 'failed', error: built.error }

  const slug = themeSlug(built.pkg.theme.name) || safeName(built.pkg.theme.name, 'theme')

  const totalBytes = built.pkg.files.reduce((sum, file) => sum + file.data.byteLength, 0)

  if (options.format === 'zip') {
    const dialogOpts: Electron.SaveDialogOptions = {
      title: t('dialogs.exportThemePackage'),
      defaultPath: join(app.getPath('downloads'), `${slug}.zip`),
      filters: [ZIP_FILTER],
    }
    const result = window
      ? await dialog.showSaveDialog(window, dialogOpts)
      : await dialog.showSaveDialog(dialogOpts)
    if (result.canceled || !result.filePath) return { status: 'cancelled' }
    const zipBytes = await zipThemePackageFiles(built.pkg.files)
    await writeFile(result.filePath, zipBytes)
    return {
      status: 'exported',
      path: result.filePath,
      fileName: basename(result.filePath),
      fileCount: built.pkg.files.length,
      bytes: zipBytes.byteLength,
    }
  }

  const dialogOpts: Electron.OpenDialogOptions = {
    title: t('dialogs.chooseThemeExportFolder'),
    defaultPath: app.getPath('downloads'),
    properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
  }
  const result = window
    ? await dialog.showOpenDialog(window, dialogOpts)
    : await dialog.showOpenDialog(dialogOpts)
  const [parent] = result.filePaths
  if (result.canceled || !parent) return { status: 'cancelled' }

  const targetDir = await uniqueFolderPath(parent, slug)
  try {
    await mkdir(targetDir, { recursive: true })
    for (const file of built.pkg.files) {
      const dest = join(targetDir, ...file.path.split('/'))
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, file.data)
    }
  } catch {
    await rm(targetDir, { recursive: true, force: true }).catch(() => {})
    return { status: 'failed', error: { code: 'unreadable' } }
  }

  return {
    status: 'exported',
    path: targetDir,
    fileName: basename(targetDir),
    fileCount: built.pkg.files.length,
    bytes: totalBytes,
  }
}

/** `themes:reveal`: selects the theme's file or package folder in the file manager. */
export function revealThemeFile(store: ThemeStore, id: unknown): void {
  shell.showItemInFolder(store.fileOf(id))
}
