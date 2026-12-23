// Vitest has no setting for how long `vi.waitFor` and `vi.waitUntil` wait. Their own second is too
// short on a machine that runs the whole suite, so a call that names no timeout gets this one.
import { vi, type WaitForOptions, type WaitUntilOptions } from 'vitest'

const WAIT_MS = 10_000

const DONE = Symbol.for('kettu.test-wait-longer')
const holder = vi as typeof vi & { [DONE]?: true }

function longer<T extends WaitForOptions | WaitUntilOptions>(options?: number | T): number | T {
  return typeof options === 'number' ? options : { timeout: WAIT_MS, ...(options as T) }
}

/** Files that share a worker share `vi` too, so only the first one changes it. */
export function waitLonger(): void {
  if (holder[DONE]) return
  holder[DONE] = true
  const { waitFor, waitUntil } = vi
  vi.waitFor = (callback, options) => waitFor(callback, longer(options))
  vi.waitUntil = (callback, options) => waitUntil(callback, longer(options))
}
