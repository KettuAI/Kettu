// Fetches and validates a card for replies from a GitHub repository or folder URL.

import path from 'node:path'
import {
  CARD_LIMITS,
  CARD_MANIFEST,
  validateCardFiles,
  type CardFileEntry,
  type CardManifest,
} from '@shared/market-cards'
import {
  downloadTarball,
  folderFiles,
  githubOriginUrl,
  githubSource,
  readTarball,
  tarballUrl,
  type TarLimits,
} from '../marketplace/tarball'
import { hostFetch } from '../network'

const CARD_TAR_LIMITS: TarLimits = {
  downloadBytes: 30 * 1024 * 1024,
  unpackedBytes: 60 * 1024 * 1024,
  timeoutMs: 30_000,
}

const JUNK = new Set(['.ds_store', 'thumbs.db'])

export interface ExtractedGithubCard {
  files: CardFileEntry[]
  manifest: CardManifest
  url: string
}

/** Downloads a GitHub card folder, enforces card limits and symlink rules, and validates it. */
export async function extractGithubCardFiles(
  url: string,
  fetcher: typeof fetch = hostFetch,
): Promise<ExtractedGithubCard> {
  const source = githubSource(url)
  if (!source) {
    throw new Error('Enter a valid GitHub repository URL.')
  }
  const gz = await downloadTarball(tarballUrl(source), CARD_TAR_LIMITS, fetcher)
  const tarball = await readTarball(gz, CARD_TAR_LIMITS)

  let targetFolder = source.path
  const prefix = targetFolder === '' ? '' : `${targetFolder}/`
  const hasDirect = tarball.files.some((file) => file.path === `${prefix}${CARD_MANIFEST}`)
  if (!hasDirect) {
    const dirs = [
      ...new Set(
        tarball.files
          .filter(
            (file) =>
              (file.path === CARD_MANIFEST || file.path.endsWith(`/${CARD_MANIFEST}`)) &&
              (prefix === '' || file.path.startsWith(prefix)),
          )
          .map((file) =>
            file.path === CARD_MANIFEST ? '' : file.path.slice(0, -(CARD_MANIFEST.length + 1)),
          ),
      ),
    ]
    if (dirs.length === 1) {
      targetFolder = dirs[0]!
    } else if (dirs.length > 1) {
      throw new Error(
        `This repository contains ${dirs.length} cards (${dirs.slice(0, 5).join(', ')}). ` +
          'Give a GitHub URL pointing to one card folder.',
      )
    } else {
      throw new Error(`No ${CARD_MANIFEST} found at this GitHub address.`)
    }
  }

  const cleanTarball = {
    ...tarball,
    files: tarball.files.filter((file) => !JUNK.has(path.posix.basename(file.path).toLowerCase())),
  }
  const rawFiles = folderFiles(cleanTarball, targetFolder, {
    files: CARD_LIMITS.files,
    bytes: CARD_LIMITS.bytes,
  })

  const files: CardFileEntry[] = rawFiles.map((file) => ({
    path: file.path,
    bytes: new Uint8Array(file.data),
  }))
  const checked = validateCardFiles(files)
  if (!checked.ok) {
    const detail = checked.problems.map((p) => `${p.path}: ${p.message}`).join('; ')
    throw new Error(`Card validation failed: ${detail}`)
  }

  return {
    files,
    manifest: checked.manifest,
    url: githubOriginUrl(source, targetFolder),
  }
}
