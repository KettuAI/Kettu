// What tools/testing/core.mts puts in place of `FilesService.list`, so that the tests written for it
// run against kettu-core (native/core).

import { join } from 'node:path'
import { vi } from 'vitest'
import type { FileList } from '@shared/files'
import { CoreProgram } from '../core/program'
import type { FilesServiceDeps } from '../files'
import { CoreFiles } from '../files/core-files'
import { execBaseEnv } from '../git/exec'

const FILE = join(
  process.env.KETTU_TEST_CORE ?? '',
  process.platform === 'win32' ? 'kettu-core.exe' : 'kettu-core',
)

/**
 * The list the program makes, or `own` for a test that runs git in a way of its own, which the
 * program does not know of.
 */
export async function listInCore(
  deps: FilesServiceDeps,
  limits: ConstructorParameters<typeof CoreFiles>[1]['limits'],
  root: string,
  own: () => Promise<FileList>,
): Promise<FileList> {
  const env = execBaseEnv(deps.exec)
  if (!env || deps.platform !== process.platform || vi.isFakeTimers()) return own()
  const log = (_level: string, message: string): void => console.warn(message)
  const program = new CoreProgram(FILE, log)
  const files = new CoreFiles(program, {
    platform: deps.platform,
    env: () => env,
    log,
    ...(limits ? { limits } : {}),
  })
  try {
    const list = await files.list(root)
    if (!list) return await own()
    delete list.digest
    return list
  } finally {
    await files.stop()
  }
}
