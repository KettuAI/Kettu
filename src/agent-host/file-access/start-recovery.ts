// What can fix an agent start macOS blocked: a restart of Kettu when its file access went stale, or
// the privacy settings when access was never granted.

import { readlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  classifyProtectedPath,
  extractEpermPaths,
  normalizeFileAccessPath,
  type FileAccessStatus,
  type StartAccessRecovery,
} from '@shared/file-access'

const MAX_LINKS = 40

export interface StartRecoveryDeps {
  platform?: NodeJS.Platform
  homeDir?: string
  readlink?: (path: string) => Promise<string>
  /** Full Disk Access as a fresh child process sees it now. */
  status: () => Promise<FileAccessStatus>
  /** Whether Full Disk Access worked earlier in this run. */
  grantedBefore: () => boolean
}

/**
 * Whether a path is in a place macOS protects, itself or through a symbolic link on the way. Links
 * are read one by one, so the protected place itself is never touched.
 */
async function reachesProtectedPath(
  rawPath: string,
  homeDir: string,
  readLink: (path: string) => Promise<string>,
): Promise<boolean> {
  let current = normalizeFileAccessPath(rawPath, homeDir)
  for (let links = 0; links <= MAX_LINKS; links++) {
    if (classifyProtectedPath(current, homeDir)) return true
    const segments = current.split('/').filter(Boolean)
    let followed: string | null = null
    for (let count = 1; count <= segments.length; count++) {
      const link = `/${segments.slice(0, count).join('/')}`
      const target = await readLink(link).catch(() => null)
      if (target === null) continue
      followed = path.posix.resolve(path.posix.dirname(link), target, ...segments.slice(count))
      break
    }
    if (followed === null) return false
    current = followed
  }
  return false
}

export async function startAccessRecovery(
  error: string,
  deps: StartRecoveryDeps,
): Promise<StartAccessRecovery | null> {
  if ((deps.platform ?? process.platform) !== 'darwin') return null
  const homeDir = deps.homeDir ?? homedir()
  const readLink = deps.readlink ?? ((link: string) => readlink(link))
  let blocked = false
  for (const candidate of extractEpermPaths(error)) {
    blocked = await reachesProtectedPath(candidate, homeDir, readLink)
    if (blocked) break
  }
  if (!blocked) return null
  // Once access is stale, a fresh child of this process may be refused as well, so having had it
  // earlier in this run counts as much as the answer now.
  const grantedBefore = deps.grantedBefore()
  const status = await deps.status()
  if (status === 'granted' || grantedBefore) return 'restart'
  return status === 'denied' ? 'settings' : null
}
