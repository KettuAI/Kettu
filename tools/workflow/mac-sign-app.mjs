// @ts-check
// Custom macOS sign hook for electron-builder.
// electron-builder ignores everything under Contents/PlugIns by default and @electron/osx-sign only
// signs .app and .framework bundles, leaving Contents/PlugIns/KettuDockTile.docktileplugin unsigned
// and failing outer app signing. This hook un-ignores KettuDockTile.docktileplugin, adds the bundle
// to binaries, and strips app-level entitlements from it before delegating to electron-builder's
// standard macOS signer (for both ad-hoc and Developer ID + notarized builds).

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const DOCK_TILE_PLUGIN_REL = path.join('Contents', 'PlugIns', 'KettuDockTile.docktileplugin')

const rootRequire = createRequire(import.meta.url)

/**
 * Resolves electron-builder's internal macCodeSign helper without requiring a direct dependency on
 * its transitive packages.
 *
 * @returns {{ sign: (opts: Record<string, unknown>) => Promise<void> }}
 */
function loadMacCodeSign() {
  const ebPkg = rootRequire.resolve('electron-builder/package.json')
  const ebRequire = createRequire(ebPkg)
  return /** @type {{ sign: (opts: Record<string, unknown>) => Promise<void> }} */ (
    ebRequire('app-builder-lib/out/codeSign/macCodeSign')
  )
}

/**
 * @param {string} filePath
 * @param {string} pluginPath
 * @returns {boolean}
 */
function isDockTilePluginPath(filePath, pluginPath) {
  return filePath === pluginPath || filePath.startsWith(`${pluginPath}${path.sep}`)
}

/**
 * @param {Record<string, unknown>} opts
 * @returns {Promise<void>}
 */
export async function sign(opts) {
  const appPath = typeof opts.app === 'string' ? opts.app : ''
  const pluginPath = appPath ? path.join(appPath, DOCK_TILE_PLUGIN_REL) : ''
  const hasPlugin = pluginPath !== '' && existsSync(pluginPath)

  if (!hasPlugin) {
    await loadMacCodeSign().sign(opts)
    return
  }

  const baseIgnore =
    typeof opts.ignore === 'function'
      ? /** @type {(file: string) => boolean} */ (opts.ignore)
      : null
  const baseOptionsForFile =
    typeof opts.optionsForFile === 'function'
      ? /** @type {(file: string) => Record<string, unknown>} */ (opts.optionsForFile)
      : null
  const baseBinaries = Array.isArray(opts.binaries) ? /** @type {string[]} */ (opts.binaries) : []

  const nextOpts = {
    ...opts,
    binaries: baseBinaries.includes(pluginPath) ? baseBinaries : [...baseBinaries, pluginPath],
    ignore: (/** @type {string} */ file) => {
      if (isDockTilePluginPath(file, pluginPath)) return false
      return baseIgnore ? baseIgnore(file) : false
    },
    optionsForFile: (/** @type {string} */ file) => {
      const base = baseOptionsForFile ? baseOptionsForFile(file) : {}
      if (!isDockTilePluginPath(file, pluginPath)) return base
      // Loaded out-of-process by com.apple.dock.extra; keep hardenedRuntime for notarization but
      // drop the host app's entitlements (JIT, camera, mic, Apple Events).
      const next = { ...base }
      delete next.entitlements
      return next
    },
  }

  await loadMacCodeSign().sign(nextOpts)
}

export default sign
