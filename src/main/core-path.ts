import { join } from 'node:path'
import { app } from 'electron'
import { coreProgram } from '@shared/core-program'

/** Where `kettu-core` is in the package or the checkout; null for the hosts to do its work. */
export function corePath(): string | null {
  return coreProgram(
    process.env,
    process.platform,
    app.isPackaged
      ? join(process.resourcesPath, 'helpers')
      : join(app.getAppPath(), 'out', 'helpers'),
  )
}
