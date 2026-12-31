// Opens the main window's page over the app's scheme, with what earlier versions kept for it.

import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import { appPageUrl } from './app-page'
import type { AppStateStore } from './app-state'
import { moveLocalState } from './local-state'
import { createLogger } from './log'
import { isBuiltRenderer, rendererRoot, switchToAppScheme } from './renderer'

const log = createLogger('main')

/**
 * Has the main window's page load over the app's scheme, once what it kept under its file's address
 * has moved there. When that fails, this run opens the page from its file, where all of it still is.
 */
export async function openWindowOverAppScheme(appState: AppStateStore): Promise<void> {
  if (!isBuiltRenderer) return
  try {
    if (!appState.get().localStateMoved) {
      const keptBefore = await access(join(app.getPath('sessionData'), 'Local Storage')).then(
        () => true,
        () => false,
      )
      const moved = keptBefore
        ? await moveLocalState(join(rendererRoot, 'storage.html'), appPageUrl('storage.html'))
        : 0
      if (moved > 0) log.info(`Moved ${moved} items the window keeps on this device`)
      appState.update({ localStateMoved: true })
    }
    switchToAppScheme()
  } catch (error) {
    log.error('Could not move what the window keeps on this device', error)
  }
}
