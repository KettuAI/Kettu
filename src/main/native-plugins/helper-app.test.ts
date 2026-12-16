import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REMOTE_DESKTOP_PLUGIN_ID } from '@shared/native-plugins'
import {
  buildRemoteDesktopHelperInfoPlist,
  materializeRemoteDesktopHelperApp,
  REMOTE_DESKTOP_HELPER_APP_NAME,
  REMOTE_DESKTOP_HELPER_BUNDLE_ID,
  REMOTE_DESKTOP_HELPER_EXECUTABLE,
} from './helper-app'
import { ClientNativePluginHost, createRemoteDesktopManifestEntry } from './host'
import { pluginRootDir } from './manifest'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-rd-helper-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('macOS Remote Desktop helper .app materialization & cleanup', () => {
  it('builds Info.plist with isolated bundle id and LSUIElement', () => {
    const plist = buildRemoteDesktopHelperInfoPlist({ version: '1.2.3' })
    expect(plist).toContain(`<string>${REMOTE_DESKTOP_HELPER_BUNDLE_ID}</string>`)
    expect(plist).toContain('<string>Kettu Remote Desktop</string>')
    expect(plist).toContain(`<string>${REMOTE_DESKTOP_HELPER_EXECUTABLE}</string>`)
    expect(plist).toContain('<key>LSUIElement</key>\n  <true/>')
    expect(plist).toContain('<string>1.2.3</string>')
  })

  it('materializes Kettu Remote Desktop.app on darwin, preserves signature, and stays idempotent', async () => {
    const dir = await makeTempDir()
    const rawBin = join(dir, 'kettu-remote-desktop')
    await writeFile(rawBin, '#!/bin/sh\necho ok\n', { mode: 0o755 })

    const adhocSign = vi.fn(async () => {})
    const first = await materializeRemoteDesktopHelperApp(rawBin, {
      version: '1.0.0',
      platform: 'darwin',
      hasValidSignature: async () => false,
      adhocSign,
    })

    expect(first.updated).toBe(true)
    expect(first.appPath).toBe(join(dir, REMOTE_DESKTOP_HELPER_APP_NAME))
    expect(first.executablePath).toBe(
      join(
        dir,
        REMOTE_DESKTOP_HELPER_APP_NAME,
        'Contents',
        'MacOS',
        REMOTE_DESKTOP_HELPER_EXECUTABLE,
      ),
    )
    expect(adhocSign).toHaveBeenCalledTimes(1)
    expect(adhocSign).toHaveBeenCalledWith(first.appPath)

    const plist = await readFile(join(first.appPath, 'Contents', 'Info.plist'), 'utf8')
    expect(plist).toContain(REMOTE_DESKTOP_HELPER_BUNDLE_ID)

    const info = await stat(first.executablePath)
    expect(info.mode & 0o111).not.toBe(0)

    // Re-materializing the identical binary is a no-op and does not re-sign (preserves TCC grants).
    const second = await materializeRemoteDesktopHelperApp(rawBin, {
      version: '1.0.0',
      platform: 'darwin',
      hasValidSignature: async () => false,
      adhocSign,
    })
    expect(second.updated).toBe(false)
    expect(adhocSign).toHaveBeenCalledTimes(1)

    // Signed release binary does not trigger ad-hoc re-signing when updated.
    await writeFile(rawBin, '#!/bin/sh\necho updated\n', { mode: 0o755 })
    const third = await materializeRemoteDesktopHelperApp(rawBin, {
      version: '1.0.1',
      platform: 'darwin',
      hasValidSignature: async () => true,
      adhocSign,
    })
    expect(third.updated).toBe(true)
    expect(adhocSign).toHaveBeenCalledTimes(1)
  })

  it('returns the raw binary path untouched on non-darwin platforms', async () => {
    const dir = await makeTempDir()
    const rawBin = join(dir, 'kettu-remote-desktop.exe')
    await writeFile(rawBin, 'binary')
    const result = await materializeRemoteDesktopHelperApp(rawBin, { platform: 'win32' })
    expect(result).toEqual({ appPath: rawBin, executablePath: rawBin, updated: false })
    expect(existsSync(join(dir, REMOTE_DESKTOP_HELPER_APP_NAME))).toBe(false)
  })

  it('removes the entire plugin directory including .app bundle and disables remote desktop on uninstall', async () => {
    const baseDir = await makeTempDir()
    const bundledSrc = join(baseDir, 'src-kettu-remote-desktop')
    await writeFile(bundledSrc, '#!/bin/sh\nexit 0\n')
    await chmod(bundledSrc, 0o755)

    let remoteDesktopEnabled = true

    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '1.0.0',
      platform: 'darwin',
      arch: 'arm64',
      initialCatalog: [createRemoteDesktopManifestEntry('1.0.0', 'darwin', 'arm64')],
      bundledSource: (id) => (id === REMOTE_DESKTOP_PLUGIN_ID ? bundledSrc : null),
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      // Keep the unit test offline so host.install exercises bundledSource without live network I/O.
      fetcher: async () => {
        throw new Error('offline')
      },
    })

    host.registerDriver({
      id: REMOTE_DESKTOP_PLUGIN_ID,
      getRunState: () => ({ state: 'off' }),
      sync: () => {},
      restart: () => {},
      stop: () => {},
      onUninstall: () => {
        remoteDesktopEnabled = false
      },
    })

    await host.install(REMOTE_DESKTOP_PLUGIN_ID)
    const installedPath = host.getInstalledBinaryPath(REMOTE_DESKTOP_PLUGIN_ID)
    expect(installedPath).not.toBeNull()

    const helper = await materializeRemoteDesktopHelperApp(installedPath!, {
      version: '1.0.0',
      platform: 'darwin',
      hasValidSignature: async () => true,
    })
    expect(existsSync(helper.appPath)).toBe(true)
    expect(existsSync(helper.executablePath)).toBe(true)

    await host.uninstall(REMOTE_DESKTOP_PLUGIN_ID)
    expect(existsSync(helper.appPath)).toBe(false)
    expect(existsSync(pluginRootDir(baseDir, REMOTE_DESKTOP_PLUGIN_ID))).toBe(false)
    expect(remoteDesktopEnabled).toBe(false)
  })
})
