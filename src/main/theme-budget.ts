// Lightweight stat-only theme package budget measurement and fingerprint cache so tweak saves
// never re-read multi-megabyte theme package media files from disk.

import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { safeThemePackagePath } from '@shared/theme-paths'
import { THEME_PACKAGE_MAX_BYTES, THEME_PACKAGE_MAX_FILES } from '@shared/themes'

const MAX_FOLDER_DEPTH = 8

export interface ThemeBudgetUsage {
  bytes: number
  files: number
}

function isOsJunk(relative: string): boolean {
  const parts = relative.split('/')
  const name = parts[parts.length - 1] ?? ''
  return name === '.DS_Store' || name === 'Thumbs.db' || parts.includes('__MACOSX')
}

/**
 * Sums file count and byte size of a theme package folder via `lstat` only, avoiding full file
 * reads on every tweak save. Returns null if the folder is unreadable or exceeds package bounds.
 */
export async function measureThemePackageBudget(root: string): Promise<ThemeBudgetUsage | null> {
  try {
    const rootInfo = await lstat(root, { bigint: true })
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return null
  } catch {
    return null
  }

  let bytes = 0
  let files = 0

  const walk = async (dir: string, prefix: string, depth: number): Promise<boolean> => {
    if (depth > MAX_FOLDER_DEPTH) return false
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (isOsJunk(relative)) continue
      if (entry.isSymbolicLink() || !safeThemePackagePath(relative)) return false
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!(await walk(full, relative, depth + 1))) return false
        continue
      }
      if (!entry.isFile()) return false
      if (files >= THEME_PACKAGE_MAX_FILES) return false
      const info = await lstat(full, { bigint: true })
      if (info.isSymbolicLink() || !info.isFile()) return false
      const size = Number(info.size)
      if (!Number.isSafeInteger(size) || size < 0 || bytes + size > THEME_PACKAGE_MAX_BYTES) {
        return false
      }
      bytes += size
      files += 1
    }
    return true
  }

  try {
    if (!(await walk(root, '', 0))) return null
    return { bytes, files }
  } catch {
    return null
  }
}

/** Caches base package budget usage per theme id, invalidated whenever the base fingerprint changes. */
export class ThemeBudgetCache {
  private readonly entries = new Map<string, { fingerprint: string; usage: ThemeBudgetUsage }>()

  async get(
    id: string,
    fingerprint: string | null,
    compute: () => Promise<ThemeBudgetUsage>,
  ): Promise<ThemeBudgetUsage> {
    if (fingerprint !== null) {
      const cached = this.entries.get(id)
      if (cached && cached.fingerprint === fingerprint) return cached.usage
    }
    const usage = await compute()
    if (fingerprint !== null) {
      this.entries.set(id, { fingerprint, usage })
    } else {
      this.entries.delete(id)
    }
    return usage
  }

  delete(id: string): void {
    this.entries.delete(id)
  }
}
