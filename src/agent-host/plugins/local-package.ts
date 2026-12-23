// Reads the package of a plugin on this computer: a folder the user develops it in, or the copy
// the check of a .zip unpacked, which goes once it was read. Both pass the same checks.

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { isFolderProgram } from '@shared/plugin-native'
import type { PluginSource } from '@shared/plugins'
import { notFound } from '../errors'
import { t } from '../i18n'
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
