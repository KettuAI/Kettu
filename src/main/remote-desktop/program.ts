// The program that captures the screen and sends input for Remote Desktop. It ships in the app's
// resources and runs as a process of its own, only while Remote Desktop is on. macOS counts it as
// Kettu itself, so the screen recording and accessibility permissions are Kettu's.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'

/** Runs another build of the program, for working on it. */
const PROGRAM_ENV = 'KETTU_REMOTE_DESKTOP_BIN'

/** The program: in the app's resources, or where the fetch script puts it. Null without one. */
export function bundledProgram(): string | null {
  const file = process.platform === 'win32' ? 'kettu-remote-desktop.exe' : 'kettu-remote-desktop'
  const dir = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
  const path = process.env[PROGRAM_ENV]?.trim() || join(dir, 'remote-desktop', file)
  return existsSync(path) ? path : null
}
