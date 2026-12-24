// The one rule for a setting only some systems have: Settings draws and searches by it, and so
// does the agents' find_settings.

import type { Platform } from './platform'

export type SettingSystem = 'darwin' | 'win32' | 'linux'

/** Whether a computer of this system has the setting; every system has one that names none. */
export function onSystem(
  entry: { systems?: readonly SettingSystem[] },
  platform: Platform,
): boolean {
  if (!entry.systems) return true
  // Any other Unix goes by what Linux has, as it runs the same build.
  const system = platform === 'darwin' || platform === 'win32' ? platform : 'linux'
  return entry.systems.includes(system)
}
