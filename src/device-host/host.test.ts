import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeviceCall, DeviceCallAnswer } from '@shared/device-agent'
import type { DeviceEvent, DeviceInput } from '@shared/device-host'
import type { DeviceHostToMain, MainToDeviceHost } from '@shared/host-control'
import type { PortChannel } from '@shared/port-channel'
import type { FromPort } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import { DriverError, type DriverEvents } from './driver'
import type { FoundDevice } from './discovery'
import { DeviceError, DeviceManager } from './devices'
import { startDeviceHost, type StartedDeviceHost } from './start'
import { ValidationError, validators } from './validate'

const fake = vi.hoisted(() => {
  const fake = {
    devices: [] as FoundDevice[],
    drivers: [] as Array<{
      target?: string
      events: DriverEvents | null
      sent: DeviceInput[]
      stopped: boolean
    }>,
    /** While set, a stream does not finish starting. */
    starting: null as Promise<void> | null,
    /** While set, a driver's stop() waits before finishing. */
    stopping: null as Promise<void> | null,
    /** Counts how many times an in-flight agent snapshot action received an abort signal. */
    abortedActions: 0,
    /** While set, an aborted snapshot action waits on this gate before settling (child exit). */
    abortGate: null as Promise<void> | null,
    /** When set, fake driver send() rejects asynchronously with this error. */
    sendError: null as Error | null,
    boots: [] as string[],
    shutdowns: [] as string[],
    /** While set, a simulator shutdown waits before finishing. */
    shuttingDown: null as Promise<void> | null,
    onShutdownStarted: null as ((udid: string) => void) | null,
    /** The user boots the simulator between the host's listing and its own boot. */
    bootedMeanwhile: false,
    /** While set, a boot does not finish; `inBoot` counts the boots waiting on it. */
    booting: null as Promise<void> | null,
    inBoot: 0,
    /** The wait for a simulator's boot fails, as `simctl bootstatus` does when it times out. */
    bootFails: false,
    /** `simctl boot` itself, or the emulator's start, fails. */
    startFails: false,
    /** The Android SDK has no emulator. */
    noEmulator: false,
    /** Physical iOS probe result and optional agent action failure for host tests. */
    physicalProbeResult: { ok: true } as
      | { ok: true }
      | {
          ok: false
          problem: 'runner-unsigned' | 'runner-untrusted' | 'ui-automation-off' | null
          message: string
        },
    physicalActionError: null as {
      problem: 'runner-unsigned' | 'runner-untrusted' | 'ui-automation-off' | null
      message: string
    } | null,
    /** Number of periodic/on-demand discovery list refreshes executed. */
    findToolsCalls: 0,
    findToolsPending: null as Promise<void> | null,
    findToolsError: null as Error | null,
    listCalls: 0,
    physicalIosCalls: 0,
    androidCalls: 0,
    simulatorsError: null as Error | null,
    physicalIosError: null as Error | null,
    androidError: null as Error | null,
    env: {} as Record<string, string>,
    /** The app paths handed to the installer. */
    installs: [] as string[],
    /** The AVD each running emulator was started from. */
    avds: new Map<string, string>(),
    /** An AVD runs as `serial`, so adb lists the emulator in its place. */
    runEmulator(avd: string, serial: string): void {
      fake.devices = fake.devices.filter((device) => device.id !== `avd:${avd}`)
      fake.devices.push({
        id: `android:${serial}`,
        platform: 'android',
        kind: 'emulator',
        name: avd.replace(/_/g, ' '),
        osVersion: '16',
        model: null,
        state: 'booted',
        connection: null,
        problems: [],
        target: serial,
      })
      fake.avds.set(serial, avd)
    },
    /** The emulator `serial` went down, so its AVD is listed again. */
    stopEmulator(serial: string): void {
      const avd = fake.avds.get(serial)!
      fake.devices = fake.devices.filter((device) => device.id !== `android:${serial}`)
      fake.devices.push({
        id: `avd:${avd}`,
        platform: 'android',
        kind: 'emulator',
        name: avd.replace(/_/g, ' '),
        osVersion: null,
        model: null,
        state: 'shutdown',
        connection: null,
        problems: [],
        target: avd,
      })
    },
  }
  return fake
})

vi.mock('./discovery', () => ({
  findTools: async () => {
    fake.findToolsCalls += 1
    if (fake.findToolsPending) await fake.findToolsPending
    if (fake.findToolsError) throw fake.findToolsError
    return {
      xcrun: '/usr/bin/xcrun',
      adb: '/sdk/adb',
      emulator: fake.noEmulator ? null : '/sdk/emulator/emulator',
    }
  },
  listSimulators: async () => {
    fake.listCalls += 1
    if (fake.simulatorsError) throw fake.simulatorsError
    return fake.devices.filter((device) => device.kind === 'simulator')
  },
  listPhysicalIos: async () => {
    fake.physicalIosCalls += 1
    if (fake.physicalIosError) throw fake.physicalIosError
    return fake.devices.filter((device) => device.platform === 'ios' && device.kind === 'physical')
  },
  listAndroid: async () => {
    fake.androidCalls += 1
    if (fake.androidError) throw fake.androidError
    return fake.devices.filter((device) => device.platform === 'android')
  },
  run: async (_file: string, args: string[]) => {
    if (args[2] === 'emu' && args[3] === 'kill') {
      fake.shutdowns.push(args[1]!)
      fake.stopEmulator(args[1]!)
    }
    return ''
  },
}))

vi.mock('./ios-simulator', () => ({
  IosSimulatorDriver: class {},
  // Answers as simctl does: false when the simulator was already booted.
  bootSimulator: async (_xcrun: string, udid: string) => {
    if (fake.startFails) throw new Error('Command failed: simctl boot')
    const device = fake.devices.find((found) => found.target === udid)
    const wasBooted = fake.bootedMeanwhile || device?.state === 'booted'
    if (device) device.state = 'booted'
    if (!wasBooted) fake.boots.push(udid)
    return !wasBooted
  },
  waitUntilBooted: async () => {
    if (fake.booting) {
      fake.inBoot += 1
      await fake.booting
    }
    if (fake.bootFails) throw new Error('Command failed: simctl bootstatus')
  },
  shutdownSimulator: async (_xcrun: string, udid: string) => {
    fake.onShutdownStarted?.(udid)
    if (fake.shuttingDown) await fake.shuttingDown
    const device = fake.devices.find((found) => found.target === udid)
    if (device) device.state = 'shutdown'
    fake.shutdowns.push(udid)
  },
}))

vi.mock('../agent-host/shell-env', () => ({
  resolveShellEnvironment: async () => ({ env: fake.env }),
}))

vi.mock('./agent', () => {
  class ActionError extends Error {
    code: string
    problem: 'runner-unsigned' | 'runner-untrusted' | 'ui-automation-off' | null
    constructor(
      code: string,
      message: string,
      problem: 'runner-unsigned' | 'runner-untrusted' | 'ui-automation-off' | null = null,
    ) {
      super(message)
      this.code = code
      this.problem = problem
    }
  }
  return {
    ActionError,
    // An agent's action: a snapshot runs until it is stopped, anything else is done at once.
    AgentActions: class {
      run(
        _session: string,
        target: FoundDevice,
        action: { type: string; path?: string },
        signal: AbortSignal,
      ) {
        if (action.type === 'install') fake.installs.push(action.path!)
        if (target.platform === 'ios' && target.kind === 'physical') {
          if (fake.physicalActionError) {
            return Promise.reject(
              new ActionError(
                'COMMAND_FAILED',
                fake.physicalActionError.message,
                fake.physicalActionError.problem,
              ),
            )
          }
          return Promise.resolve({ text: `Did ${action.type}.` })
        }
        if (action.type !== 'snapshot') return Promise.resolve({ text: `Did ${action.type}.` })
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => {
            fake.abortedActions += 1
            const finish = (): void => reject(new ActionError('stopped', 'Stopped'))
            if (fake.abortGate) void fake.abortGate.then(finish)
            else finish()
          }),
        )
      }
      probeIosRunner() {
        return Promise.resolve(fake.physicalProbeResult)
      }
    },
  }
})

vi.mock('./android', () => ({
  bootEmulator: async (_emulator: string, _adb: string, avd: string) => {
    if (fake.startFails) throw new Error('The emulator did not start')
    fake.boots.push(avd)
    if (fake.booting) {
      fake.inBoot += 1
      await fake.booting
    }
    fake.runEmulator(avd, 'emulator-5556')
    return 'emulator-5556'
  },
  AndroidDriver: class {
    target: string
    events: DriverEvents | null = null
    sent: DeviceInput[] = []
    stopped = false
    constructor(target: string) {
      this.target = target
      fake.drivers.push(this)
    }
    async start(events: DriverEvents): Promise<void> {
      this.events = events
      await fake.starting
    }
    async stop(): Promise<void> {
      this.stopped = true
      if (fake.stopping) await fake.stopping
    }
    send(input: DeviceInput): void | Promise<void> {
      this.sent.push(input)
      if (fake.sendError) return Promise.reject(fake.sendError)
    }
    requestKeyframe(): void {}
    screenshot(): Promise<Uint8Array> {
      return Promise.resolve(new Uint8Array([1]))
    }
  },
}))

vi.mock('./ios-device', () => ({
  IosDeviceDriver: class {
    target: string
    events: DriverEvents | null = null
    sent: DeviceInput[] = []
    stopped = false
    constructor(target: string) {
      this.target = target
      fake.drivers.push(this)
    }
    async start(events: DriverEvents): Promise<void> {
      this.events = events
      await fake.starting
    }
    async stop(): Promise<void> {
      this.stopped = true
      if (fake.stopping) await fake.stopping
    }
    send(input: DeviceInput): void | Promise<void> {
      this.sent.push(input)
      if (fake.sendError) return Promise.reject(fake.sendError)
    }
    requestKeyframe(): void {}
    screenshot(): Promise<Uint8Array> {
      return Promise.resolve(new Uint8Array([1]))
    }
  },
}))

describe('device host request validators', () => {
  it('accepts well-formed requests', () => {
    expect(validators['devices.watchList']({})).toEqual({})
    expect(validators['devices.watchList'](undefined)).toEqual({})
    expect(validators['devices.unwatchList']({})).toEqual({})
    expect(validators['devices.unwatchList'](undefined)).toEqual({})
    expect(
      validators['devices.input']({
        deviceId: 'ios-sim:0E02CA7B-60D9-40F6-BCE1-C66A3DECAAEF',
        sessionId: 's1',
        input: { type: 'touch', phase: 'begin', x: 0.5, y: 0.25, finger: 1 },
      }),
    ).toEqual({
      deviceId: 'ios-sim:0E02CA7B-60D9-40F6-BCE1-C66A3DECAAEF',
      sessionId: 's1',
      input: { type: 'touch', phase: 'begin', x: 0.5, y: 0.25, finger: 1 },
    })
    expect(validators['devices.open']({ deviceId: 'avd:Pixel_9', sessionId: 's1' })).toEqual({
      deviceId: 'avd:Pixel_9',
      sessionId: 's1',
    })
    expect(validators['devices.watchList']({})).toEqual({})
    expect(validators['devices.watchList'](undefined)).toEqual({})
    expect(validators['devices.unwatchList']({})).toEqual({})
    expect(validators['devices.unwatchList'](undefined)).toEqual({})
    expect(
      validators['devices.input']({
        deviceId: 'android:emulator-5554',
        sessionId: 's1',
        input: { type: 'text', text: '你好\nworld' },
      }).input,
    ).toEqual({ type: 'text', text: '你好\nworld' })
    expect(validators['devices.watchList']({})).toEqual({})
    expect(validators['devices.watchList'](undefined)).toEqual({})
    expect(validators['devices.unwatchList']({})).toEqual({})
    expect(validators['devices.unwatchList'](undefined)).toEqual({})
    expect(
      validators['devices.input']({
        deviceId: 'ios-sim:x',
        sessionId: 's1',
        input: { type: 'frameButton', name: 'volume-up', phase: 'down' },
      }).input,
    ).toEqual({ type: 'frameButton', name: 'volume-up', phase: 'down' })
  })

  it('refuses what is not a device, an input or in range', () => {
    const bad: [keyof typeof validators, unknown][] = [
      ['devices.watch', { deviceId: '/dev/disk0' }],
      ['devices.watch', { deviceId: 'ios-sim:a b' }],
      ['devices.watch', { deviceId: 'ios-sim:x', sessionId: 's1', extra: 1 }],
      [
        'devices.input',
        { deviceId: 'ios-sim:x', input: { type: 'touch', phase: 'begin', x: 2, y: 0 } },
      ],
      ['devices.input', { deviceId: 'ios-sim:x', input: { type: 'button', button: 'shutdown' } }],
      ['devices.input', { deviceId: 'ios-sim:x', input: { type: 'text', text: 'a\u001b[2J' } }],
      [
        'devices.input',
        { deviceId: 'ios-sim:x', input: { type: 'key', phase: 'down', code: 'a;b' } },
      ],
      ['devices.input', { deviceId: 'ios-sim:x', input: { type: 'shell', command: 'ls' } }],
      [
        'devices.input',
        { deviceId: 'ios-sim:x', input: { type: 'frameButton', name: '../x', phase: 'down' } },
      ],
      [
        'devices.input',
        { deviceId: 'ios-sim:x', input: { type: 'frameButton', name: 'power', phase: 'hold' } },
      ],
      [
        'devices.input',
        {
          deviceId: 'ios-sim:x',
          input: { type: 'frameButton', name: 'power', phase: 'up', usage: 48 },
        },
      ],
      ['devices.ack', { deviceId: 'ios-sim:x', sessionId: 's1', seq: -1 }],
      // Watching, acknowledging, input and screenshots name the session they act for.
      ['devices.watch', { deviceId: 'ios-sim:x' }],
      ['devices.ack', { deviceId: 'ios-sim:x', seq: 1 }],
      ['devices.input', { deviceId: 'ios-sim:x', input: { type: 'button', button: 'home' } }],
      ['devices.screenshot', { deviceId: 'ios-sim:x' }],
      ['devices.unwatch', { deviceId: 'ios-sim:x' }],
      ['devices.handBack', { deviceId: 'ios-sim:x' }],
      ['devices.stopAgent', { deviceId: 'ios-sim:x' }],
      ['devices.frame', { deviceId: 'ios-sim:x' }],
      ['devices.close', { deviceId: 'ios-sim:x', sessionId: 's1', shutdown: 'yes' }],
      ['devices.watchList', { extra: 1 }],
      ['devices.unwatchList', { extra: 1 }],
    ]
    for (const [method, params] of bad) {
      expect(() => validators[method](params), `${method} ${JSON.stringify(params)}`).toThrow(
        ValidationError,
      )
    }
  })
})

const EMULATOR: FoundDevice = {
  id: 'android:emulator-5554',
  platform: 'android',
  kind: 'emulator',
  name: 'Pixel 9',
  osVersion: '16',
  model: null,
  state: 'booted',
  connection: null,
  problems: [],
  target: 'emulator-5554',
}

const SIMULATOR: FoundDevice = {
  id: 'ios-sim:0E02CA7B-60D9-40F6-BCE1-C66A3DECAAEF',
  platform: 'ios',
  kind: 'simulator',
  name: 'iPhone 17',
  osVersion: '26.5',
  model: null,
  state: 'shutdown',
  connection: null,
  problems: [],
  target: '0E02CA7B-60D9-40F6-BCE1-C66A3DECAAEF',
}

const AVD: FoundDevice = {
  id: 'avd:Pixel_9_Pro',
  platform: 'android',
  kind: 'emulator',
  name: 'Pixel 9 Pro',
  osVersion: null,
  model: null,
  state: 'shutdown',
  connection: null,
  problems: [],
  target: 'Pixel_9_Pro',
}

const USERS_SIMULATOR: FoundDevice = {
  ...SIMULATOR,
  id: 'ios-sim:5A1F3C70-2B7E-4C8D-9E0A-1B2C3D4E5F60',
  name: 'iPad Air',
  state: 'booted',
  target: '5A1F3C70-2B7E-4C8D-9E0A-1B2C3D4E5F60',
}

let dataDir: string
let events: { port: string | null; event: DeviceEvent }[]
const managers: DeviceManager[] = []

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'kettu-devices-'))
  events = []
  fake.devices = [{ ...EMULATOR }, { ...AVD }, { ...SIMULATOR }, { ...USERS_SIMULATOR }]
  fake.avds = new Map([[EMULATOR.target, 'Pixel_9']])
  fake.drivers = []
  fake.starting = null
  fake.stopping = null
  fake.abortedActions = 0
  fake.abortGate = null
  fake.sendError = null
  fake.boots = []
  fake.shutdowns = []
  fake.shuttingDown = null
  fake.onShutdownStarted = null
  fake.bootedMeanwhile = false
  fake.booting = null
  fake.inBoot = 0
  fake.bootFails = false
  fake.physicalProbeResult = { ok: true }
  fake.physicalActionError = null
  fake.startFails = false
  fake.noEmulator = false
  fake.findToolsCalls = 0
  fake.findToolsPending = null
  fake.findToolsError = null
  fake.listCalls = 0
  fake.physicalIosCalls = 0
  fake.androidCalls = 0
  fake.simulatorsError = null
  fake.physicalIosError = null
  fake.androidError = null
  fake.env = {}
})

afterEach(async () => {
  await Promise.all(managers.splice(0).map((devices) => devices.dispose()))
  await rm(dataDir, { recursive: true, force: true })
})

/** A device host's devices; a second one on the same folder is the host after a restart. */
function manager(): DeviceManager {
  const devices = new DeviceManager({
    platform: 'darwin',
    dataDir,
    env: async () => ({}),
    resourcesPath: null,
    emit: (port, event) => events.push({ port, event }),
    log: () => undefined,
  })
  managers.push(devices)
  return devices
}

async function restart(devices: DeviceManager): Promise<DeviceManager> {
  managers.splice(managers.indexOf(devices), 1)
  await devices.dispose()
  return manager()
}

describe('device access by session', () => {
  const frames = (port: string) =>
    events.filter((sent) => sent.port === port && sent.event.type === 'device.frame').length

  async function refused(call: Promise<unknown> | (() => unknown)): Promise<void> {
    const error = await Promise.resolve()
      .then(() => (typeof call === 'function' ? call() : call))
      .then(
        () => null,
        (reason: unknown) => reason,
      )
    expect(error).toBeInstanceOf(DeviceError)
    expect((error as DeviceError).code).toBe('forbidden')
  }

  it('serves the screen, input and screenshots only to the session that holds the device', async () => {
    const devices = manager()
    await devices.open(EMULATOR.id, 's1')
    await devices.watch('own', EMULATOR.id, 's1')
    const driver = fake.drivers[0]!

    await refused(devices.watch('other', EMULATOR.id, 's2'))
    await refused(() => devices.input(EMULATOR.id, { type: 'button', button: 'home' }, 's2'))
    await refused(() => devices.ack('other', EMULATOR.id, 1, 's2'))
    await refused(devices.screenshot(EMULATOR.id, 's2'))
    expect(driver.sent).toEqual([])

    driver.events!.frame('key', new Uint8Array([1]))
    expect(frames('own')).toBe(1)
    expect(frames('other')).toBe(0)

    devices.input(EMULATOR.id, { type: 'button', button: 'home' }, 's1')
    devices.ack('own', EMULATOR.id, 1, 's1')
    expect(driver.sent).toEqual([{ type: 'button', button: 'home' }])
    expect(await devices.screenshot(EMULATOR.id, 's1')).toEqual(new Uint8Array([1]))
  })

  it('refuses a device no session holds', async () => {
    const devices = manager()
    await devices.list()
    await refused(devices.watch('port', EMULATOR.id, 's1'))
    await refused(devices.screenshot(EMULATOR.id, 's1'))
  })

  it('stops sending frames to a session once it lets go of the device', async () => {
    const devices = manager()
    await devices.open(EMULATOR.id, 's1')
    await devices.watch('own', EMULATOR.id, 's1')
    const driver = fake.drivers[0]!
    await devices.endSessions(['s1'])

    driver.events!.frame('key', new Uint8Array([1]))
    expect(frames('own')).toBe(0)
    await refused(() => devices.input(EMULATOR.id, { type: 'button', button: 'home' }, 's1'))
    expect(driver.sent).toEqual([])
  })
})

describe('devices a session holds', () => {
  /** More booted simulators the user started, enough to fill a session. */
  function simulators(count: number): FoundDevice[] {
    return Array.from({ length: count }, (_, index) => ({
      ...USERS_SIMULATOR,
      id: `ios-sim:EXTRA-${index}`,
      name: `Extra ${index}`,
      target: `EXTRA-${index}`,
    }))
  }

  it('gives a session at most four devices, and room again once it closes one', async () => {
    const extra = simulators(4)
    fake.devices.push(...extra)
    const devices = manager()
    for (const device of extra) await devices.open(device.id, 's1')

    await expect(devices.open(EMULATOR.id, 's1')).rejects.toMatchObject({
      code: 'busy',
      data: { limit: 4 },
    })
    expect(devices.holder(EMULATOR.id)).toBeNull()
    // One it already holds opens again, and another session has room of its own.
    await devices.open(extra[0]!.id, 's1')
    await devices.open(EMULATOR.id, 's2')
    await expect(devices.move(EMULATOR.id, 's1')).rejects.toMatchObject({
      code: 'busy',
      data: { limit: 4 },
    })
    expect(devices.holder(EMULATOR.id)).toBe('s2')

    await devices.close(extra[0]!.id, 's1', false)
    await devices.move(EMULATOR.id, 's1')
    expect(devices.holder(EMULATOR.id)).toBe('s1')
  })

  it('counts a booted emulator once, under its serial', async () => {
    const extra = simulators(3)
    fake.devices.push(...extra)
    const devices = manager()
    for (const device of extra) await devices.open(device.id, 's1')
    const opened = await devices.open(AVD.id, 's1')
    expect(opened.id).toBe('android:emulator-5556')
    await expect(devices.open(EMULATOR.id, 's1')).rejects.toMatchObject({
      code: 'busy',
      data: { limit: 4 },
    })
  })

  it('moves a device to another session, which alone is served from then on', async () => {
    const devices = manager()
    await devices.open(EMULATOR.id, 's1')
    await devices.watch('first', EMULATOR.id, 's1')
    const driver = fake.drivers[0]!
    await devices.begin(
      EMULATOR.id,
      { sessionId: 's1', agentName: 'Agent' },
      { deadline: Date.now() + 1_000 },
    )

    const moved = await devices.move(EMULATOR.id, 's2')
    expect(moved).toMatchObject({ sessionId: 's2', operator: null })
    expect(driver.stopped).toBe(false)
    driver.events!.frame('key', new Uint8Array([1]))
    expect(events.some((sent) => sent.port === 'first' && sent.event.type === 'device.frame')).toBe(
      false,
    )
    await expect(devices.watch('first', EMULATOR.id, 's1')).rejects.toMatchObject({
      code: 'forbidden',
    })
    await devices.watch('second', EMULATOR.id, 's2')
    devices.input(EMULATOR.id, { type: 'button', button: 'home' }, 's2')
    expect(driver.sent).toEqual([{ type: 'button', button: 'home' }])
  })

  it('keeps a moved simulator on until its new session lets it go', async () => {
    const devices = manager()
    await devices.open(SIMULATOR.id, 's1')
    await devices.move(SIMULATOR.id, 's2')
    await devices.endSessions(['s1'])
    expect(fake.shutdowns).toEqual([])

    const after = await restart(devices)
    await after.list()
    expect(after.holder(SIMULATOR.id)).toBe('s2')
    await after.close(SIMULATOR.id, 's2', false)
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
  })

  it('shuts a device down for its session alone, which keeps it to start again', async () => {
    const devices = manager()
    await devices.open(SIMULATOR.id, 's1')
    await expect(devices.shutdown(SIMULATOR.id, 's2')).rejects.toMatchObject({ code: 'forbidden' })
    expect(fake.shutdowns).toEqual([])

    await devices.shutdown(SIMULATOR.id, 's1')
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
    expect(devices.info(SIMULATOR.id)).toMatchObject({ sessionId: 's1', state: 'shutdown' })
    // Shut down already, so letting go of it shuts nothing down again.
    await devices.close(SIMULATOR.id, 's1', false)
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
  })

  it('keeps an emulator it shut down under its AVD, and lets go of one it did not start', async () => {
    const devices = manager()
    const opened = await devices.open(AVD.id, 's1')
    await devices.shutdown(opened.id, 's1')
    expect(fake.shutdowns).toEqual(['emulator-5556'])
    expect(devices.holder(opened.id)).toBeNull()
    expect(devices.info(AVD.id)).toMatchObject({ sessionId: 's1', state: 'shutdown' })

    await devices.open(EMULATOR.id, 's1')
    await devices.shutdown(EMULATOR.id, 's1')
    expect(fake.shutdowns).toEqual(['emulator-5556', EMULATOR.target])
    expect(devices.holder(EMULATOR.id)).toBeNull()
  })

  it("stops the other session's agent when its device is moved away", async () => {
    const host = startHost()
    const port = host.port()
    await host.call({ kind: 'open', sessionId: 's1', agentName: 'Agent', deviceId: EMULATOR.id })
    const acting = host.call({
      kind: 'action',
      sessionId: 's1',
      agentName: 'Agent',
      deviceId: EMULATOR.id,
      action: { type: 'snapshot' },
      projectPath: null,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    await port.request('devices.move', { deviceId: EMULATOR.id, sessionId: 's2' })
    expect(await acting).toMatchObject({ error: { code: 'stopped' } })
    expect(
      await host.call({
        kind: 'action',
        sessionId: 's1',
        agentName: 'Agent',
        deviceId: EMULATOR.id,
        action: { type: 'snapshot' },
        projectPath: null,
      }),
    ).toMatchObject({ error: { code: 'not_open' } })
  })
})

describe('device streams', () => {
  it('stops a stream whose watchers left while it started', async () => {
    const devices = manager()
    await devices.open(EMULATOR.id, 's1')
    let started!: () => void
    fake.starting = new Promise<void>((resolve) => (started = resolve))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const left = devices.watch('left', EMULATOR.id, 's1')
      const closed = devices.watch('closed', EMULATOR.id, 's1')
      for (let i = 0; i < 50 && !fake.drivers.some((driver) => driver.events); i++) {
        await Promise.resolve()
      }
      devices.unwatch('left', EMULATOR.id, 's1')
      devices.portClosed('closed')
      started()
      await Promise.all([left, closed])
      // Two watches at once share one capture.
      expect(fake.drivers).toHaveLength(1)

      fake.drivers[0]!.events!.frame('key', new Uint8Array([1]))
      expect(events.filter((sent) => sent.event.type === 'device.frame')).toEqual([])
      await vi.advanceTimersByTimeAsync(30_000)
      expect(fake.drivers[0]!.stopped).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops the driver and broadcasts an error when starting a stream fails', async () => {
    const devices = manager()
    await devices.open(EMULATOR.id, 's1')
    let failStart!: (error: Error) => void
    fake.starting = new Promise<void>((_resolve, reject) => (failStart = reject))

    const watching = devices.watch('p1', EMULATOR.id, 's1')
    for (let i = 0; i < 50 && fake.drivers.length === 0; i++) {
      await Promise.resolve()
    }
    expect(fake.drivers).toHaveLength(1)
    failStart(new DriverError('connect', 'connect failed'))

    await expect(watching).rejects.toMatchObject({
      code: 'unavailable',
      data: { reason: 'connect' },
    })
    expect(fake.drivers[0]!.stopped).toBe(true)
    expect(
      events.some(
        (sent) =>
          sent.port === 'p1' &&
          sent.event.type === 'device.stream' &&
          sent.event.deviceId === EMULATOR.id &&
          sent.event.state === 'error' &&
          sent.event.error === 'connect failed',
      ),
    ).toBe(true)
  })

  it('allows reopening a physical iOS stream after a start_timeout failure', async () => {
    const phone: FoundDevice = {
      id: 'ios:00008150-TIMEOUT-TEST',
      platform: 'ios',
      kind: 'physical',
      name: 'iPhone',
      osVersion: '18.5',
      model: 'iPhone17,1',
      state: 'connected',
      connection: 'usb',
      problems: [],
      target: '00008150-TIMEOUT-TEST',
    }
    fake.devices.push(phone)
    const devices = manager()
    await devices.open(phone.id, 's1')

    let failFirst!: (error: Error) => void
    fake.starting = new Promise<void>((_resolve, reject) => (failFirst = reject))
    const first = devices.watch('p1', phone.id, 's1')
    const concurrent = devices.watch('p2', phone.id, 's1')
    for (let i = 0; i < 50 && fake.drivers.length === 0; i++) {
      await Promise.resolve()
    }
    expect(fake.drivers).toHaveLength(1)
    failFirst(new DriverError('start_timeout', 'The phone screen did not start.'))

    await expect(first).rejects.toMatchObject({
      code: 'unavailable',
      data: { reason: 'start_timeout' },
    })
    await expect(concurrent).rejects.toMatchObject({
      code: 'unavailable',
      data: { reason: 'start_timeout' },
    })
    expect(fake.drivers[0]!.stopped).toBe(true)
    expect(devices.isWatched(phone.id)).toBe(false)

    // Retrying must start a fresh driver rather than reusing the timed-out startup promise.
    fake.starting = null
    await expect(devices.watch('p1', phone.id, 's1')).resolves.toEqual({ screen: null })
    expect(fake.drivers).toHaveLength(2)
    expect(fake.drivers[1]!.stopped).toBe(false)
    expect(devices.isWatched(phone.id)).toBe(true)
  })

  it('cleans up watcher registration and stops the stream when closed during ensureLive() (#11618)', async () => {
    let releaseEnv!: () => void
    let holdEnv = false
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir,
      env: async () => {
        if (holdEnv) {
          holdEnv = false
          await new Promise<void>((resolve) => {
            releaseEnv = resolve
          })
        }
        return {}
      },
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      log: () => undefined,
    })
    managers.push(devices)

    await devices.open(EMULATOR.id, 's1')
    holdEnv = true
    const watching = devices.watch('p1', EMULATOR.id, 's1')
    await vi.waitFor(() => expect(releaseEnv).toBeDefined())

    // Close the device before startLive() registers this.live.
    await devices.close(EMULATOR.id, 's1', false)
    releaseEnv()

    await expect(watching).rejects.toMatchObject({ code: 'forbidden' })
    expect(devices.isWatched(EMULATOR.id)).toBe(false)
    for (const driver of fake.drivers) {
      expect(driver.stopped).toBe(true)
    }
  })

  it('clears watcher registration and starts idle cleanup when moved during ensureLive() (#11618)', async () => {
    let releaseEnv!: () => void
    let holdEnv = false
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir,
      env: async () => {
        if (holdEnv) {
          holdEnv = false
          await new Promise<void>((resolve) => {
            releaseEnv = resolve
          })
        }
        return {}
      },
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      log: () => undefined,
    })
    managers.push(devices)

    await devices.open(EMULATOR.id, 's1')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      holdEnv = true
      const watching = devices.watch('p1', EMULATOR.id, 's1')
      for (let i = 0; i < 50 && !releaseEnv; i++) await Promise.resolve()
      expect(releaseEnv).toBeDefined()

      // Move to s2 before startLive() inserts into this.live, so dropWatchers cannot arm idle yet.
      await devices.move(EMULATOR.id, 's2')
      releaseEnv()

      await expect(watching).rejects.toMatchObject({ code: 'forbidden' })
      expect(devices.isWatched(EMULATOR.id)).toBe(false)
      expect(fake.drivers).toHaveLength(1)
      expect(fake.drivers[0]!.stopped).toBe(false)

      // Because no watcher attached, idle cleanup must stop the driver after IDLE_CAPTURE_MS.
      await vi.advanceTimersByTimeAsync(30_000)
      expect(fake.drivers[0]!.stopped).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears watcher registration and stops the stream when endSessions() runs during ensureLive() (#11618)', async () => {
    const devices = manager()
    await devices.open(EMULATOR.id, 's1')
    let started!: () => void
    fake.starting = new Promise<void>((resolve) => (started = resolve))

    const watching = devices.watch('p1', EMULATOR.id, 's1')
    for (let i = 0; i < 50 && fake.drivers.length === 0; i++) {
      await Promise.resolve()
    }
    expect(fake.drivers).toHaveLength(1)

    await devices.endSessions(['s1'])
    started()

    await expect(watching).rejects.toMatchObject({ code: 'forbidden' })
    expect(devices.isWatched(EMULATOR.id)).toBe(false)
    expect(fake.drivers[0]!.stopped).toBe(true)
  })

  it('does not leak a second driver when closed and reopened while startLive() awaits env() (#11618)', async () => {
    const envGates: Array<() => void> = []
    let holdEnv = false
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir,
      env: async () => {
        if (holdEnv) {
          await new Promise<void>((resolve) => {
            envGates.push(resolve)
          })
        }
        return {}
      },
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      log: () => undefined,
    })
    managers.push(devices)

    // 1. S1 opens and starts watch(); startLive #1 pauses at env().
    await devices.open(EMULATOR.id, 's1')
    holdEnv = true
    const firstWatch = devices.watch('p1', EMULATOR.id, 's1')
    await vi.waitFor(() => expect(envGates).toHaveLength(1))

    // 2. S1 closes the device before this.live is populated; stopLive clears ensuring.
    holdEnv = false
    await devices.close(EMULATOR.id, 's1', false)

    // 3. S2 immediately reopens and watches; startLive #2 pauses at env() too.
    await devices.open(EMULATOR.id, 's2')
    holdEnv = true
    const secondWatch = devices.watch('p2', EMULATOR.id, 's2')
    await vi.waitFor(() => expect(envGates).toHaveLength(2))
    holdEnv = false

    // 4. Resume startLive #1 first, then startLive #2.
    envGates[0]!()
    await expect(firstWatch).rejects.toMatchObject({ code: 'forbidden' })
    envGates[1]!()
    await secondWatch

    // Exactly one active driver may remain running; any earlier driver must not exist or be stopped.
    const activeDrivers = fake.drivers.filter((driver) => !driver.stopped)
    expect(activeDrivers).toHaveLength(1)
    expect(devices.isWatched(EMULATOR.id)).toBe(true)

    await devices.close(EMULATOR.id, 's2', false)
    expect(fake.drivers.every((driver) => driver.stopped)).toBe(true)
  })
})

describe('simulators the host booted', () => {
  it('shuts one down when its only tab closes, and leaves the one the user started on', async () => {
    const devices = manager()
    await devices.open(SIMULATOR.id, 's1')
    await devices.open(USERS_SIMULATOR.id, 's1')
    expect(fake.boots).toEqual([SIMULATOR.target])

    await devices.close(SIMULATOR.id, 's1', false)
    await devices.close(USERS_SIMULATOR.id, 's1', false)
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
  })

  it('shuts one down when the session holding it ends', async () => {
    const devices = manager()
    await devices.open(SIMULATOR.id, 's1')
    await devices.open(USERS_SIMULATOR.id, 's1')
    await devices.endSessions(['s1'])
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
  })

  it('remembers which it booted across a restart of the host', async () => {
    let devices = manager()
    await devices.open(SIMULATOR.id, 's1')
    await devices.open(USERS_SIMULATOR.id, 's2')
    devices = await restart(devices)

    await devices.close(SIMULATOR.id, 's1', false)
    await devices.endSessions(['s2'])
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
  })

  it('leaves one on that the user booted again after it was shut down', async () => {
    let devices = manager()
    await devices.open(SIMULATOR.id, 's1')
    // The user shuts it down while the session holds it, and later boots it themselves.
    fake.devices.find((device) => device.id === SIMULATOR.id)!.state = 'shutdown'
    await devices.list()
    fake.devices.find((device) => device.id === SIMULATOR.id)!.state = 'booted'
    devices = await restart(devices)

    await devices.close(SIMULATOR.id, 's1', false)
    expect(fake.shutdowns).toEqual([])
  })

  it('leaves one on that the user booted while the host was about to', async () => {
    const devices = manager()
    fake.bootedMeanwhile = true
    await devices.open(SIMULATOR.id, 's1')
    await devices.close(SIMULATOR.id, 's1', false)
    expect(fake.shutdowns).toEqual([])
  })

  /** Opens the simulator in `s1` with its boot held until the returned function lets it finish. */
  async function openWhileBooting(devices: DeviceManager): Promise<{
    opening: Promise<unknown>
    booted(): void
  }> {
    let booted!: () => void
    fake.booting = new Promise<void>((resolve) => (booted = resolve))
    const opening = devices.open(SIMULATOR.id, 's1').catch((error: unknown) => error)
    await vi.waitFor(() => expect(fake.inBoot).toBe(1))
    return { opening, booted }
  }

  it('shuts one down when its tab closes while it boots', async () => {
    const devices = manager()
    const { opening, booted } = await openWhileBooting(devices)
    await devices.close(SIMULATOR.id, 's1', false)
    expect(fake.shutdowns).toEqual([])

    booted()
    expect(((await opening) as DeviceError).data).toEqual({ reason: 'closed' })
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
    expect(devices.info(SIMULATOR.id)).toMatchObject({ sessionId: null, bootedByHost: false })
    await restart(devices)
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
  })

  it('lists one as booting until its boot is up, though simctl calls it booted before', async () => {
    const devices = manager()
    const { opening, booted } = await openWhileBooting(devices)
    expect(fake.devices.find((device) => device.id === SIMULATOR.id)!.state).toBe('booted')
    await devices.list()
    expect(devices.info(SIMULATOR.id)!.state).toBe('booting')

    booted()
    expect(await opening).toMatchObject({ state: 'booted', sessionId: 's1' })
  })

  it('shuts one down when the session holding it ends while it boots', async () => {
    const devices = manager()
    const { opening, booted } = await openWhileBooting(devices)
    await devices.endSessions(['s1'])
    booted()
    expect(await opening).toBeInstanceOf(DeviceError)
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
  })

  it('shuts one down once whose boot did not finish after its tab closed', async () => {
    fake.bootFails = true
    const devices = manager()
    const { opening, booted } = await openWhileBooting(devices)
    await devices.close(SIMULATOR.id, 's1', false)
    booted()
    expect(await opening).toBeInstanceOf(DeviceError)
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
  })

  it('keeps one on that its tab opened again while it booted, until that tab closes', async () => {
    const devices = manager()
    const { opening, booted } = await openWhileBooting(devices)
    await devices.close(SIMULATOR.id, 's1', false)
    const reopening = devices.open(SIMULATOR.id, 's1')
    booted()
    for (const open of [opening, reopening]) {
      expect(await open).toMatchObject({ sessionId: 's1', bootedByHost: true })
    }
    expect(fake.shutdowns).toEqual([])

    await devices.close(SIMULATOR.id, 's1', false)
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
  })
})

describe('devices that did not open (#9845)', () => {
  const saved = async (): Promise<Record<string, string>> => {
    const file = path.join(dataDir, 'state', 'device-leases.json')
    const text = await readFile(file, 'utf8').catch(() => '{"leases":{}}')
    return (JSON.parse(text) as { leases: Record<string, string> }).leases
  }

  /** The device is nobody's for every client and on disk, and another session can open it. */
  async function expectFree(devices: DeviceManager, id: string): Promise<void> {
    expect(devices.holder(id)).toBeNull()
    const lists = events.flatMap(({ event }) =>
      event.type === 'devices.changed' ? [event.devices] : [],
    )
    expect(lists.at(-1)!.find((device) => device.id === id)).toMatchObject({
      sessionId: null,
      state: 'shutdown',
    })
    fake.startFails = fake.bootFails = fake.noEmulator = false
    expect(await devices.open(id, 's2')).toMatchObject({ sessionId: 's2', state: 'booted' })
  }

  it('leaves an emulator to nobody when the SDK has no emulator program', async () => {
    fake.noEmulator = true
    const devices = manager()
    await expect(devices.open(AVD.id, 's1')).rejects.toMatchObject({ code: 'unavailable' })
    await expectFree(devices, AVD.id)
  })

  it.each([
    ['simulator', SIMULATOR.id],
    ['emulator', AVD.id],
  ])('frees the %s when it does not start', async (_, id) => {
    fake.startFails = true
    const devices = manager()
    await expect(devices.open(id, 's1')).rejects.toMatchObject({ code: 'unavailable' })
    await expectFree(devices, id)
  })

  it('shuts a simulator down whose boot timed out, and leaves it to nobody', async () => {
    fake.bootFails = true
    const devices = manager()
    await expect(devices.open(SIMULATOR.id, 's1')).rejects.toMatchObject({ code: 'unavailable' })
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
    expect(devices.info(SIMULATOR.id)!.bootedByHost).toBe(false)
    await expectFree(devices, SIMULATOR.id)
  })

  it('frees one that moved to another session while its boot failed', async () => {
    fake.bootFails = true
    let booted!: () => void
    fake.booting = new Promise<void>((resolve) => (booted = resolve))
    const devices = manager()
    const opening = devices.open(SIMULATOR.id, 's1').catch((error: unknown) => error)
    await vi.waitFor(() => expect(fake.inBoot).toBe(1))
    await devices.move(SIMULATOR.id, 's3')
    booted()
    expect(await opening).toBeInstanceOf(DeviceError)
    await expectFree(devices, SIMULATOR.id)
  })

  it('saves a device as held only once it is up', async () => {
    let booted!: () => void
    fake.booting = new Promise<void>((resolve) => (booted = resolve))
    const devices = manager()
    const opening = devices.open(SIMULATOR.id, 's1')
    await vi.waitFor(() => expect(fake.inBoot).toBe(1))
    await devices.open(USERS_SIMULATOR.id, 's1')
    await vi.waitFor(async () => expect(await saved()).toEqual({ [USERS_SIMULATOR.id]: 's1' }))
    booted()
    await opening
    await vi.waitFor(async () =>
      expect(await saved()).toEqual({ [USERS_SIMULATOR.id]: 's1', [SIMULATOR.id]: 's1' }),
    )
  })

  it('lets go at startup of what an earlier version left held and not running', async () => {
    const phone = 'ios:00008150-000000000000001C'
    const gone = 'android:emulator-5580'
    await mkdir(path.join(dataDir, 'state'), { recursive: true })
    await writeFile(
      path.join(dataDir, 'state', 'device-leases.json'),
      JSON.stringify({
        leases: {
          [SIMULATOR.id]: 's1',
          [AVD.id]: 's1',
          [gone]: 's1',
          [USERS_SIMULATOR.id]: 's1',
          [phone]: 's2',
        },
        booted: {},
      }),
    )
    const devices = manager()
    // The session's four places were all taken; two of them are free again.
    expect(await devices.open(EMULATOR.id, 's1')).toMatchObject({ sessionId: 's1' })
    expect(devices.holder(SIMULATOR.id)).toBeNull()
    expect(devices.holder(AVD.id)).toBeNull()
    // adb may be slow to list a running emulator, so one listing without it is not enough.
    expect(devices.holder(gone)).toBe('s1')
    const later = Date.now() + 5_000
    vi.spyOn(Date, 'now').mockReturnValue(later)
    await devices.list().finally(() => vi.mocked(Date.now).mockRestore())
    expect(devices.holder(gone)).toBeNull()
    const kept = { [USERS_SIMULATOR.id]: 's1', [EMULATOR.id]: 's1', [phone]: 's2' }
    await vi.waitFor(async () => expect(await saved()).toEqual(kept))
  })

  it('keeps what an earlier run left held while the devices cannot be listed', async () => {
    let devices = manager()
    await devices.open(SIMULATOR.id, 's1')
    devices = await restart(devices)
    fake.simulatorsError = new Error('simctl failed')
    await devices.list()
    await devices.list()
    expect(devices.holder(SIMULATOR.id)).toBe('s1')
  })
})

/** The device host as main runs it, its agent calls in and a port per client. */
function startHost(platform: NodeJS.Platform = 'darwin'): {
  call(request: DeviceCall): Promise<DeviceCallAnswer>
  port(device?: PortDevice | null): {
    request(method: string, params: unknown): Promise<unknown>
    close(): void
    events: DeviceEvent[]
  }
  /** A message from main, such as a turn that ended. */
  tell(message: MainToDeviceHost): void
  /** What the host told main besides its answers. */
  told: DeviceHostToMain[]
} {
  const answers = new Map<number, (answer: DeviceCallAnswer) => void>()
  const told: DeviceHostToMain[] = []
  let control: ((message: MainToDeviceHost) => void) | null = null
  const host: StartedDeviceHost = startDeviceHost({
    send: (message) => {
      if (message.type === 'device-host:answer') answers.get(message.callId)?.(message.answer)
      else told.push(message)
    },
    onMessage: (listener) => (control = listener),
  })
  control!({
    type: 'device-host:init',
    platform,
    appVersion: '0.0.0',
    locale: 'en',
    nodeRuntime: { command: 'node', env: {} },
    // No folder, so the leases stay in memory.
    dataDir: '',
    resourcesPath: null,
    allowDevices: true,
  })
  let calls = 0
  return {
    told,
    tell: (message) => control!(message),
    call: (request) =>
      new Promise((resolve) => {
        const callId = ++calls
        answers.set(callId, resolve)
        control!({ type: 'device-host:call', callId, call: request })
      }),
    port: (device: PortDevice | null = null) => {
      const waiting = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>()
      let toHost: ((data: unknown) => void) | null = null
      let onClose: (() => void) | null = null
      let closed = false
      let requests = 0
      const events: DeviceEvent[] = []
      const close = (): void => {
        if (closed) return
        closed = true
        onClose?.()
      }
      host.connect(
        {
          send: (message: FromPort<DeviceEvent>) => {
            if (message.type === 'event') events.push(message.event)
            if (message.type === 'response') waiting.get(message.id)?.resolve(message.result)
            if (message.type === 'error') waiting.get(message.id)?.reject(message.error)
          },
          onMessage: (listener) => (toHost = listener),
          onClose: (listener) => (onClose = listener),
          close,
        },
        device ? -1 : 1,
        device,
      )
      return {
        events,
        close,
        request: (method, params) =>
          new Promise((resolve, reject) => {
            const id = ++requests
            waiting.set(id, { resolve, reject })
            toHost!({ type: 'request', id, method, params })
          }),
      }
    },
  }
}

describe('emulators the host booted', () => {
  it('shuts one down when its only tab closes, and leaves the one the user started on', async () => {
    const devices = manager()
    const started = await devices.open(AVD.id, 's1')
    await devices.open(EMULATOR.id, 's1')
    expect(fake.boots).toEqual([AVD.target])

    await devices.close(started.id, 's1', false)
    await devices.close(EMULATOR.id, 's1', false)
    expect(fake.shutdowns).toEqual([started.id.slice('android:'.length)])
  })

  it('shuts one down when the session holding it ends', async () => {
    const devices = manager()
    const started = await devices.open(AVD.id, 's1')
    await devices.open(EMULATOR.id, 's1')
    await devices.endSessions(['s1'])
    expect(fake.shutdowns).toEqual([started.id.slice('android:'.length)])
  })

  it('remembers which it booted across a restart of the host', async () => {
    let devices = manager()
    const started = await devices.open(AVD.id, 's1')
    await devices.open(EMULATOR.id, 's2')
    devices = await restart(devices)

    await devices.close(started.id, 's1', false)
    await devices.endSessions(['s2'])
    expect(fake.shutdowns).toEqual([started.id.slice('android:'.length)])
  })

  it('still shuts one down that was offline for a while', async () => {
    const devices = manager()
    const started = await devices.open(AVD.id, 's1')
    const running = fake.devices.find((device) => device.id === started.id)!
    // adb lists an offline emulator without reading its AVD, so the AVD is listed as well.
    running.state = 'unavailable'
    fake.devices.push({ ...AVD })
    await devices.list()
    running.state = 'booted'
    fake.devices = fake.devices.filter((device) => device.id !== AVD.id)
    await devices.list()

    await devices.close(started.id, 's1', false)
    expect(fake.shutdowns).toEqual([started.id.slice('android:'.length)])
  })

  it('leaves one on that the user started again under the same serial', async () => {
    let devices = manager()
    const started = await devices.open(AVD.id, 's1')
    const serial = started.id.slice('android:'.length)
    // The user shuts it down while the session holds it, and later starts it themselves.
    fake.stopEmulator(serial)
    await devices.list()
    fake.runEmulator(AVD.target, serial)
    devices = await restart(devices)

    await devices.close(started.id, 's1', false)
    expect(fake.shutdowns).toEqual([])
  })

  const SERIAL = 'emulator-5556'

  /** Opens the AVD in `s1` with its boot held until the returned function lets it finish. */
  async function openWhileBooting(devices: DeviceManager): Promise<{
    opening: Promise<unknown>
    booted(): void
  }> {
    let booted!: () => void
    fake.booting = new Promise<void>((resolve) => (booted = resolve))
    const opening = devices.open(AVD.id, 's1').catch((error: unknown) => error)
    await vi.waitFor(() => expect(fake.inBoot).toBe(1))
    return { opening, booted }
  }

  it('shuts one down when its tab closes while it boots', async () => {
    const devices = manager()
    const { opening, booted } = await openWhileBooting(devices)
    await devices.close(AVD.id, 's1', false)
    expect(fake.shutdowns).toEqual([])

    booted()
    expect(((await opening) as DeviceError).data).toEqual({ reason: 'closed' })
    expect(fake.shutdowns).toEqual([SERIAL])
    expect(devices.holder(`android:${SERIAL}`)).toBeNull()
    expect(devices.info(AVD.id)).toMatchObject({ sessionId: null, state: 'shutdown' })
  })

  it('shuts one down when the session holding it ends while it boots', async () => {
    const devices = manager()
    const { opening, booted } = await openWhileBooting(devices)
    await devices.endSessions(['s1'])
    booted()
    expect(((await opening) as DeviceError).data).toEqual({ reason: 'closed' })
    expect(fake.shutdowns).toEqual([SERIAL])
    expect(devices.holder(`android:${SERIAL}`)).toBeNull()
  })

  it('keeps one on whose session still holds it when it is up, under its serial', async () => {
    const devices = manager()
    const { opening, booted } = await openWhileBooting(devices)
    booted()
    expect(await opening).toMatchObject({
      id: `android:${SERIAL}`,
      sessionId: 's1',
      bootedByHost: true,
    })
    expect(devices.holder(AVD.id)).toBeNull()
    expect(fake.shutdowns).toEqual([])

    await devices.close(`android:${SERIAL}`, 's1', false)
    expect(fake.shutdowns).toEqual([SERIAL])
  })

  it('boots one once for a tab that opened it again while it booted', async () => {
    const devices = manager()
    const { opening, booted } = await openWhileBooting(devices)
    await devices.close(AVD.id, 's1', false)
    const reopening = devices.open(AVD.id, 's1')
    booted()
    for (const open of [opening, reopening]) {
      expect(await open).toMatchObject({ id: `android:${SERIAL}`, sessionId: 's1' })
    }
    expect(fake.boots).toEqual([AVD.target])
    expect(fake.shutdowns).toEqual([])
  })
})

describe('device operations by session', () => {
  it('lets only the session holding a device take it over, hand it back or take its frames', async () => {
    const host = startHost()
    const own = host.port()
    const other = host.port()
    expect(
      await host.call({ kind: 'open', sessionId: 's1', agentName: 'Agent', deviceId: EMULATOR.id }),
    ).toHaveProperty('result')
    const acting = host.call({
      kind: 'action',
      sessionId: 's1',
      agentName: 'Agent',
      deviceId: EMULATOR.id,
      action: { type: 'snapshot' },
      projectPath: null,
    })

    const asOther: [string, Record<string, unknown>][] = [
      ['devices.takeOver', {}],
      ['devices.stopAgent', {}],
      ['devices.handBack', {}],
      ['devices.frame', {}],
      ['devices.ack', { seq: 1 }],
      ['devices.unwatch', {}],
    ]
    for (const [method, params] of asOther) {
      await expect(
        other.request(method, { deviceId: EMULATOR.id, sessionId: 's2', ...params }),
        method,
      ).rejects.toMatchObject({ code: 'forbidden' })
    }
    const running = await Promise.race([
      acting,
      new Promise((resolve) => setTimeout(() => resolve('running'), 20)),
    ])
    expect(running).toBe('running')

    await own.request('devices.takeOver', { deviceId: EMULATOR.id, sessionId: 's1' })
    await own.request('devices.handBack', { deviceId: EMULATOR.id, sessionId: 's1' })
    await own.request('devices.frame', { deviceId: EMULATOR.id, sessionId: 's1' })
    await own.request('devices.unwatch', { deviceId: EMULATOR.id, sessionId: 's1' })
  })
})

describe('who uses a device in a turn', () => {
  const tap = (sessionId = 's1'): DeviceCall => ({
    kind: 'action',
    sessionId,
    agentName: 'Agent',
    deviceId: EMULATOR.id,
    action: { type: 'tap', x: 10, y: 20 },
    projectPath: null,
  })
  const settled = (call: Promise<unknown>) =>
    Promise.race([call, new Promise((resolve) => setTimeout(() => resolve('waiting'), 20))])

  async function opened() {
    const host = startHost()
    const port = host.port()
    await host.call({ kind: 'open', sessionId: 's1', agentName: 'Agent', deviceId: EMULATOR.id })
    await port.request('devices.watch', { deviceId: EMULATOR.id, sessionId: 's1' })
    const input = (input: DeviceInput) =>
      port.request('devices.input', { deviceId: EMULATOR.id, sessionId: 's1', input })
    const latest = () =>
      port.events
        .flatMap((event) => (event.type === 'devices.changed' ? [event.devices] : []))
        .at(-1)
        ?.find((device) => device.id === EMULATOR.id)
    return { host, port, input, latest, driver: fake.drivers.at(-1)! }
  }

  const home: DeviceInput = { type: 'button', button: 'home' }
  const scroll: DeviceInput = { type: 'scroll', x: 0.5, y: 0.5, dx: 0, dy: 40 }

  it('holds all user input including scroll from the first call to the end of the turn', async () => {
    const { host, input, latest, driver } = await opened()
    await input(home)
    expect(driver.sent).toEqual([home])

    expect(await host.call(tap())).toHaveProperty('result')
    expect(latest()?.operator).toMatchObject({
      sessionId: 's1',
      user: false,
      control: { kind: 'agent', acting: false },
    })
    await input(home)
    await input(scroll)
    expect(driver.sent).toEqual([home])

    host.tell({ type: 'device-host:turn-ended', sessionId: 's2' })
    await input(home)
    await input(scroll)
    expect(driver.sent).toEqual([home])

    host.tell({ type: 'device-host:turn-ended', sessionId: 's1' })
    expect(latest()?.operator).toBeNull()
    await input(home)
    await input(scroll)
    expect(driver.sent).toEqual([home, home, scroll])
  })

  it('gives the device to the user only on Take over, until they hand it back', async () => {
    const { host, port, input, latest, driver } = await opened()
    await host.call(tap())
    const ids = { deviceId: EMULATOR.id, sessionId: 's1' }

    await port.request('devices.takeOver', ids)
    expect(latest()?.operator).toMatchObject({ user: true, control: { kind: 'you' } })
    await input(home)
    expect(driver.sent).toEqual([home])

    await port.request('devices.handBack', ids)
    expect(latest()?.operator).toMatchObject({ user: false, control: { kind: 'agent' } })
    await input(home)
    expect(driver.sent).toEqual([home])
    expect(host.told.filter((message) => message.type === 'device-host:handed-back')).toEqual([
      expect.objectContaining({ sessionId: 's1' }),
    ])
  })

  it("keeps the agent's calls waiting while the user has the device, and goes on after", async () => {
    const { host, port } = await opened()
    await host.call(tap())
    const ids = { deviceId: EMULATOR.id, sessionId: 's1' }
    await port.request('devices.takeOver', ids)

    const waiting = host.call(tap())
    expect(await settled(waiting)).toBe('waiting')
    await port.request('devices.handBack', ids)
    expect(await waiting).toMatchObject({ result: { text: 'Did tap.' } })
  })

  it('ends a waiting call when the turn ends, and frees the device', async () => {
    const { host, port, latest } = await opened()
    await host.call(tap())
    await port.request('devices.takeOver', { deviceId: EMULATOR.id, sessionId: 's1' })

    const waiting = host.call(tap())
    expect(await settled(waiting)).toBe('waiting')
    host.tell({ type: 'device-host:turn-ended', sessionId: 's1' })
    expect(await waiting).toMatchObject({ error: { code: 'stopped' } })
    expect(latest()?.operator).toBeNull()
  })

  it('ends a waiting call when the device moves to another session', async () => {
    const { host, port } = await opened()
    await host.call(tap())
    await port.request('devices.takeOver', { deviceId: EMULATOR.id, sessionId: 's1' })

    const waiting = host.call(tap())
    expect(await settled(waiting)).toBe('waiting')
    await port.request('devices.move', { deviceId: EMULATOR.id, sessionId: 's2' })
    expect(await waiting).toMatchObject({ error: { code: 'not_open' } })
  })

  it('returns a waiting call before the time limit, which the agent calls again to wait on', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      const devices = manager()
      await devices.open(EMULATOR.id, 's1')
      const turn = { sessionId: 's1', agentName: 'Agent' }
      ;(await devices.begin(EMULATOR.id, turn, { deadline: Date.now() + 1_000 }))()
      expect(devices.takeOver(EMULATOR.id, 's1')).toBe(true)

      const waiting = devices.begin(EMULATOR.id, turn, { deadline: Date.now() + 45_000 })
      const outcome = waiting.then(
        () => 'acted',
        (error: unknown) => (error as { reason?: string }).reason,
      )
      await vi.advanceTimersByTimeAsync(45_000)
      expect(await outcome).toBe('held')
      expect(devices.control(EMULATOR.id)).toMatchObject({ kind: 'you' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells the screen where the agent tapped', async () => {
    const { host, port } = await opened()
    await host.call(tap())
    // A device that streams no picture yet cannot place the tap, so it flares as a whole.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(port.events).toContainEqual({
      type: 'device.act',
      deviceId: EMULATOR.id,
      at: null,
    })
  })
})

describe('the app an agent installs (#10564)', () => {
  async function installed(
    platform: NodeJS.Platform,
    projectPath: string | null,
    path: string,
  ): Promise<string> {
    fake.devices.push({ ...EMULATOR })
    fake.installs.length = 0
    const host = startHost(platform)
    const agent = { sessionId: 's1', agentName: 'Agent', deviceId: EMULATOR.id }
    await host.call({ kind: 'open', ...agent })
    const action = { type: 'install' as const, path }
    await host.call({ kind: 'action', ...agent, action, projectPath })
    expect(fake.installs).toHaveLength(1)
    return fake.installs[0]!
  }

  it.each([
    String.raw`C:\tmp\app.apk`,
    'C:/tmp/app.apk',
    String.raw`\\server\share\app.apk`,
    String.raw`\\?\C:\tmp\app.apk`,
  ])('hands on the absolute Windows path %s as it is', async (path) => {
    expect(await installed('win32', String.raw`C:\proj\demo`, path)).toBe(path)
    expect(await installed('win32', null, path)).toBe(path)
  })

  it('finds a relative path in the project', async () => {
    const windows = String.raw`C:\proj\demo\build\app.apk`
    expect(await installed('win32', String.raw`C:\proj\demo`, 'build/app.apk')).toBe(windows)
    expect(await installed('linux', '/proj/demo', 'build/app.apk')).toBe('/proj/demo/build/app.apk')
    expect(await installed('linux', '/proj/demo', '../app.apk')).toBe('/proj/app.apk')
    expect(await installed('linux', null, 'build/app.apk')).toBe('build/app.apk')
  })

  it('goes by the paths of the computer it runs on', async () => {
    expect(await installed('darwin', '/proj/demo', '/tmp/app.apk')).toBe('/tmp/app.apk')
    expect(await installed('linux', '/proj/demo', 'C:/app.apk')).toBe('/proj/demo/C:/app.apk')
  })
})

describe('physical iPhone runner status from agent calls', () => {
  const IPHONE: FoundDevice = {
    id: 'ios:00008150-000125C03AE2401C',
    platform: 'ios',
    kind: 'physical',
    name: 'My iPhone',
    osVersion: '26.3.1',
    model: 'iPhone Air',
    state: 'connected',
    connection: 'usb',
    problems: [],
    target: '00008150-000125C03AE2401C',
  }

  it('updates setup problems when a physical iPhone action fails and clears them on success', async () => {
    fake.devices.push({ ...IPHONE })
    fake.env = { AGENT_DEVICE_IOS_TEAM_ID: 'TEAM123456' }
    fake.physicalProbeResult = {
      ok: false,
      problem: 'runner-untrusted',
      message: 'not explicitly trusted',
    }
    const host = startHost()
    const port = host.port()
    const latest = () =>
      port.events
        .flatMap((event) => (event.type === 'devices.changed' ? [event.devices] : []))
        .at(-1)
        ?.find((device) => device.id === IPHONE.id)

    await host.call({ kind: 'open', sessionId: 's1', agentName: 'Agent', deviceId: IPHONE.id })
    await vi.waitFor(() =>
      expect(latest()?.problems).toEqual(['runner-untrusted', 'ui-automation-off']),
    )

    fake.physicalActionError = {
      problem: 'ui-automation-off',
      message: 'Enable UI Automation is off',
    }
    expect(
      await host.call({
        kind: 'action',
        sessionId: 's1',
        agentName: 'Agent',
        deviceId: IPHONE.id,
        action: { type: 'snapshot' },
        projectPath: null,
      }),
    ).toMatchObject({ error: { code: 'failed' } })
    expect(latest()?.problems).toEqual(['ui-automation-off'])

    fake.physicalActionError = null
    expect(
      await host.call({
        kind: 'action',
        sessionId: 's1',
        agentName: 'Agent',
        deviceId: IPHONE.id,
        action: { type: 'snapshot' },
        projectPath: null,
      }),
    ).toMatchObject({ result: { text: 'Did snapshot.' } })
    expect(latest()?.problems).toEqual([])
  })
})

describe('DeviceManager agent-device cleanup hooks', () => {
  it('invokes closeAgentDevice, endAgentSessions and disposeAgent during lifecycle cleanup', async () => {
    fake.devices.push({ ...EMULATOR })
    const closed: Array<[string, string]> = []
    const ended: string[][] = []
    let disposed = 0
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir: null,
      env: async () => fake.env,
      resourcesPath: null,
      emit: () => {},
      closeAgentDevice: async (sessionId, deviceId) => {
        closed.push([sessionId, deviceId])
      },
      endAgentSessions: async (sessionIds) => {
        ended.push([...sessionIds])
      },
      disposeAgent: async () => {
        disposed += 1
      },
      log: () => {},
    })
    managers.push(devices)

    await devices.open(EMULATOR.id, 's1')
    await devices.close(EMULATOR.id, 's1', false)
    expect(closed).toEqual([['s1', EMULATOR.id]])

    await devices.open(EMULATOR.id, 's2')
    await devices.endSessions(['s2'])
    expect(ended).toEqual([['s2']])

    await devices.dispose()
    expect(disposed).toBe(1)
  })

  it('does not shut down a simulator reopened by another session during close teardown (#6158)', async () => {
    let releaseClose!: () => void
    let closeEntered!: () => void
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve
    })
    const entered = new Promise<void>((resolve) => {
      closeEntered = resolve
    })
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir,
      env: async () => fake.env,
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      closeAgentDevice: async (sessionId) => {
        if (sessionId === 'A') {
          closeEntered()
          await closeGate
        }
      },
      log: () => {},
    })
    managers.push(devices)

    // Case 1: explicit shutdown=true on an already-booted simulator.
    await devices.open(USERS_SIMULATOR.id, 'A')
    const closingA = devices.close(USERS_SIMULATOR.id, 'A', true)
    await entered

    const openedB = await devices.open(USERS_SIMULATOR.id, 'B')
    expect(openedB.state).toBe('booted')
    expect(devices.holder(USERS_SIMULATOR.id)).toBe('B')

    releaseClose()
    await closingA
    expect(fake.shutdowns).toEqual([])
    expect(devices.holder(USERS_SIMULATOR.id)).toBe('B')
    expect(devices.info(USERS_SIMULATOR.id)?.state).toBe('booted')
  })

  it('preserves host-booted ownership when another session reopens during close or endSessions (#6158)', async () => {
    let releaseClose!: () => void
    let closeEntered!: () => void
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve
    })
    const entered = new Promise<void>((resolve) => {
      closeEntered = resolve
    })
    let releaseEnd!: () => void
    let endEntered!: () => void
    const endGate = new Promise<void>((resolve) => {
      releaseEnd = resolve
    })
    const endStarted = new Promise<void>((resolve) => {
      endEntered = resolve
    })
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir,
      env: async () => fake.env,
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      closeAgentDevice: async (sessionId) => {
        if (sessionId === 'A') {
          closeEntered()
          await closeGate
        }
      },
      endAgentSessions: async (sessionIds) => {
        if (sessionIds.includes('B')) {
          endEntered()
          await endGate
        }
      },
      log: () => {},
    })
    managers.push(devices)

    // Host boots SIMULATOR for session A.
    await devices.open(SIMULATOR.id, 'A')
    expect(fake.boots).toEqual([SIMULATOR.target])

    // Session A starts closing (shutdown=false, host-booted); session B reopens mid-teardown.
    const closingA = devices.close(SIMULATOR.id, 'A', false)
    await entered
    const openedB = await devices.open(SIMULATOR.id, 'B')
    expect(openedB.state).toBe('booted')
    expect(openedB.bootedByHost).toBe(true)
    releaseClose()
    await closingA
    expect(fake.shutdowns).toEqual([])
    expect(devices.holder(SIMULATOR.id)).toBe('B')
    expect(devices.info(SIMULATOR.id)?.state).toBe('booted')

    // Session B ends via endSessions while session C reopens mid-teardown.
    const endingB = devices.endSessions(['B'])
    await endStarted
    const openedC = await devices.open(SIMULATOR.id, 'C')
    expect(openedC.state).toBe('booted')
    expect(openedC.bootedByHost).toBe(true)
    releaseEnd()
    await endingB
    expect(fake.shutdowns).toEqual([])
    expect(devices.holder(SIMULATOR.id)).toBe('C')
    expect(devices.info(SIMULATOR.id)?.state).toBe('booted')

    // Sequential close by final holder C shuts the host-booted simulator down cleanly.
    await devices.close(SIMULATOR.id, 'C', false)
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
    expect(devices.holder(SIMULATOR.id)).toBeNull()
    expect(devices.info(SIMULATOR.id)?.state).toBe('shutdown')
  })

  it('waits for an in-flight simulator shutdown before a new session reopens and boots it (#6158)', async () => {
    let releaseShutdown!: () => void
    let shutdownStarted!: () => void
    fake.shuttingDown = new Promise<void>((resolve) => {
      releaseShutdown = resolve
    })
    const started = new Promise<void>((resolve) => {
      shutdownStarted = resolve
    })
    fake.onShutdownStarted = () => shutdownStarted()

    const devices = manager()
    await devices.open(SIMULATOR.id, 'A')
    expect(fake.boots).toEqual([SIMULATOR.target])

    // Start A's close and pause once shutdownSimulator is already executing.
    const closingA = devices.close(SIMULATOR.id, 'A', true)
    await started

    // B opens while shutdownSimulator is still running: must wait for power-off then reboot.
    const openingB = devices.open(SIMULATOR.id, 'B')
    releaseShutdown()
    fake.shuttingDown = null

    const [openedB] = await Promise.all([openingB, closingA])
    expect(fake.shutdowns).toEqual([SIMULATOR.target])
    expect(fake.boots).toEqual([SIMULATOR.target, SIMULATOR.target])
    expect(openedB.state).toBe('booted')
    expect(devices.holder(SIMULATOR.id)).toBe('B')
  })
})

describe('device list polling with remote capabilities', () => {
  const LEGACY_DEVICE: PortDevice = {
    id: '1'.repeat(32),
    name: 'Legacy Phone',
  }
  const WATCH_DEVICE_A: PortDevice = {
    id: '2'.repeat(32),
    name: 'Web Client A',
    deviceListWatch: true,
  }
  const WATCH_DEVICE_B: PortDevice = {
    id: '3'.repeat(32),
    name: 'Web Client B',
    deviceListWatch: true,
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps polling for legacy paired clients while their port is open and stops on close', async () => {
    vi.useFakeTimers()
    const host = startHost()
    host.tell({ type: 'device-host:windows-visible', visible: false })

    const legacy = host.port(LEGACY_DEVICE)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(fake.listCalls).toBe(1)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(fake.listCalls).toBe(2)

    legacy.close()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(fake.listCalls).toBe(2)
  })

  it('polls for device-list-watch clients only while actively watching and cleans up on unwatch, close, and allow-devices off', async () => {
    vi.useFakeTimers()
    const host = startHost()
    host.tell({ type: 'device-host:windows-visible', visible: false })

    const remoteA = host.port(WATCH_DEVICE_A)
    const remoteB = host.port(WATCH_DEVICE_B)

    // Opening ports or doing a one-shot list does not start periodic polling.
    await remoteA.request('devices.list', {})
    expect(fake.listCalls).toBe(1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(fake.listCalls).toBe(1)

    // Starting watch on remoteA starts polling even while desktop windows are hidden.
    await remoteA.request('devices.watchList', {})
    await vi.advanceTimersByTimeAsync(5_000)
    expect(fake.listCalls).toBe(2)

    // Second watcher keeps polling active when the first unwatches.
    await remoteB.request('devices.watchList', {})
    await remoteA.request('devices.unwatchList', {})
    await vi.advanceTimersByTimeAsync(5_000)
    expect(fake.listCalls).toBe(3)

    // Closing the last watching remote port stops polling automatically.
    remoteB.close()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(fake.listCalls).toBe(3)

    // Disabling allow-devices closes remote ports and clears their watch state.
    await remoteA.request('devices.watchList', {})
    await vi.advanceTimersByTimeAsync(5_000)
    expect(fake.listCalls).toBe(4)
    host.tell({ type: 'device-host:allow-devices', allowed: false })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(fake.listCalls).toBe(4)
  })

  it('separates local window visibility from remote list watchers', async () => {
    vi.useFakeTimers()
    const host = startHost()
    const local = host.port()
    const remote = host.port(WATCH_DEVICE_A)

    await local.request('devices.watchList', {})
    await vi.advanceTimersByTimeAsync(5_000)
    expect(fake.listCalls).toBe(1)

    // Hiding desktop windows pauses local polling when no remote client is watching.
    host.tell({ type: 'device-host:windows-visible', visible: false })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(fake.listCalls).toBe(1)

    // A remote watcher polls while desktop windows remain hidden.
    await remote.request('devices.watchList', {})
    await vi.advanceTimersByTimeAsync(5_000)
    expect(fake.listCalls).toBe(2)

    // Unwatching locally then showing desktop windows does not trigger a local catch-up refresh.
    await local.request('devices.unwatchList', {})
    host.tell({ type: 'device-host:windows-visible', visible: true })
    await Promise.resolve()
    expect(fake.listCalls).toBe(2)

    await remote.request('devices.unwatchList', {})
    await vi.advanceTimersByTimeAsync(15_000)
    expect(fake.listCalls).toBe(2)

    local.close()
    remote.close()
  })
})

describe('DeviceManager per-provider failure backoff and log deduplication (#6523)', () => {
  // Step one 5s interval at a time and drain the full async chain of runList() -> refresh() ->
  // finally { this.listing = null } before the next tick or assertion inspects call counts/logs.
  const advancePollTicks = async (ticks = 1): Promise<void> => {
    for (let i = 0; i < ticks; i++) {
      await vi.advanceTimersByTimeAsync(5_000)
      for (let j = 0; j < 16; j++) await Promise.resolve()
    }
  }

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('applies exponential backoff and log deduplication to failing providers without starving healthy ones', async () => {
    vi.useFakeTimers()
    const logs: string[] = []
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir: null,
      env: async () => ({}),
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      log: (message) => logs.push(message),
    })
    managers.push(devices)

    fake.simulatorsError = new Error('CoreSimulatorService unavailable')
    devices.setPolling(true)

    // Tick 1 at t=5s: simulators fails (failure #1 -> 10s backoff, nextAttemptAt = 15s), logs once.
    await advancePollTicks(1)
    expect(fake.listCalls).toBe(1)
    expect(fake.androidCalls).toBe(1)
    expect(fake.physicalIosCalls).toBe(1)
    expect(logs).toEqual(['Cannot list simulators: Error: CoreSimulatorService unavailable'])

    // Tick 2 at t=10s: simulators is skipped due to backoff, while android & physicalIos keep polling.
    await advancePollTicks(1)
    expect(fake.listCalls).toBe(1)
    expect(fake.androidCalls).toBe(2)
    expect(fake.physicalIosCalls).toBe(2)
    expect(logs).toHaveLength(1)

    // Tick 3 at t=15s: simulators retries (failure #2 -> 20s backoff, nextAttemptAt = 35s), identical error deduplicated.
    await advancePollTicks(1)
    expect(fake.listCalls).toBe(2)
    expect(fake.androidCalls).toBe(3)
    expect(logs).toHaveLength(1)

    // Ticks at t=20s, 25s, 30s: simulators remains backed off.
    await advancePollTicks(3)
    expect(fake.listCalls).toBe(2)
    expect(fake.androidCalls).toBe(6)

    // Tick at t=35s: simulators retries with a DIFFERENT error -> logged once, failure #3 -> 40s backoff (nextAttemptAt = 75s).
    fake.simulatorsError = new Error('Xcode license agreement required')
    await advancePollTicks(1)
    expect(fake.listCalls).toBe(3)
    expect(logs).toEqual([
      'Cannot list simulators: Error: CoreSimulatorService unavailable',
      'Cannot list simulators: Error: Xcode license agreement required',
    ])

    // Recovery at t=75s: simulators succeeds -> logs recovery and resets backoff to normal 5s polling.
    fake.simulatorsError = null
    await advancePollTicks(8)
    expect(fake.listCalls).toBe(4)
    expect(logs.at(-1)).toBe('Listed simulators again after 3 failures')

    // Next 5s tick polls simulators normally again.
    await advancePollTicks(1)
    expect(fake.listCalls).toBe(5)

    // A later failure after recovery logs once again (dedup state was reset).
    fake.simulatorsError = new Error('Xcode license agreement required')
    await advancePollTicks(1)
    expect(fake.listCalls).toBe(6)
    expect(logs.at(-1)).toBe('Cannot list simulators: Error: Xcode license agreement required')
  })

  it('bypasses active backoff on explicit list() refresh and resets backoff upon recovery', async () => {
    vi.useFakeTimers()
    const logs: string[] = []
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir: null,
      env: async () => ({}),
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      log: (message) => logs.push(message),
    })
    managers.push(devices)

    fake.simulatorsError = new Error('CoreSimulatorService unavailable')
    devices.setPolling(true)

    // First poll fails -> enters 10s backoff.
    await advancePollTicks(1)
    expect(fake.listCalls).toBe(1)

    // Service recovers and user triggers explicit list() before backoff expires.
    fake.simulatorsError = null
    const listed = await devices.list()
    expect(fake.listCalls).toBe(2)
    expect(listed.some((device) => device.kind === 'simulator')).toBe(true)
    expect(logs.at(-1)).toBe('Listed simulators again after 1 failure')

    // Subsequent 5s poll runs without backoff.
    await advancePollTicks(1)
    expect(fake.listCalls).toBe(3)
  })
})

describe('DeviceManager provider failure state preservation (#7609)', () => {
  const IPHONE: FoundDevice = {
    id: 'ios:00008150-000125C03AE2401C',
    platform: 'ios',
    kind: 'physical',
    name: 'My iPhone',
    osVersion: '26.3.1',
    model: 'iPhone Air',
    state: 'connected',
    connection: 'usb',
    problems: [],
    target: '00008150-000125C03AE2401C',
  }

  const advancePollTicks = async (ticks = 1): Promise<void> => {
    for (let i = 0; i < ticks; i++) {
      await vi.advanceTimersByTimeAsync(5_000)
      for (let j = 0; j < 16; j++) await Promise.resolve()
    }
  }

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('preserves cached devices, active streams, host-booted state and verified iOS runner across transient failures and backoff windows', async () => {
    vi.useFakeTimers()
    fake.devices.push({ ...IPHONE })
    let findTeamCalls = 0
    let probeCalls = 0
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir: null,
      env: async () => ({}),
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      findIosSigningTeam: async () => {
        findTeamCalls += 1
        return 'TEAM123456'
      },
      probeIosRunner: async () => {
        probeCalls += 1
        return { ok: true }
      },
      log: () => undefined,
    })
    managers.push(devices)

    // Discover devices, boot a simulator, open & stream both physical iOS and Android devices.
    await devices.open(SIMULATOR.id, 's1')
    await devices.open(IPHONE.id, 's1')
    await devices.open(EMULATOR.id, 's1')
    await devices.watch('p1', IPHONE.id, 's1')
    await devices.watch('p1', EMULATOR.id, 's1')
    for (let i = 0; i < 8; i++) await Promise.resolve()

    const iphoneDriver = fake.drivers.find((driver) => driver.target === IPHONE.target)!
    const androidDriver = fake.drivers.find((driver) => driver.target === EMULATOR.target)!
    expect(iphoneDriver.stopped).toBe(false)
    expect(androidDriver.stopped).toBe(false)
    expect(probeCalls).toBe(1)
    expect(devices.info(IPHONE.id)?.problems).toEqual([])
    expect(devices.info(SIMULATOR.id)?.bootedByHost).toBe(true)

    const baselineListCalls = fake.listCalls
    const baselinePhysicalCalls = fake.physicalIosCalls
    const baselineAndroidCalls = fake.androidCalls
    const baselineTeamCalls = findTeamCalls
    const baselineEvents = events.length

    fake.simulatorsError = new Error('simctl timed out')
    fake.physicalIosError = new Error('devicectl timed out')
    fake.androidError = new Error('adb timed out')
    devices.setPolling(true)

    // Tick 1 (t=5s): transient failure enters 10s backoff without clearing devices, streams, or runner state.
    await advancePollTicks(1)
    expect(fake.listCalls).toBe(baselineListCalls + 1)
    expect(fake.physicalIosCalls).toBe(baselinePhysicalCalls + 1)
    expect(fake.androidCalls).toBe(baselineAndroidCalls + 1)
    expect(findTeamCalls).toBe(baselineTeamCalls)
    expect(devices.info(SIMULATOR.id)).toMatchObject({ state: 'booted', bootedByHost: true })
    expect(devices.info(USERS_SIMULATOR.id)).not.toBeNull()
    expect(devices.info(IPHONE.id)).toMatchObject({ state: 'connected', problems: [] })
    expect(devices.info(EMULATOR.id)).toMatchObject({ state: 'booted' })
    expect(devices.info(AVD.id)).not.toBeNull()
    expect(iphoneDriver.stopped).toBe(false)
    expect(androidDriver.stopped).toBe(false)
    expect(events.slice(baselineEvents)).toEqual([])

    // Tick 2 (t=10s): active backoff skips providers while continuing to preserve cached state.
    await advancePollTicks(1)
    expect(fake.listCalls).toBe(baselineListCalls + 1)
    expect(fake.physicalIosCalls).toBe(baselinePhysicalCalls + 1)
    expect(fake.androidCalls).toBe(baselineAndroidCalls + 1)
    expect(findTeamCalls).toBe(baselineTeamCalls)
    expect(devices.info(SIMULATOR.id)).toMatchObject({ state: 'booted', bootedByHost: true })
    expect(devices.info(IPHONE.id)).toMatchObject({ state: 'connected', problems: [] })
    expect(devices.info(EMULATOR.id)).toMatchObject({ state: 'booted' })
    expect(iphoneDriver.stopped).toBe(false)
    expect(androidDriver.stopped).toBe(false)
    expect(events.slice(baselineEvents)).toEqual([])

    // Explicit list() during outage still preserves cached devices, streams and runner state on failure.
    const explicitDuringOutage = await devices.list()
    expect(fake.listCalls).toBe(baselineListCalls + 2)
    expect(fake.physicalIosCalls).toBe(baselinePhysicalCalls + 2)
    expect(fake.androidCalls).toBe(baselineAndroidCalls + 2)
    expect(explicitDuringOutage.map((device) => device.id)).toEqual(
      expect.arrayContaining([SIMULATOR.id, USERS_SIMULATOR.id, IPHONE.id, EMULATOR.id, AVD.id]),
    )
    expect(iphoneDriver.stopped).toBe(false)
    expect(androidDriver.stopped).toBe(false)
    expect(devices.info(IPHONE.id)?.problems).toEqual([])

    // Recovery: providers succeed again without interrupting streams or re-probing verified runner.
    fake.simulatorsError = null
    fake.physicalIosError = null
    fake.androidError = null
    await devices.list()
    for (let i = 0; i < 8; i++) await Promise.resolve()
    expect(iphoneDriver.stopped).toBe(false)
    expect(androidDriver.stopped).toBe(false)
    expect(devices.info(IPHONE.id)?.problems).toEqual([])
    expect(probeCalls).toBe(1)
  })

  it('does not abort an in-flight physical iOS runner probe during devicectl failure or backoff', async () => {
    vi.useFakeTimers()
    fake.devices.push({ ...IPHONE })
    let probeSignal: AbortSignal | null = null
    let resolveProbe!: (result: { ok: true }) => void
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir: null,
      env: async () => ({}),
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      findIosSigningTeam: async () => 'TEAM123456',
      probeIosRunner: (_device, signal) => {
        probeSignal = signal
        return new Promise((resolve) => {
          resolveProbe = resolve
        })
      },
      log: () => undefined,
    })
    managers.push(devices)

    await devices.open(IPHONE.id, 's1')
    expect(probeSignal).not.toBeNull()
    expect(probeSignal!.aborted).toBe(false)

    fake.physicalIosError = new Error('devicectl busy')
    devices.setPolling(true)

    // Failure tick + backoff tick must leave the in-flight probe untouched.
    await advancePollTicks(2)
    expect(probeSignal!.aborted).toBe(false)
    expect(devices.info(IPHONE.id)).not.toBeNull()

    resolveProbe({ ok: true })
    for (let i = 0; i < 8; i++) await Promise.resolve()
    expect(devices.info(IPHONE.id)?.problems).toEqual([])

    // Subsequent retry failure and backoff ticks preserve the newly verified runner state.
    await advancePollTicks(2)
    expect(devices.info(IPHONE.id)?.problems).toEqual([])
  })

  it('distinguishes genuine empty provider results from transient failure and isolates partial failures', async () => {
    vi.useFakeTimers()
    fake.devices.push({ ...IPHONE })
    let probeCalls = 0
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir: null,
      env: async () => ({}),
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      findIosSigningTeam: async () => 'TEAM123456',
      probeIosRunner: async () => {
        probeCalls += 1
        return { ok: true }
      },
      log: () => undefined,
    })
    managers.push(devices)

    await devices.open(IPHONE.id, 's1')
    await devices.open(EMULATOR.id, 's1')
    await devices.watch('p1', IPHONE.id, 's1')
    await devices.watch('p1', EMULATOR.id, 's1')
    for (let i = 0; i < 8; i++) await Promise.resolve()

    const iphoneDriver = fake.drivers.find((driver) => driver.target === IPHONE.target)!
    const androidDriver = fake.drivers.find((driver) => driver.target === EMULATOR.target)!
    expect(probeCalls).toBe(1)

    // Partial failure: physicalIos fails while simulators & android genuinely return empty lists.
    fake.physicalIosError = new Error('devicectl timed out')
    fake.devices = fake.devices.filter((device) => device.id === IPHONE.id)
    devices.setPolling(true)

    await advancePollTicks(1)
    // Healthy providers' genuine empty results remove devices and stop Android's live stream.
    expect(devices.info(SIMULATOR.id)).toBeNull()
    expect(devices.info(USERS_SIMULATOR.id)).toBeNull()
    expect(devices.info(EMULATOR.id)).toBeNull()
    expect(devices.info(AVD.id)).toBeNull()
    expect(androidDriver.stopped).toBe(true)
    expect(
      events.some(
        (sent) =>
          sent.port === 'p1' &&
          sent.event.type === 'device.stream' &&
          sent.event.deviceId === EMULATOR.id &&
          sent.event.state === 'stopped',
      ),
    ).toBe(true)
    // Failing physicalIos provider preserves iPhone, its stream, and its verified runner state.
    expect(devices.info(IPHONE.id)).toMatchObject({ state: 'connected', problems: [] })
    expect(iphoneDriver.stopped).toBe(false)

    // Genuine empty result after physicalIos recovers unplugs iPhone, stops stream, and resets runner state.
    fake.physicalIosError = null
    fake.devices = []
    await devices.list()
    for (let i = 0; i < 8; i++) await Promise.resolve()
    expect(devices.info(IPHONE.id)).toBeNull()
    expect(iphoneDriver.stopped).toBe(true)
    expect(
      events.some(
        (sent) =>
          sent.port === 'p1' &&
          sent.event.type === 'device.stream' &&
          sent.event.deviceId === IPHONE.id &&
          sent.event.state === 'stopped',
      ),
    ).toBe(true)

    // Reconnecting iPhone triggers a fresh runner verification probe since runner state was legitimately cleared.
    fake.devices.push({ ...IPHONE })
    await devices.list()
    for (let i = 0; i < 8; i++) await Promise.resolve()
    expect(devices.info(IPHONE.id)?.problems).toEqual([])
    expect(probeCalls).toBe(2)
  })
})

describe('DeviceManager concurrent tool discovery coalescing (#6566)', () => {
  it('coalesces parallel cold-start loadTools() calls into a single findTools() probe and retries after failure', async () => {
    const envCalls: number[] = []
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir,
      env: async () => {
        envCalls.push(1)
        return {}
      },
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      log: () => {},
    })
    managers.push(devices)

    let releaseProbe!: () => void
    fake.findToolsPending = new Promise<void>((resolve) => {
      releaseProbe = resolve
    })

    // Cold startup triggers environment(), list(), and toolPaths() concurrently.
    const pending = Promise.all([devices.environment(), devices.list(), devices.toolPaths()])
    await vi.waitFor(() => expect(fake.findToolsCalls).toBe(1))
    releaseProbe()

    const [envInfo, listed, tools] = await pending
    expect(fake.findToolsCalls).toBe(1)
    expect(envInfo.ios).toBe(true)
    expect(listed.length).toBeGreaterThan(0)
    expect(tools.xcrun).toBe('/usr/bin/xcrun')

    // Subsequent calls reuse the cached tools without invoking findTools() again.
    await devices.environment()
    await devices.toolPaths()
    expect(fake.findToolsCalls).toBe(1)

    // Failure during cold probe must clear the in-flight promise without caching so retries succeed.
    const retryManager = new DeviceManager({
      platform: 'darwin',
      dataDir,
      env: async () => ({}),
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      log: () => {},
    })
    managers.push(retryManager)

    fake.findToolsCalls = 0
    fake.findToolsPending = null
    fake.findToolsError = new Error('transient env failure')
    await expect(
      Promise.all([retryManager.environment(), retryManager.toolPaths()]),
    ).rejects.toThrow('transient env failure')
    expect(fake.findToolsCalls).toBe(1)

    fake.findToolsError = null
    const recovered = await retryManager.toolPaths()
    expect(fake.findToolsCalls).toBe(2)
    expect(recovered.xcrun).toBe('/usr/bin/xcrun')
  })
})

describe('DeviceManager orphan lease recovery and atomic reclaim (#6621)', () => {
  it('reclaims initialEndedSessionIds on startup, persists cleaned leases, and shuts down host-booted simulators', async () => {
    const first = manager()
    await first.open(SIMULATOR.id, 's-ended')
    await first.open(EMULATOR.id, 's-active')
    expect(fake.boots).toEqual([SIMULATOR.target])
    await first.dispose()

    const endedAgentSessions: string[][] = []
    const restarted = new DeviceManager({
      platform: 'darwin',
      dataDir,
      env: async () => fake.env,
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      initialEndedSessionIds: ['s-ended'],
      endAgentSessions: async (sessionIds) => {
        endedAgentSessions.push([...sessionIds])
      },
      log: () => {},
    })
    managers.push(restarted)

    const listed = await restarted.list()
    expect(listed.find((d) => d.id === SIMULATOR.id)?.sessionId).toBeNull()
    expect(listed.find((d) => d.id === EMULATOR.id)?.sessionId).toBe('s-active')
    await vi.waitFor(() => expect(fake.shutdowns).toEqual([SIMULATOR.target]))
    expect(endedAgentSessions).toEqual([['s-ended']])

    await restarted.dispose()
    const saved = JSON.parse(
      await readFile(path.join(dataDir, 'state', 'device-leases.json'), 'utf8'),
    ) as { leases: Record<string, string> }
    expect(saved.leases).toEqual({ [EMULATOR.id]: 's-active' })
  })

  it('reconciles persisted orphan leases via device-host:reconcile-leases on startup and on late answers', async () => {
    await mkdir(path.join(dataDir, 'state'), { recursive: true })
    await writeFile(
      path.join(dataDir, 'state', 'device-leases.json'),
      JSON.stringify({
        leases: {
          [EMULATOR.id]: 's-archived',
          [USERS_SIMULATOR.id]: 's-active',
        },
        booted: {},
      }),
    )

    const answers = new Map<number, (answer: DeviceCallAnswer) => void>()
    const told: DeviceHostToMain[] = []
    let control: ((message: MainToDeviceHost) => void) | null = null
    startDeviceHost({
      send: (message) => {
        if (message.type === 'device-host:answer') answers.get(message.callId)?.(message.answer)
        else told.push(message)
      },
      onMessage: (listener) => (control = listener),
    })
    control!({
      type: 'device-host:init',
      platform: 'darwin',
      appVersion: '0.0.0',
      locale: 'en',
      nodeRuntime: { command: 'node', env: {} },
      dataDir,
      resourcesPath: null,
      allowDevices: true,
      reconcileLeases: true,
    })

    const reconcileReq = await vi.waitFor(() => {
      const req = told.find(
        (m): m is Extract<DeviceHostToMain, { type: 'device-host:reconcile-leases' }> =>
          m.type === 'device-host:reconcile-leases',
      )
      expect(req).toBeDefined()
      return req!
    })
    expect(reconcileReq.sessionIds.sort()).toEqual(['s-active', 's-archived'])

    control!({
      type: 'device-host:reconcile-leases-result',
      requestId: reconcileReq.requestId,
      endedSessionIds: ['s-archived'],
    })

    const listAnswer = await new Promise<DeviceCallAnswer>((resolve) => {
      answers.set(1, resolve)
      control!({
        type: 'device-host:call',
        callId: 1,
        call: { kind: 'list', sessionId: 's-other' },
      })
    })
    expect('result' in listAnswer).toBe(true)
    if ('result' in listAnswer) {
      const value = listAnswer.result.value as {
        devices: Array<{ id: string; sessionId: string | null }>
      }
      expect(value.devices.find((d) => d.id === EMULATOR.id)?.sessionId).toBeNull()
      expect(value.devices.find((d) => d.id === USERS_SIMULATOR.id)?.sessionId).toBe('s-active')
      expect(listAnswer.result.text).toContain(`(id: s-active)`)
    }

    // A late reconcile result for an unmatched requestId still releases newly reported ended sessions.
    control!({
      type: 'device-host:reconcile-leases-result',
      requestId: 999,
      endedSessionIds: ['s-active'],
    })
    await vi.waitFor(async () => {
      const saved = JSON.parse(
        await readFile(path.join(dataDir, 'state', 'device-leases.json'), 'utf8'),
      ) as { leases: Record<string, string> }
      expect(saved.leases).toEqual({})
    })
  })

  it('atomically reclaims idle unwatched simulators/emulators while protecting watched, active, CAS-mismatched, and physical devices', async () => {
    const closedAgent: Array<[string, string]> = []
    const devices = new DeviceManager({
      platform: 'darwin',
      dataDir,
      env: async () => fake.env,
      resourcesPath: null,
      emit: (port, event) => events.push({ port, event }),
      closeAgentDevice: async (sessionId, deviceId) => {
        closedAgent.push([sessionId, deviceId])
      },
      log: () => {},
    })
    managers.push(devices)

    // 1. Idle unwatched emulator can be reclaimed atomically with matching expected holder.
    await devices.open(EMULATOR.id, 's-old')
    const reclaimed = await devices.openForAgent(EMULATOR.id, 's-new', {
      reclaimFrom: { sessionId: 's-old', reason: 'idle_virtual' },
    })
    expect(reclaimed.device.sessionId).toBe('s-new')
    expect(reclaimed.reclaimedFrom).toBe('s-old')
    expect(reclaimed.reclaimReason).toBe('idle_virtual')
    expect(closedAgent).toContainEqual(['s-old', EMULATOR.id])

    // 2. CAS mismatch rejects when another session now holds the device.
    await expect(
      devices.openForAgent(EMULATOR.id, 's-third', {
        reclaimFrom: { sessionId: 's-old', reason: 'idle_virtual' },
      }),
    ).rejects.toMatchObject({
      code: 'busy',
      data: { sessionId: 's-new', watched: false, activeTurn: false, kind: 'emulator' },
    })

    // 3. Watched device refuses idle_virtual reclaim and reports watched: true.
    await devices.watch('port-1', EMULATOR.id, 's-new')
    expect(devices.isWatched(EMULATOR.id)).toBe(true)
    await expect(
      devices.openForAgent(EMULATOR.id, 's-third', {
        reclaimFrom: { sessionId: 's-new', reason: 'idle_virtual' },
      }),
    ).rejects.toMatchObject({
      code: 'busy',
      data: { sessionId: 's-new', watched: true, kind: 'emulator' },
    })
    devices.unwatch('port-1', EMULATOR.id, 's-new')

    // 4. Active turn refuses idle_virtual reclaim and reports activeTurn: true.
    const endTurn = await devices.begin(
      EMULATOR.id,
      { sessionId: 's-new', agentName: 'Agent' },
      { deadline: Date.now() + 1_000 },
    )
    await expect(
      devices.openForAgent(EMULATOR.id, 's-third', {
        reclaimFrom: { sessionId: 's-new', reason: 'idle_virtual' },
      }),
    ).rejects.toMatchObject({
      code: 'busy',
      data: { sessionId: 's-new', activeTurn: true, kind: 'emulator' },
    })
    endTurn()
    devices.turnEnded('s-new')

    // 5. Physical device refuses idle_virtual reclaim, but allows ended (orphan) reclaim.
    const physicalPhone: FoundDevice = {
      id: 'ios:PHONE-6621',
      platform: 'ios',
      kind: 'physical',
      name: 'QA iPhone',
      osVersion: '18.2',
      model: 'iPhone 16 Pro',
      state: 'connected',
      connection: 'usb',
      target: 'PHONE-6621',
      problems: [],
    }
    fake.devices.push(physicalPhone)
    await devices.list()
    await devices.open(physicalPhone.id, 's-phone-old')
    await expect(
      devices.openForAgent(physicalPhone.id, 's-new', {
        reclaimFrom: { sessionId: 's-phone-old', reason: 'idle_virtual' },
      }),
    ).rejects.toMatchObject({
      code: 'busy',
      data: { sessionId: 's-phone-old', kind: 'physical' },
    })
    const orphanPhone = await devices.openForAgent(physicalPhone.id, 's-new', {
      reclaimFrom: { sessionId: 's-phone-old', reason: 'ended' },
    })
    expect(orphanPhone.device.sessionId).toBe('s-new')
    expect(orphanPhone.reclaimedFrom).toBe('s-phone-old')
    expect(orphanPhone.reclaimReason).toBe('ended')

    // 6. Shut-down simulator held by an idle unwatched session is reclaimed and booted in one open.
    await devices.open(SIMULATOR.id, 's-sim-old')
    await devices.shutdown(SIMULATOR.id, 's-sim-old')
    expect(devices.info(SIMULATOR.id)).toMatchObject({ sessionId: 's-sim-old', state: 'shutdown' })
    const booted = await devices.openForAgent(SIMULATOR.id, 's-sim-new', {
      reclaimFrom: { sessionId: 's-sim-old', reason: 'idle_virtual' },
    })
    expect(booted.device).toMatchObject({ sessionId: 's-sim-new', state: 'booted' })
    expect(booted.reclaimedFrom).toBe('s-sim-old')
  })

  it('includes watchedIds in device_list call value and handles reclaim_ended calls', async () => {
    const host = startHost()
    const port = host.port()
    await host.call({ kind: 'open', sessionId: 's1', agentName: 'Agent', deviceId: EMULATOR.id })
    await port.request('devices.watch', { deviceId: EMULATOR.id, sessionId: 's1' })

    const listed = await host.call({ kind: 'list', sessionId: 's2' })
    expect('result' in listed).toBe(true)
    if ('result' in listed) {
      const value = listed.result.value as { watchedIds?: string[] }
      expect(value.watchedIds).toEqual([EMULATOR.id])
    }

    const reclaimed = await host.call({ kind: 'reclaim_ended', sessionIds: ['s1'] })
    expect('result' in reclaimed).toBe(true)
    const after = await host.call({ kind: 'list', sessionId: 's2' })
    expect('result' in after).toBe(true)
    if ('result' in after) {
      const value = after.result.value as {
        devices: Array<{ id: string; sessionId: string | null }>
        watchedIds?: string[]
      }
      expect(value.devices.find((d) => d.id === EMULATOR.id)?.sessionId).toBeNull()
      expect(value.watchedIds).toEqual([])
    }
  })

  it('notifies main with device-host:device-port-closed when tracked remote device ports close (#8317)', () => {
    const told: DeviceHostToMain[] = []
    let control: ((message: MainToDeviceHost) => void) | null = null
    const host = startDeviceHost({
      send: (message) => told.push(message),
      onMessage: (listener) => {
        control = listener
      },
    })

    const makeChannel = () => {
      let onClose: (() => void) | null = null
      let closed = false
      const channel: PortChannel<FromPort<DeviceEvent>> = {
        send: () => {},
        onMessage: () => {},
        onClose: (listener) => {
          onClose = listener
        },
        close: () => {
          if (closed) return
          closed = true
          onClose?.()
        },
      }
      return { channel, isClosed: () => closed }
    }

    // Pre-init rejection still releases the tracked devicePortId immediately.
    const early = makeChannel()
    host.connect(early.channel, -1, { id: 'dev-early', name: 'Early' }, 10)
    expect(early.isClosed()).toBe(true)
    expect(told).toContainEqual({ type: 'device-host:device-port-closed', devicePortId: 10 })

    control!({
      type: 'device-host:init',
      platform: 'darwin',
      appVersion: '0.0.0',
      locale: 'en',
      nodeRuntime: { command: 'node', env: {} },
      dataDir: '',
      resourcesPath: null,
      allowDevices: true,
    })

    const p1 = makeChannel()
    const p2 = makeChannel()
    host.connect(p1.channel, -1, { id: 'dev-1', name: 'Phone 1' }, 11)
    host.connect(p2.channel, -1, { id: 'dev-2', name: 'Phone 2' }, 12)

    // Peer-initiated close emits device-port-closed for port 11.
    p1.channel.close()
    expect(told).toContainEqual({ type: 'device-host:device-port-closed', devicePortId: 11 })

    // Disabling allowDevices closes remaining device port 12 and emits device-port-closed.
    control!({ type: 'device-host:allow-devices', allowed: false })
    expect(p2.isClosed()).toBe(true)
    expect(told).toContainEqual({ type: 'device-host:device-port-closed', devicePortId: 12 })
  })
})

describe('in-flight agent command abort on lease release (#11619)', () => {
  const snapshot = (sessionId: string): DeviceCall => ({
    kind: 'action',
    sessionId,
    agentName: 'Agent',
    deviceId: EMULATOR.id,
    action: { type: 'snapshot' },
    projectPath: null,
  })
  const tap = (sessionId: string): DeviceCall => ({
    kind: 'action',
    sessionId,
    agentName: 'Agent',
    deviceId: EMULATOR.id,
    action: { type: 'tap', x: 10, y: 20 },
    projectPath: null,
  })

  it('aborts in-flight commands across close, agent close, reclaim, reclaim_ended, and sessions-ended', async () => {
    const scenarios: Array<{
      name: string
      release: (
        host: ReturnType<typeof startHost>,
        port: ReturnType<ReturnType<typeof startHost>['port']>,
      ) => Promise<void>
      alreadyOpenInS2?: boolean
    }> = [
      {
        name: 'user devices.close',
        release: async (_host, port) => {
          await port.request('devices.close', { deviceId: EMULATOR.id, sessionId: 's1' })
        },
      },
      {
        name: 'agent close',
        release: async (host) => {
          expect(
            await host.call({
              kind: 'close',
              sessionId: 's1',
              deviceId: EMULATOR.id,
              shutdown: false,
            }),
          ).toHaveProperty('result')
        },
      },
      {
        name: 'agent open with reclaimFrom',
        alreadyOpenInS2: true,
        release: async (host) => {
          expect(
            await host.call({
              kind: 'open',
              sessionId: 's2',
              agentName: 'Agent',
              deviceId: EMULATOR.id,
              reclaimFrom: { sessionId: 's1', reason: 'ended' },
            }),
          ).toMatchObject({ result: { value: { reclaimedFrom: 's1', reclaimReason: 'ended' } } })
        },
      },
      {
        name: 'agent reclaim_ended',
        release: async (host) => {
          expect(await host.call({ kind: 'reclaim_ended', sessionIds: ['s1'] })).toHaveProperty(
            'result',
          )
        },
      },
      {
        name: 'device-host:sessions-ended',
        release: async (host) => {
          host.tell({ type: 'device-host:sessions-ended', sessionIds: ['s1'] })
        },
      },
    ]

    for (const scenario of scenarios) {
      fake.abortedActions = 0
      let releaseChildExit!: () => void
      fake.abortGate = new Promise<void>((resolve) => {
        releaseChildExit = resolve
      })

      const host = startHost()
      const port = host.port()
      await host.call({ kind: 'open', sessionId: 's1', agentName: 'Agent', deviceId: EMULATOR.id })
      const acting = host.call(snapshot('s1'))
      await new Promise((resolve) => setTimeout(resolve, 10))

      const releasing = scenario.release(host, port)
      await vi.waitFor(() => expect(fake.abortedActions, scenario.name).toBe(1))

      // While the aborted child has not exited yet, the device must still report busy.
      if (!scenario.alreadyOpenInS2 && scenario.name !== 'device-host:sessions-ended') {
        await host.call({
          kind: 'open',
          sessionId: 's2',
          agentName: 'Agent',
          deviceId: EMULATOR.id,
        })
      } else if (scenario.name === 'device-host:sessions-ended') {
        await vi.waitFor(async () => {
          const opened = await host.call({
            kind: 'open',
            sessionId: 's2',
            agentName: 'Agent',
            deviceId: EMULATOR.id,
          })
          expect(opened).toHaveProperty('result')
        })
      }
      expect(await host.call(tap('s2')), `${scenario.name} before child exit`).toMatchObject({
        error: { code: 'busy' },
      })

      // Once the child exits, release completes and the next session can act immediately.
      releaseChildExit()
      await releasing
      expect(await acting, scenario.name).toMatchObject({ error: { code: 'stopped' } })
      expect(await host.call(tap('s2')), `${scenario.name} after child exit`).toMatchObject({
        result: { text: 'Did tap.' },
      })
    }
  })

  it('does not abort the holder command when another session calls devices.close or devices.shutdown', async () => {
    const host = startHost()
    const port = host.port()
    await host.call({ kind: 'open', sessionId: 's1', agentName: 'Agent', deviceId: EMULATOR.id })
    const acting = host.call(snapshot('s1'))
    await new Promise((resolve) => setTimeout(resolve, 10))

    await port.request('devices.close', { deviceId: EMULATOR.id, sessionId: 's2' })
    await expect(
      port.request('devices.shutdown', { deviceId: EMULATOR.id, sessionId: 's2' }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(fake.abortedActions).toBe(0)

    await port.request('devices.close', { deviceId: EMULATOR.id, sessionId: 's1' })
    expect(await acting).toMatchObject({ error: { code: 'stopped' } })
  })
})

describe('async device text input error propagation (#11200)', () => {
  it('propagates DriverError from async driver.send() through devices.input over the port', async () => {
    const host = startHost()
    const port = host.port()
    await host.call({ kind: 'open', sessionId: 's1', agentName: 'Agent', deviceId: EMULATOR.id })
    await port.request('devices.watch', { deviceId: EMULATOR.id, sessionId: 's1' })

    fake.sendError = new DriverError('text_input_failed', 'Could not send text to the device')
    await expect(
      port.request('devices.input', {
        deviceId: EMULATOR.id,
        sessionId: 's1',
        input: { type: 'text', text: '你好' },
      }),
    ).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Could not send text to the device',
      data: { reason: 'text_input_failed' },
    })
  })
})

describe('DeviceManager ended stream cleanup and reopen serialization (#11918)', () => {
  const PHYSICAL_IPHONE: FoundDevice = {
    id: 'ios:00008130-REOPEN',
    platform: 'ios',
    kind: 'physical',
    name: 'Test iPhone',
    osVersion: '27.0',
    model: 'iPhone',
    state: 'connected',
    connection: 'usb',
    problems: [],
    target: '00008130-REOPEN',
  }

  it('waits for an ended helper stop() to finish before starting a new stream for the same device', async () => {
    fake.devices = [{ ...PHYSICAL_IPHONE }]
    const devices = manager()
    await devices.open(PHYSICAL_IPHONE.id, 's1')
    await devices.watch('p1', PHYSICAL_IPHONE.id, 's1')
    expect(fake.drivers).toHaveLength(1)
    const firstDriver = fake.drivers[0]!

    let finishStop!: () => void
    fake.stopping = new Promise<void>((resolve) => {
      finishStop = resolve
    })

    // Helper reports runtime error while its graceful stop/SIGKILL is still in progress.
    firstDriver.events!.ended('camera in use')
    expect(firstDriver.stopped).toBe(true)

    // Rewatching the same device must wait until the previous helper has finished stopping.
    let rewatched = false
    const rewatching = devices.watch('p1', PHYSICAL_IPHONE.id, 's1').then((res) => {
      rewatched = true
      return res
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(rewatched).toBe(false)
    expect(fake.drivers).toHaveLength(1)

    // Once the old helper finishes stopping, the new driver starts cleanly.
    fake.stopping = null
    finishStop()
    await rewatching
    expect(rewatched).toBe(true)
    expect(fake.drivers).toHaveLength(2)
  })

  it('waits for an ended helper stop() during close() and dispose()', async () => {
    fake.devices = [{ ...PHYSICAL_IPHONE }]
    const devices = manager()
    await devices.open(PHYSICAL_IPHONE.id, 's1')
    await devices.watch('p1', PHYSICAL_IPHONE.id, 's1')
    const firstDriver = fake.drivers[0]!

    let finishStop!: () => void
    fake.stopping = new Promise<void>((resolve) => {
      finishStop = resolve
    })

    firstDriver.events!.ended('helper failed')
    expect(firstDriver.stopped).toBe(true)

    let closed = false
    const closing = devices.close(PHYSICAL_IPHONE.id, 's1', false).then(() => {
      closed = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(closed).toBe(false)

    fake.stopping = null
    finishStop()
    await closing
    expect(closed).toBe(true)

    // dispose() also waits for an ended helper whose stop() is still in flight.
    await devices.open(PHYSICAL_IPHONE.id, 's1')
    await devices.watch('p1', PHYSICAL_IPHONE.id, 's1')
    const secondDriver = fake.drivers[1]!
    let finishSecondStop!: () => void
    fake.stopping = new Promise<void>((resolve) => {
      finishSecondStop = resolve
    })
    secondDriver.events!.ended('helper failed again')

    let disposed = false
    const disposing = devices.dispose().then(() => {
      disposed = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(disposed).toBe(false)

    fake.stopping = null
    finishSecondStop()
    await disposing
    expect(disposed).toBe(true)
  })
})
