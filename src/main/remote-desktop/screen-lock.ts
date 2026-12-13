// Cross-platform OS screen lock helper invoked when `remoteDesktop.autoLockOnDisconnect` is enabled.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type ScreenLocker = () => Promise<boolean> | boolean

const MACOS_CG_SESSION =
  '/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession'

/** Locks the local operating system screen; never throws on unsupported or headless environments. */
export async function lockHostScreen(
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform === 'darwin') {
    try {
      await execFileAsync(MACOS_CG_SESSION, ['-suspend'], { timeout: 5_000 })
      return true
    } catch {
      try {
        await execFileAsync('/usr/bin/pmset', ['displaysleepnow'], { timeout: 5_000 })
        return true
      } catch {
        return false
      }
    }
  }
  if (platform === 'win32') {
    try {
      await execFileAsync('rundll32.exe', ['user32.dll,LockWorkStation'], { timeout: 5_000 })
      return true
    } catch {
      return false
    }
  }
  if (platform === 'linux') {
    try {
      await execFileAsync('loginctl', ['lock-session'], { timeout: 5_000 })
      return true
    } catch {
      return false
    }
  }
  return false
}
