import { onTestFinished } from 'vitest'

/**
 * What a test keeps of the shell's environment: finding and running programs, the system's
 * folders and locale, and what the test runner set. The rest is the developer's own setup, such as
 * `CLAUDE_CONFIG_DIR`, an agent's API key or a proxy, which would decide how a test ends.
 */
const KEPT =
  /^(?:PATH|PATHEXT|SHELL|COMSPEC|USER|USERNAME|LOGNAME|TMPDIR|TEMP|TMP|TZ|LANG|LC_.*|SYSTEMROOT|SYSTEMDRIVE|WINDIR|PROGRAMDATA|PROGRAMFILES.*|CI|NODE_.*|VITEST.*|TEST|DEV|PROD|SSR|MODE|BASE_URL)$/i

/**
 * Makes `home` the home folder until the running test finishes and hides the developer's own
 * variables. It changes `process.env` itself, since `os.homedir()` and the code that runs in the
 * host's process read it there, so only tests that run in a process of their own may use it.
 */
export function isolateEnv(home: string): void {
  const before = { ...process.env }
  for (const name of Object.keys(process.env)) {
    if (!KEPT.test(name)) delete process.env[name]
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  onTestFinished(() => {
    for (const name of Object.keys(process.env)) {
      if (!(name in before)) delete process.env[name]
    }
    Object.assign(process.env, before)
  })
}
