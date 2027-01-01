// The list of a project's files as the window keeps it, made from the host's answers.

import type { FileList } from '@shared/files'
import { buildNfcPathMap } from '@shared/reply-file-link'
import { collectKnownFolders } from '@renderer/features/files/paths'
import type { ProjectFiles } from './files'

/** The host's digest of each list read from it, which goes with that very snapshot. */
const digests = new WeakMap<ProjectFiles, string>()

export const digestOf = (files: ProjectFiles | undefined): string | undefined =>
  files && digests.get(files)

export const samePaths = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((path, i) => path === b[i])

/** The list the host sent, or the snapshot `before` it when that says the same. */
export function listFromAnswer(
  {
    digest,
    paths,
    folders = [],
    ignored = [],
    ignoredFolders = [],
    partialFolders = [],
    externalSymlinks = [],
    truncated,
  }: FileList,
  before: ProjectFiles | undefined,
): ProjectFiles {
  if (
    before &&
    !before.error &&
    before.truncated === truncated &&
    samePaths(before.paths, paths) &&
    samePaths(before.folders, folders) &&
    samePaths(before.ignored, ignored) &&
    samePaths(before.ignoredFolders, ignoredFolders) &&
    samePaths(before.partialFolders, partialFolders) &&
    samePaths(before.externalSymlinks, externalSymlinks)
  ) {
    if (digest) digests.set(before, digest)
    return before
  }
  const knownFolders = collectKnownFolders(
    paths,
    folders,
    ignored,
    ignoredFolders,
    externalSymlinks,
    partialFolders,
  )
  const normalizedKnown = buildNfcPathMap(paths)
  const normalizedIgnored = buildNfcPathMap(ignored)
  const normalizedFolders = buildNfcPathMap(knownFolders)
  const files: ProjectFiles = {
    paths,
    folders,
    ignored,
    ignoredFolders,
    partialFolders,
    externalSymlinks,
    known: new Set(paths),
    knownFolders,
    ...(normalizedKnown && { normalizedKnown }),
    ...(normalizedIgnored && { normalizedIgnored }),
    ...(normalizedFolders && { normalizedFolders }),
    truncated,
    error: null,
  }
  if (digest) digests.set(files, digest)
  return files
}

/** The list kept when a refresh failed: the snapshot itself when it failed the same way before. */
export function listAfterError(before: ProjectFiles | undefined, error: string): ProjectFiles {
  if (before && before.error === error) return before
  return {
    paths: before?.paths ?? [],
    folders: before?.folders ?? [],
    ignored: before?.ignored ?? [],
    ignoredFolders: before?.ignoredFolders ?? [],
    partialFolders: before?.partialFolders ?? [],
    externalSymlinks: before?.externalSymlinks ?? [],
    known: before?.known ?? new Set<string>(),
    knownFolders: before?.knownFolders ?? new Set<string>(),
    ...(before?.normalizedKnown && { normalizedKnown: before.normalizedKnown }),
    ...(before?.normalizedIgnored && { normalizedIgnored: before.normalizedIgnored }),
    ...(before?.normalizedFolders && { normalizedFolders: before.normalizedFolders }),
    truncated: before?.truncated ?? false,
    error,
  }
}
