// Millisecond-level directory existence check for external coding workbenches (Orca, T3 Code, Paseo).
// Strictly NEVER opens external SQLite databases, reads files, or spawns the migrator during
// startup, onboarding display, or Settings › Import & Migration passive display.

import { stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  MIGRATION_SOURCE_IDS,
  MIGRATION_SOURCE_LABELS,
  type DetectedSource,
  type MigrationSourceId,
} from '@shared/migration-contract'
import type { Platform } from '@shared/platform'

export interface DetectWorkbenchesOptions {
  homeDir?: string
  platform?: Platform
  env?: NodeJS.ProcessEnv
  /** Optional stat override for deterministic unit tests. */
  isDirectory?: (dirPath: string) => Promise<boolean>
}

async function defaultIsDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Returns the well-known default directories inspected for a given external workbench.
 * Matches `KettuAI/migrate` default paths across macOS, Windows, and Linux.
 */
export function defaultWorkbenchPaths(
  source: MigrationSourceId,
  homeDir: string,
  platform: Platform,
  env: NodeJS.ProcessEnv,
): string[] {
  const p = platform === 'win32' ? path.win32 : path.posix
  if (source === 'orca') {
    let appDataDir: string
    if (platform === 'darwin') {
      appDataDir = p.join(homeDir, 'Library', 'Application Support', 'orca')
    } else if (platform === 'win32') {
      const appData = env.APPDATA || p.join(homeDir, 'AppData', 'Roaming')
      appDataDir = p.join(appData, 'orca')
    } else {
      const xdg = env.XDG_CONFIG_HOME || p.join(homeDir, '.config')
      appDataDir = p.join(xdg, 'orca')
    }
    return [appDataDir, p.join(homeDir, '.orca', 'bots'), p.join(homeDir, 'orca', 'workspaces')]
  }
  if (source === 't3') {
    const rootDir = p.join(homeDir, '.t3')
    return [p.join(rootDir, 'userdata'), p.join(rootDir, 'worktrees')]
  }
  const rootDir = p.join(homeDir, '.paseo')
  return [p.join(rootDir, 'projects'), p.join(rootDir, 'agents')]
}

/**
 * Performs fast parallel directory existence checks (`stat`) for Orca, T3 Code, and Paseo.
 * Never opens databases, reads config contents, or executes child processes.
 */
export async function detectExternalWorkbenches(
  options: DetectWorkbenchesOptions = {},
): Promise<DetectedSource[]> {
  const homeDir = options.homeDir ?? os.homedir()
  const platform = options.platform ?? (process.platform as Platform)
  const env = options.env ?? process.env
  const checkDir = options.isDirectory ?? defaultIsDirectory

  return Promise.all(
    MIGRATION_SOURCE_IDS.map(async (source): Promise<DetectedSource> => {
      const inspectedPaths = defaultWorkbenchPaths(source, homeDir, platform, env)
      const existsFlags = await Promise.all(inspectedPaths.map((dir) => checkDir(dir)))
      const foundPaths = inspectedPaths.filter((_, idx) => existsFlags[idx])
      return {
        source,
        label: MIGRATION_SOURCE_LABELS[source],
        detected: foundPaths.length > 0,
        inspectedPaths,
        foundPaths,
      }
    }),
  )
}
