// The app's entry. The compile cache only covers scripts loaded after it is on, so this turns it on
// and then loads the app, in the same tick: what the app does before Electron is ready still is.

import { createRequire } from 'node:module'
import { app } from 'electron'
import {
  compileCacheFor,
  keepsCompileCache,
  packagedCompileCache,
  removeOldCompileCaches,
  startCompileCache,
} from './compile-cache'
import { stayRunningWithoutMemory } from './process-control'

const CLEANUP_DELAY_MS = 60_000

stayRunningWithoutMemory()

if (app.isPackaged) {
  const userData = app.getPath('userData')
  const packaged = packagedCompileCache(process.resourcesPath)
  const version = packaged === null && keepsCompileCache() ? app.getVersion() : null
  const cache = packaged ?? (version === null ? null : compileCacheFor(userData, version))
  if (cache !== null) startCompileCache(cache)
  setTimeout(() => void removeOldCompileCaches(userData, version), CLEANUP_DELAY_MS).unref()
}

createRequire(__filename)('./app.js')
