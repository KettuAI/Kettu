// `kettu-core`, the native program of native/core, which takes work over from the hosts' threads.

import type { Platform } from './platform'

/** The program among the helpers in `folder`. */
export function coreFile(platform: Platform, folder: string): string {
  return platform === 'win32' ? `${folder}\\kettu-core.exe` : `${folder}/kettu-core`
}

/**
 * Where the program is among the helpers in `folder`; null for the threads to do the work. It is
 * still being tried out: `KETTU_CORE=1` in the environment turns it on and any other value off, and
 * without one it runs only in `development`.
 */
export function coreProgram(
  env: Readonly<Record<string, string | undefined>>,
  platform: Platform,
  folder: string,
  development = false,
): string | null {
  const on = env.KETTU_CORE === undefined ? development : env.KETTU_CORE === '1'
  return on ? coreFile(platform, folder) : null
}

/**
 * The zone this process reads times in: its name or, where TZ names none, such as `CST-8`, its
 * offset. Every system reads such a TZ in its own way, so the program is told instead.
 */
function zone(): string {
  const name: string | undefined = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (name && /^[a-z]/i.test(name) && name !== 'Etc/Unknown') return name
  const minutes = -new Date().getTimezoneOffset()
  const two = (value: number): string => String(Math.trunc(Math.abs(value))).padStart(2, '0')
  return `${minutes < 0 ? '-' : '+'}${two(minutes / 60)}:${two(minutes % 60)}`
}

/** The program needs nothing of the environment but its home, its temporary folder and the time. */
export function coreEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { TZ: zone() }
  for (const name of ['HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'LANG']) {
    if (process.env[name] !== undefined) env[name] = process.env[name]
  }
  return env
}
