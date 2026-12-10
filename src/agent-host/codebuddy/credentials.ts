// Codebuddy Code CLI local credential file lookup and targeted cleanup.
//
// `@tencent-ai/codebuddy-code` stores browser/WeChat/iOA/enterprise sign-in credentials under
// `<sharedDataPath>/auth/Tencent-Cloud.coding-copilot.info` (or `CODEBUDDY_AUTH_FILE_PATH` when
// set to an absolute path), beside unrelated files such as WorkBuddy Desktop's own `.info`.
// Cleanup only unlinks the exact CLI auth file and its `.logged-out` marker, never its parent
// directory or sibling files.

import { lstat, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { getEnv, type Env } from '../find-command'

/** Environment variable that overrides Codebuddy Code's local credential file path. */
export const CODEBUDDY_AUTH_FILE_ENV = 'CODEBUDDY_AUTH_FILE_PATH'

const EXTENSION_DATA_DIR = 'CodeBuddyExtension'
const DEFAULT_AUTH_FILENAME = 'Tencent-Cloud.coding-copilot.info'

function pathMod(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function readAuthFileOverride(env: Env, platform: Platform): string | null {
  const raw = getEnv(env, CODEBUDDY_AUTH_FILE_ENV, platform)?.trim()
  if (!raw) return null
  const unquoted = raw.replace(/^"(.*)"$/, '$1').trim()
  const p = pathMod(platform)
  return unquoted && p.isAbsolute(unquoted) ? p.normalize(unquoted) : null
}

/** Resolves the exact local auth file path used by Codebuddy Code CLI on this platform. */
export function codebuddyCredentialFile(env: Env, home: string, platform: Platform): string {
  const override = readAuthFileOverride(env, platform)
  if (override) return override
  const p = pathMod(platform)
  const base =
    platform === 'darwin'
      ? p.join(home, 'Library', 'Application Support', EXTENSION_DATA_DIR)
      : platform === 'win32'
        ? p.join(home, 'AppData', 'Local', EXTENSION_DATA_DIR)
        : p.join(home, '.local', 'share', EXTENSION_DATA_DIR)
  return p.join(base, 'Data', 'Public', 'auth', DEFAULT_AUTH_FILENAME)
}

/** Companion logout marker written next to the Codebuddy Code auth file. */
export function codebuddyLogoutMarkerFile(authFile: string): string {
  return `${authFile}.logged-out`
}

async function unlinkIfFile(file: string): Promise<boolean> {
  let info
  try {
    info = await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  if (info.isDirectory()) return false
  try {
    await unlink(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Removes only Codebuddy Code CLI's local credential file and its `.logged-out` marker.
 * Safe and idempotent: ignores missing files, never removes directories, and never touches
 * sibling credential files (e.g. `workbuddy-desktop.info`).
 */
export async function clearCodebuddyLocalCredentials(input: {
  env: Env
  home: string
  platform: Platform
}): Promise<{ file: string; removed: string[] }> {
  const file = codebuddyCredentialFile(input.env, input.home, input.platform)
  const marker = codebuddyLogoutMarkerFile(file)
  const removed: string[] = []
  for (const target of [file, marker]) {
    if (await unlinkIfFile(target)) removed.push(target)
  }
  return { file, removed }
}
