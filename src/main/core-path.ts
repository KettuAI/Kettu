import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { coreFile, coreProgram } from '@shared/core-program'

/** Where `kettu-core` is in the package or the checkout; null for the hosts to do its work. */
export function corePath(): string | null {
  const { env, platform } = process
  if (app.isPackaged) return coreProgram(env, platform, join(process.resourcesPath, 'helpers'))
  const folder = join(app.getAppPath(), 'out', 'helpers')
  // `pnpm dev` builds it where Go is installed. Without it the hosts do the work, as in the package.
  return coreProgram(env, platform, folder, existsSync(coreFile(platform, folder)))
}
