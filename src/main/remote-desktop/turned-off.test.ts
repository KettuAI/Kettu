// While Remote Desktop is off, nothing starts its program. The program is made up: no real helper
// runs and no system permission is asked for.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REMOTE_DESKTOP_SETTINGS } from '@shared/remote-desktop'
import type { ManagedNativeProcess } from '../native-plugins/host'
import { RemoteDesktopHostService, type RemoteDesktopCaller } from './host-service'
import { PluginStreamBus } from '../../remote-host/plugin-stream-bus'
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

async function setUp(enabled = true) {
  const socketDir = await mkdtemp(join(tmpdir(), 'kettu-rd-off-'))
  cleanups.push(() => rm(socketDir, { recursive: true, force: true }))
  const settings = { ...DEFAULT_REMOTE_DESKTOP_SETTINGS, enabled }
  const received: string[] = []
  const spawnProcess = vi.fn(() => fakeProgram(received))
  // Runs between the check and the start, where the program's socket is made.
  const preparing = vi.fn(() => {})
  const streamBus = new PluginStreamBus({
    platform: 'darwin',
    socketDir,
    openDataStream: () => Promise.reject(new Error('Not in this test')),
    permissions: { isEnabled: () => true, hasPermission: () => true },
  })
  cleanups.push(() => streamBus.dispose())
  const bind = streamBus.bindNativePluginSocket.bind(streamBus)
  streamBus.bindNativePluginSocket = (...args) => {
    preparing()
    return bind(...args)
  }
  const bridge = new LocalRemoteDesktopPluginBridge({
    platform: 'darwin',
    socketDir,
    spawnProcess,
    streamBus,
  })
  const service = new RemoteDesktopHostService({
    supported: true,
    platform: 'darwin',
    getSettings: () => settings,
    program: BINARY,
    bridge,
  })
  cleanups.push(async () => {
    await service.dispose()
    await bridge.dispose()
  })
  return { service, bridge, settings, spawnProcess, preparing, received }
}

describe('permissions while Remote Desktop is off', () => {
  it('checks without starting the program', async () => {
    const h = await setUp(false)
    expect(await h.service.handleRequest(LOCAL, PROBE, {})).toEqual(h.service.getStatus())
    expect(h.service.getStatus()).toMatchObject({ installed: true, enabled: false })
    expect(h.preparing).not.toHaveBeenCalled()
    expect(h.spawnProcess).not.toHaveBeenCalled()
  })

  it('refuses to ask for a permission', async () => {
    const h = await setUp(false)
    await expect(h.service.handleRequest(LOCAL, REQUEST, permission)).rejects.toMatchObject({
      code: 'unavailable',
      message: expect.stringContaining('Turn on Remote Desktop'),
    })
    expect(h.preparing).not.toHaveBeenCalled()
    expect(h.spawnProcess).not.toHaveBeenCalled()
  })

  it('leaves a program that still runs alone once it is off', async () => {
    const h = await setUp()
    await h.bridge.ensureStarted(BINARY)
    h.settings.enabled = false
    h.received.length = 0
    await h.service.handleRequest(LOCAL, PROBE, {})
    await expect(h.service.handleRequest(LOCAL, REQUEST, permission)).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(h.received).toEqual([])
  })

  it('checks and asks as before while it is on, exiting when idle after each probe', async () => {
    const h = await setUp()
    expect(await h.service.handleRequest(LOCAL, PROBE, {})).toMatchObject({
      enabled: true,
      permissions: { screenRecording: false, accessibility: false },
    })
    expect(h.bridge.runState).toEqual({ state: 'off' })
    expect(await h.service.handleRequest(LOCAL, REQUEST, permission)).toMatchObject({
      permissions: { screenRecording: false, accessibility: true },
    })
    expect(h.bridge.runState).toEqual({ state: 'off' })
    expect(h.spawnProcess).toHaveBeenCalledTimes(2)
    expect(h.received).toEqual([
      'kettu.handshake',
      'rd.probe',
      'quit',
      'kettu.handshake',
      'rd.requestPermission',
      'quit',
    ])
  })
})

describe('turned off while the program is about to start', () => {
  it('starts nothing for a check, a request or a stream', async () => {
    const h = await setUp()
    h.preparing.mockImplementation(() => void (h.settings.enabled = false))
    const turnOn = () => void (h.settings.enabled = true)

    expect(await h.service.handleRequest(LOCAL, PROBE, {})).toMatchObject({ enabled: false })
    turnOn()
    await expect(h.service.handleRequest(LOCAL, REQUEST, permission)).rejects.toMatchObject({
      code: 'unavailable',
    })
    turnOn()
    await expect(h.service.handleRequest(LOCAL, 'remoteDesktop.open', {})).rejects.toMatchObject({
      code: 'forbidden',
    })

    expect(h.preparing).toHaveBeenCalledTimes(3)
    expect(h.spawnProcess).not.toHaveBeenCalled()
    expect(h.bridge.runState).toEqual({ state: 'off' })

    // On again, it starts.
    turnOn()
    h.preparing.mockImplementation(() => {})
    expect(await h.service.handleRequest(LOCAL, PROBE, {})).toMatchObject({ enabled: true })
    expect(h.spawnProcess).toHaveBeenCalledTimes(1)
  })
})

describe('turned off while the program runs', () => {
  it('stops the program', async () => {
    const h = await setUp()
    await h.bridge.ensureStarted(BINARY)
    expect(h.bridge.runState.state).toBe('running')
    h.settings.enabled = false
    h.service.onSettingsChanged(h.settings)
    await vi.waitFor(() => expect(h.bridge.runState).toEqual({ state: 'off' }))
    expect(h.received.at(-1)).toBe('quit')
  })
})
