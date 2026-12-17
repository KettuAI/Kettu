// A test runs this file unbuilt in Electron, so it keeps to erasable syntax and type-only imports.

import { createRequire } from 'node:module'
import type { AppUpdater, CancellationToken, Provider } from 'electron-updater'

export type CancellationErrorConstructor = new () => Error

interface UpdaterExports {
  autoUpdater: AppUpdater
  CancellationToken: typeof CancellationToken
  CancellationError?: CancellationErrorConstructor
  Provider: typeof Provider
}

type UpdaterNamespace = Partial<UpdaterExports> & { default?: Partial<UpdaterExports> }

function loadCancellationError(): CancellationErrorConstructor | undefined {
  try {
    const localRequire = createRequire(import.meta.url)
    const updaterEntry = localRequire.resolve('electron-updater')
    const runtime = createRequire(updaterEntry)('builder-util-runtime') as {
      CancellationError?: unknown
    }
    return typeof runtime.CancellationError === 'function'
      ? (runtime.CancellationError as CancellationErrorConstructor)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Loads electron-updater with a native `import()`, which the main bundle keeps as it is. Node
 * names a CommonJS module's exports only where it can find them in the source, and
 * electron-updater defines autoUpdater with a getter, so only the default export carries it.
 */
export async function loadAutoUpdater(): Promise<UpdaterExports> {
  const loaded: UpdaterNamespace = await import('electron-updater')
  const autoUpdater = loaded.autoUpdater ?? loaded.default?.autoUpdater
  if (!autoUpdater) throw new Error('electron-updater has no autoUpdater export')
  const CancellationToken = loaded.CancellationToken ?? loaded.default?.CancellationToken
  if (!CancellationToken) throw new Error('electron-updater has no CancellationToken export')
  const Provider = loaded.Provider ?? loaded.default?.Provider
  if (!Provider) throw new Error('electron-updater has no Provider export')
  const CancellationError =
    loaded.CancellationError ?? loaded.default?.CancellationError ?? loadCancellationError()
  return { autoUpdater, CancellationToken, CancellationError, Provider }
}
