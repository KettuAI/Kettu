// The program `pnpm test:core` builds, for the tests it runs with it.

import { join } from 'node:path'
import { CoreProgram } from '../core/program'
import type { LogFn } from '../storage'

const FOLDER = process.env.KETTU_TEST_CORE

/** A kettu-core of its own; undefined in the other runs of the tests. */
export function coreProgram(
  log: LogFn = (_level, message) => console.warn(message),
): CoreProgram | undefined {
  if (!FOLDER) return undefined
  const file = join(FOLDER, process.platform === 'win32' ? 'kettu-core.exe' : 'kettu-core')
  return new CoreProgram(file, log)
}
