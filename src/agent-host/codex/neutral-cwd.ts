import { lstatSync, mkdirSync, mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let cachedDir: string | null = null

function isOwnedRealDirectory(dir: string): boolean {
  try {
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false
    const uid = typeof process.getuid === 'function' ? process.getuid() : null
    if (uid !== null && stat.uid !== uid) return false
    return true
  } catch {
    return false
  }
}

/**
 * Returns an empty neutral directory for spawning `codex app-server` and `codex logout`.
 *
 * Launching Codex from `os.homedir()` causes an isolated `CODEX_HOME` instance to treat
 * `<homedir>/.codex/config.toml` as project-local config (emitting untrusted-project warnings or
 * leaking config from a separate Codex installation). Keeping the process cwd in a neutral empty
 * folder ensures each thread loads project config strictly from its own workspace `cwd`.
 */
export function neutralCodexCwd(baseTempDir: string = os.tmpdir()): string {
  if (cachedDir && isOwnedRealDirectory(cachedDir)) return cachedDir
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  const folderName = uid !== null ? `kettu-codex-cwd-${uid}` : 'kettu-codex-cwd'
  const preferred = path.join(baseTempDir, folderName)
  try {
    mkdirSync(preferred, { recursive: true, mode: 0o700 })
    if (isOwnedRealDirectory(preferred)) {
      cachedDir = preferred
      return preferred
    }
    const unique = mkdtempSync(path.join(baseTempDir, `${folderName}-`))
    cachedDir = unique
    return unique
  } catch {
    try {
      const unique = mkdtempSync(path.join(baseTempDir, `${folderName}-`))
      cachedDir = unique
      return unique
    } catch {
      return baseTempDir || os.homedir()
    }
  }
}

/** Resets the cached neutral directory path (for tests). */
export function resetNeutralCodexCwdCache(): void {
  cachedDir = null
}
