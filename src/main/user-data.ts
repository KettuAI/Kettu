import { join, resolve } from 'node:path'
import type { App } from 'electron'

/** The folder beside the installed app's own that unpackaged runs use. */
export const DEV_DATA_FOLDER = 'Kettu Dev'

/**
 * `app.getPath('appData')`, and on Windows where the folder usually is when Electron cannot name
 * it, as with damaged shell folder entries. The app's data then goes to its usual folder there,
 * unless `--user-data-dir` gave it another.
 */
export function appDataPath(
  app: Pick<App, 'getPath' | 'setPath' | 'getName'>,
  switchValue: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  try {
    return app.getPath('appData')
  } catch (error) {
    const profile = env['USERPROFILE']?.trim()
    const folder = env['APPDATA']?.trim() || (profile && join(profile, 'AppData', 'Roaming'))
    if (platform !== 'win32' || !folder) throw error
    app.setPath('appData', folder)
    if (!switchValue.trim()) app.setPath('userData', join(folder, app.getName()))
    return folder
  }
}

export interface UserDataInput {
  isPackaged: boolean
  /** The value of Electron's `--user-data-dir` switch; empty when it has none. */
  switchValue: string
  /** `app.getPath('appData')`. */
  appData: string
  /** The value of `KETTU_USER_DATA`, if set. */
  override: string | undefined
  /** Where a relative `override` is resolved from. */
  cwd: string
}

/**
 * The data folder an unpackaged run must switch to, or null to keep Electron's default. The
 * switch always wins, and a packaged build ignores the variable, so that nothing inherited from a
 * shell can move an installed app's data. A switch without a value, as in `--user-data-dir /tmp/x`
 * or `--user-data-dir=` from an unset variable, is ignored by Electron and so does not count.
 */
export function devUserDataPath(input: UserDataInput): string | null {
  if (input.isPackaged || input.switchValue.trim()) return null
  const override = input.override?.trim()
  return override ? resolve(input.cwd, override) : join(input.appData, DEV_DATA_FOLDER)
}
