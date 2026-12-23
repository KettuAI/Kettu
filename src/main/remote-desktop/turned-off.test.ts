// While Remote Desktop is off, as a plugin or in the settings, nothing starts its program. The
// program is made up: no real helper runs and no system permission is asked for.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REMOTE_DESKTOP_SETTINGS } from '@shared/remote-desktop'
import type { ManagedNativeProcess } from '../native-plugins/host'
import { RemoteDesktopHostService, type RemoteDesktopCaller } from './host-service'
import { LocalRemoteDesktopPluginBridge } from './plugin-bridge'

const LOCAL: RemoteDesktopCaller = {
  kind: 'local',
  deviceId: 'local',
  deviceName: 'This computer',
  via: 'local',
}
const BINARY = '/fake/remote-desktop'
const PROBE = 'remoteDesktop.probePermissions'
const REQUEST = 'remoteDesktop.requestPermission'
const permission = { permission: 'accessibility' }

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Answers as the helper does, with both permissions missing until they are asked for. */
function fakeProgram(received: string[]): ManagedNativeProcess {
  const permissions = { screenRecording: false, accessibility: false }
  let stdout: (chunk: Uint8Array) => void = () => {}
  let exit: (code: number | null, signal: string | null) => void = () => {}
  const reply = (message: object) =>
    queueMicrotask(() => stdout(Buffer.from(`${JSON.stringify(message)}\n`)))
  return {
    write: (line) => {
      const message = JSON.parse(line) as { type: string; id?: number }
      received.push(message.type)
      if (message.type === 'kettu.handshake') {
        reply({ type: 'rd.ready', version: '1.0.0', permissions, displays: [] })
      } else if (message.type === 'quit') {
        queueMicrotask(() => exit(0, null))
      } else if (message.id !== undefined) {
        if (message.type === 'rd.requestPermission') permissions.accessibility = true
        reply({ type: `${message.type}.result`, id: message.id, permissions, displays: [] })
      }
    },
    onStdout: (listener) => {
      stdout = listener
    },
    onStderr: () => {},
    onExit: (listener) => {
      exit = listener
    },
    kill: () => exit(null, 'SIGKILL'),
  }
}

async function setUp(on: { plugin?: boolean; setting?: boolean } = {}) {
  const socketDir = await mkdtemp(join(tmpdir(), 'kettu-rd-off-'))
  cleanups.push(() => rm(socketDir, { recursive: true, force: true }))
  const plugin = { installed: true, enabled: on.plugin ?? true, binaryPath: BINARY }
  const settings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled: on.setting ?? true }
  const received: string[] = []
  const spawnProcess = vi.fn(() => fakeProgram(received))
  // Runs between the check and the start, where the real helper app is unpacked.
  const preparing = vi.fn(() => {})
  const bridge = new LocalRemoteDesktopPluginBridge({
    platform: 'darwin',
    socketDir,
    spawnProcess,
    materializeHelperApp: async (binaryPath) => {
      preparing()
      return { appPath: binaryPath, executablePath: binaryPath, updated: false }
    },
  })
  const service = new RemoteDesktopHostService({
    supported: true,
    platform: 'darwin',
    getSettings: () => settings,
    getInstalledBinary: () => ({ ...plugin }),
    bridge,
  })
  cleanups.push(async () => {
    await service.dispose()
    await bridge.dispose()
  })
  return { service, bridge, plugin, settings, spawnProcess, preparing, received }
}

const OFF = [
  ['the plugin', { plugin: false }],
  ['the setting', { setting: false }],
] as const

const TURN_OFF = [
  ['the plugin', (h: Awaited<ReturnType<typeof setUp>>) => void (h.plugin.enabled = false)],
  ['the setting', (h: Awaited<ReturnType<typeof setUp>>) => void (h.settings.enabled = false)],
] as const

describe('permissions while Remote Desktop is off', () => {
  it.each(OFF)('checks without starting the program when %s is off', async (_, off) => {
    const h = await setUp(off)
    expect(await h.service.handleRequest(LOCAL, PROBE, {})).toEqual(h.service.getStatus())
    expect(h.service.getStatus()).toMatchObject({ installed: true, enabled: false })
    expect(h.preparing).not.toHaveBeenCalled()
    expect(h.spawnProcess).not.toHaveBeenCalled()
  })

  it.each(OFF)('refuses to ask for a permission when %s is off', async (_, off) => {
    const h = await setUp(off)
    await expect(h.service.handleRequest(LOCAL, REQUEST, permission)).rejects.toMatchObject({
      code: 'unavailable',
      message: expect.stringContaining('Turn on Remote Desktop'),
    })
    expect(h.preparing).not.toHaveBeenCalled()
    expect(h.spawnProcess).not.toHaveBeenCalled()
  })

  it('leaves a program that still runs alone once the setting is off', async () => {
    const h = await setUp()
    await h.service.handleRequest(LOCAL, PROBE, {})
    h.settings.enabled = false
    h.received.length = 0
    await h.service.handleRequest(LOCAL, PROBE, {})
    await expect(h.service.handleRequest(LOCAL, REQUEST, permission)).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(h.received).toEqual([])
  })

  it('checks and asks as before while it is on', async () => {
    const h = await setUp()
    expect(await h.service.handleRequest(LOCAL, PROBE, {})).toMatchObject({
      enabled: true,
      permissions: { screenRecording: false, accessibility: false },
    })
    expect(await h.service.handleRequest(LOCAL, REQUEST, permission)).toMatchObject({
      permissions: { screenRecording: false, accessibility: true },
    })
    expect(h.spawnProcess).toHaveBeenCalledTimes(1)
    expect(h.received).toEqual(['kettu.handshake', 'rd.probe', 'rd.requestPermission'])
  })
})

describe.each(TURN_OFF)('%s turned off while the program is about to start', (_, turnOff) => {
  it('starts nothing for a check, a request, a stream or a restart', async () => {
    const h = await setUp()
    h.preparing.mockImplementation(() => turnOff(h))
    const turnOn = () => {
      h.plugin.enabled = true
      h.settings.enabled = true
    }

    expect(await h.service.handleRequest(LOCAL, PROBE, {})).toMatchObject({ enabled: false })
    turnOn()
    await expect(h.service.handleRequest(LOCAL, REQUEST, permission)).rejects.toMatchObject({
      code: 'unavailable',
    })
    turnOn()
    await expect(h.service.handleRequest(LOCAL, 'remoteDesktop.open', {})).rejects.toMatchObject({
      code: 'forbidden',
    })
    turnOn()
    // An update restarts the program, and takes an error for a version that does not start.
    const driver = h.service.createNativePluginDriver()
    await driver.restart({ installed: true, enabled: true, binaryPath: BINARY })

    expect(h.preparing).toHaveBeenCalledTimes(4)
    expect(h.spawnProcess).not.toHaveBeenCalled()
    expect(h.bridge.runState).toEqual({ state: 'off' })

    // On again, it starts.
    turnOn()
    h.preparing.mockImplementation(() => {})
    expect(await h.service.handleRequest(LOCAL, PROBE, {})).toMatchObject({ enabled: true })
    expect(h.spawnProcess).toHaveBeenCalledTimes(1)
  })
})
