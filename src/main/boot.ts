// The app's entry. The compile cache only covers scripts loaded after it is on, so this turns it on
// and then loads the app, in the same tick: what the app does before Electron is ready still is.

import { createRequire } from 'node:module'
import { app } from 'electron'
import { compileCacheFor, removeOldCompileCaches, startCompileCache } from './compile-cache'
import { stayRunningWithoutMemory } from './process-control'

const CLEANUP_DELAY_MS = 60_000

stayRunningWithoutMemory()

if (app.isPackaged) {
  const userData = app.getPath('userData')
  startCompileCache(compileCacheFor(userData, app.getVersion()))
  setTimeout(
    () => void removeOldCompileCaches(userData, app.getVersion()),
    CLEANUP_DELAY_MS,
  ).unref()
}

createRequire(__filename)('./app.js')
