// Which files and texts of a skill the user wrote may sync between computers.

import type { Dirent, Stats } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { HostSyncCustomSkillFile } from '@shared/config-sync-bridge'
import { isIgnoredSkillEntry } from './ignored-entries'
import { SKILL_FILE } from './skill-catalog'

const MAX_PATH = 512
/** Max size of a single plain-text file in a synced custom skill (aligned with provider.ts: 128 KB). */
export const SYNC_CUSTOM_SKILL_MAX_FILE_BYTES = 128 * 1024
/** Max total size of all plain-text files in a synced custom skill (aligned with provider.ts: 512 KB). */
export const SYNC_CUSTOM_SKILL_MAX_TOTAL_BYTES = 512 * 1024

export interface CustomSkillSyncFsOps {
  lstat?: (
    targetPath: string,
  ) => Promise<Pick<Stats, 'isSymbolicLink' | 'isDirectory' | 'isFile' | 'size'>>
  readdir?: (
    dirPath: string,
    options: { withFileTypes: true },
  ) => Promise<Array<Pick<Dirent, 'name' | 'isDirectory' | 'isFile' | 'isSymbolicLink'>>>
  readFile?: (filePath: string) => Promise<Buffer>
}

const SYNC_BINARY_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.wasm',
  '.node',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.7z',
  '.rar',
  '.dmg',
  '.pkg',
  '.msi',
  '.app',
  '.elf',
  '.class',
  '.jar',
  '.pyc',
  '.o',
  '.a',
  '.lib',
])

/** Whether a synced skill file stays in its folder: relative, no `..`, drive or control characters. */
export function validateSyncSkillRelativePath(rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > MAX_PATH) return null
  // eslint-disable-next-line no-control-regex
  if (rawPath.includes('\0') || rawPath.includes('\\') || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    return null
  }
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) return null
  const segments = rawPath.split('/')
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return null
  return segments.join('/')
}

/** Whether a file is binary, by its extension or its bytes. */
export function isSyncBinaryFile(relativePath: string, bytes: Buffer): boolean {
  const lower = relativePath.toLowerCase()
  const dot = lower.lastIndexOf('.')
  if (dot >= 0 && SYNC_BINARY_EXTENSIONS.has(lower.slice(dot))) return true
  return bytes.includes(0)
}

/** A description as the settings keep it: one line without control characters, 1 to 1024 long. */
export function cleanSyncedSkillDescription(raw: string, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return (cleaned || fallback).slice(0, 1024)
}

function ignoreNotFound<T>(fallback: T): (error: unknown) => T {
  return (error: unknown) => {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return fallback
    throw error
  }
}

/**
 * Recursively reads plain-text files from a local custom skill directory for sync.
 * Returns null when the folder is missing (ENOENT), a symlink/non-directory, or lacks SKILL.md.
 * Propagates non-ENOENT stat/read errors (EACCES/EPERM/EBUSY/etc.) so callers never export an
 * incomplete file list that would delete intact files on peers.
 */
export async function readCustomSkillFilesForSync(
  dir: string,
  fsOps?: CustomSkillSyncFsOps,
): Promise<HostSyncCustomSkillFile[] | null> {
  const statEntry = fsOps?.lstat ?? lstat
  const readDir = fsOps?.readdir ?? readdir
  const readEntry = fsOps?.readFile ?? readFile

  const rootInfo = await statEntry(dir).catch(ignoreNotFound(null))
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return null

  const files: HostSyncCustomSkillFile[] = []
  let totalBytes = 0
  const walk = async (currentDir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > 16) return
    const entries = await readDir(currentDir, { withFileTypes: true }).catch(ignoreNotFound([]))
    for (const entry of entries) {
      if (isIgnoredSkillEntry(entry)) continue
      const full = path.join(currentDir, entry.name)
      const info = await statEntry(full).catch(ignoreNotFound(null))
      // Never follow symlinks (neither directory nor file links).
      if (!info || info.isSymbolicLink()) continue
      const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (info.isDirectory()) {
        await walk(full, relativePath, depth + 1)
        continue
      }
      if (!info.isFile()) continue
      if (info.size > SYNC_CUSTOM_SKILL_MAX_FILE_BYTES) continue
      const safeRel = validateSyncSkillRelativePath(relativePath)
      if (!safeRel) continue
      const buf = await readEntry(full).catch(ignoreNotFound(null))
      if (!buf || isSyncBinaryFile(safeRel, buf)) continue
      if (totalBytes + buf.byteLength > SYNC_CUSTOM_SKILL_MAX_TOTAL_BYTES) continue
      totalBytes += buf.byteLength
      files.push({
        relativePath: safeRel,
        content: buf.toString('utf8'),
      })
    }
  }

  await walk(dir, '', 0)
  if (files.length === 0 || !files.some((file) => file.relativePath === SKILL_FILE)) return null
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  return files
}
