// Reads the package of a plugin on this computer: a folder the user develops it in, or the copy
// the check of a .zip unpacked, which goes once it was read. Both pass the same checks.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isFolderProgram } from '@shared/plugin-native'
import type { PluginSource } from '@shared/plugins'
import { notFound } from '../errors'
import { t } from '../i18n'
import { logText } from '../localized-error'
import { renameWithRetry, type LogFn } from '../storage'
import { fingerprintOf } from './recall-hold'
import type { SkillCopies } from '../marketplace/skill-copies'
import { refusal } from './manifest'
import { folderPaths } from './native-manifest'
import {
  MANIFEST_FILE,
  PACKAGE_LIMITS,
  readPackage,
  readPackageFolder,
  type PackageFile,
  type PluginPackage,
} from './package'

/** The unpacked copies of checked archives. */
export type UnpackedArchives = Pick<SkillCopies, 'find' | 'release'>

type LocalSource = Extract<PluginSource, { kind: 'local' }>

/** Git tracks executability; the package fingerprint covers just paths and bytes. */
export async function intactPackage(
  dir: string,
  expected: readonly PackageFile[],
): Promise<boolean> {
  const files = await readPackageFolder(dir).catch(() => null)
  if (!files || fingerprintOf(files) !== fingerprintOf(expected)) return false
  if (process.platform === 'win32') return true
  const runnable = new Set(files.filter((file) => file.mode & 0o100).map((file) => file.path))
  return expected.every((file) => runnable.has(file.path) === Boolean(file.mode & 0o111))
}

/** Writes a package's files as `dir`, renamed into place only once every file is written. */
export async function writePackage(
  dir: string,
  files: readonly PackageFile[],
  removeDir: (dir: string) => Promise<void>,
  log: LogFn,
): Promise<void> {
  const partial = path.join(path.dirname(dir), `.partial-${randomUUID()}`)
  const root = path.resolve(partial)
  try {
    await mkdir(root, { recursive: true })
    for (const file of files) {
      const target = path.resolve(root, ...file.path.split('/'))
      if (!target.startsWith(root + path.sep)) {
        throw refusal(t('plugins.unsafePath', { path: file.path.slice(0, 200) }))
      }
      await mkdir(path.dirname(target), { recursive: true })
      // A bundled program keeps its run bit; nothing else of the source's modes comes along.
      await writeFile(target, file.data, { mode: file.mode & 0o111 ? 0o755 : 0o644 })
    }
    await renameWithRetry(partial, dir)
  } catch (error) {
    try {
      await removeDir(partial)
    } catch (cleanupError) {
      log(
        'warn',
        `Could not remove partial plugin folder ${path.basename(partial)}: ${logText(cleanupError)}`,
      )
    }
    throw error
  }
}

/** A package from anywhere but a folder, whose programs are files of a release. */
export function readPublished(files: readonly PackageFile[], appVersion: string): PluginPackage {
  const pkg = readPackage(files, appVersion)
  if (pkg.contents.programs?.programs.some(isFolderProgram)) {
    throw refusal(t('plugins.nativePathPublished'))
  }
  return pkg
}

export async function readLocalPackage(
  source: LocalSource,
  appVersion: string,
  unpacked?: UnpackedArchives,
): Promise<{ pkg: PluginPackage; source: LocalSource }> {
  const copy = unpacked?.find(source.path)
  if (unpacked && copy) {
    try {
      const files = await readPackageFolder(copy.folder, PACKAGE_LIMITS, true)
      const pkg = readPublished(files, appVersion)
      return { pkg, source: { kind: 'local', path: copy.from, zip: pkg.contents.name } }
    } finally {
      await unpacked.release(copy.folder)
    }
  }
  const info = await stat(source.path).catch(() => null)
  if (!info?.isDirectory()) {
    throw notFound(t('marketSkills.notFolder', { folder: source.path }))
  }
  // Its programs are no part of the package, and may be larger than one.
  const manifest = await readFile(path.join(source.path, MANIFEST_FILE), 'utf8').catch(() => '')
  const files = await readPackageFolder(source.path, PACKAGE_LIMITS, true, folderPaths(manifest))
  return { pkg: readPackage(files, appVersion), source }
}
