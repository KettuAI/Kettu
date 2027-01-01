// `kettu-core`, the native program of native/core, which takes work over from the hosts' threads.

import type { Platform } from './platform'

/**
 * Where the program is among the helpers in `folder`; null for the threads to do the work. It is
 * still being tried out, so it runs only with `KETTU_CORE=1` in the environment.
 */
export function coreProgram(
  env: Readonly<Record<string, string | undefined>>,
  platform: Platform,
  folder: string,
): string | null {
  if (env.KETTU_CORE !== '1') return null
  return platform === 'win32' ? `${folder}\\kettu-core.exe` : `${folder}/kettu-core`
}
