import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentActions,
  agentDeviceStateDir,
  isAgentDeviceDaemonCommand,
  readAgentDeviceDaemonPid,
  reapAgentDeviceDaemonByStateFile,
} from './agent'
import type { FoundDevice, Tools } from './discovery'

const DEVICE_A: FoundDevice = {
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

const DEVICE_B: FoundDevice = {
  id: 'ios-sim:0E02CA7B-60D9-40F6-BCE1-C66A3DECAAEF',
  platform: 'ios',
  kind: 'simulator',
  name: 'iPhone 17',
  osVersion: '19',
  model: null,
  state: 'booted',
  connection: null,
  problems: [],
  target: '0E02CA7B-60D9-40F6-BCE1-C66A3DECAAEF',
}

const TOOLS: Tools = { xcrun: '/usr/bin/xcrun', adb: '/sdk/adb', emulator: '/sdk/emulator' }

const dirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-agent-device-test-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('AgentActions daemon lifecycle', () => {
  it('closes remaining open sessions and stops the daemon on dispose()', async () => {
    const dataDir = await makeTempDir()
    const calls: string[][] = []
    const reaped: string[] = []
    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      () => {},
      'darwin',
      {
        execCli: async (args) => {
          calls.push(args)
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        readDaemonPid: async () => null,
        reapDaemon: async (stateDir) => {
          reaped.push(stateDir)
          return false
        },
      },
    )

    await actions.run(
      's1',
      DEVICE_A,
      { type: 'launch', app: 'com.example.a' },
      new AbortController().signal,
    )
    await actions.run(
      's2',
      DEVICE_B,
      { type: 'launch', app: 'com.example.b' },
      new AbortController().signal,
    )
    calls.length = 0

    await actions.dispose()

    const closeCalls = calls.filter((args) => args[0] === 'close')
    expect(closeCalls).toHaveLength(2)
    expect(calls.at(-1)).toEqual([
      'daemon',
      'stop',
      '--clean',
      '--state-dir',
      agentDeviceStateDir(dataDir, 'darwin'),
      '--json',
    ])
    expect(reaped).toEqual([agentDeviceStateDir(dataDir, 'darwin')])
  })

  it('skips spawning daemon stop on dispose() when never used and no daemon.json exists', async () => {
    const dataDir = await makeTempDir()
    const calls: string[][] = []
    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      () => {},
      'darwin',
      {
        execCli: async (args) => {
          calls.push(args)
          return { code: 0, stdout: '', stderr: '' }
        },
      },
    )

    await actions.dispose()
    expect(calls).toEqual([])
  })

  it('stops the daemon once idle after the last session closes and cancels when reused', async () => {
    vi.useFakeTimers()
    const dataDir = await makeTempDir()
    const calls: string[][] = []
    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      () => {},
      'darwin',
      {
        idleDaemonMs: 5_000,
        execCli: async (args) => {
          calls.push(args)
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )

    await actions.run(
      's1',
      DEVICE_A,
      { type: 'launch', app: 'com.example.a' },
      new AbortController().signal,
    )
    await actions.run(
      's2',
      DEVICE_B,
      { type: 'launch', app: 'com.example.b' },
      new AbortController().signal,
    )
    calls.length = 0

    // Ending only one of two sessions keeps the daemon alive.
    await actions.endSessions(['s1'])
    expect(calls.map((args) => args[0])).toEqual(['close'])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls.some((args) => args[0] === 'daemon')).toBe(false)

    // Ending the last session arms the idle stop timer.
    await actions.closeDevice('s2', DEVICE_B.id)
    expect(calls.map((args) => args[0])).toEqual(['close', 'close'])

    // A new action before the idle deadline cancels the scheduled stop.
    await vi.advanceTimersByTimeAsync(3_000)
    await actions.run(
      's3',
      DEVICE_A,
      { type: 'launch', app: 'com.example.c' },
      new AbortController().signal,
    )
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls.some((args) => args[0] === 'daemon')).toBe(false)

    // Closing the reopened session lets the idle stop fire cleanly.
    await actions.endSession('s3')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(calls.at(-1)).toEqual([
      'daemon',
      'stop',
      '--clean',
      '--state-dir',
      agentDeviceStateDir(dataDir, 'darwin'),
      '--json',
    ])
  })

  it('cleans up a stale orphaned daemon on startup before spawning new actions', async () => {
    const dataDir = await makeTempDir()
    const stateDir = agentDeviceStateDir(dataDir, 'darwin')
    await mkdir(stateDir, { recursive: true })
    await writeFile(path.join(stateDir, 'daemon.json'), JSON.stringify({ pid: 42424 }))

    const calls: string[][] = []
    let releaseStop!: () => void
    let markStopStarted!: () => void
    const stopStarted = new Promise<void>((resolve) => {
      markStopStarted = resolve
    })
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      () => {},
      'darwin',
      {
        execCli: async (args) => {
          calls.push(args)
          if (args[0] === 'daemon') {
            markStopStarted()
            await stopGate
          }
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        reapDaemon: async () => false,
      },
    )

    const cleanup = actions.cleanupStaleDaemon()
    const actionRun = actions.run(
      's1',
      DEVICE_A,
      { type: 'launch', app: 'com.example.a' },
      new AbortController().signal,
    )
    // Action waits until stale daemon cleanup settles so it cannot race with daemon stop.
    await stopStarted
    await Promise.resolve()
    expect(calls.map((args) => args[0])).toEqual(['daemon'])

    releaseStop()
    await Promise.all([cleanup, actionRun])
    expect(calls.map((args) => args[0])).toEqual(['daemon', 'open'])

    await actions.dispose()
  })
})

describe('reapAgentDeviceDaemonByStateFile', () => {
  it('verifies daemon command before terminating and removes daemon.json', async () => {
    const dataDir = await makeTempDir()
    const stateDir = agentDeviceStateDir(dataDir, 'darwin')
    const infoPath = path.join(stateDir, 'daemon.json')
    await mkdir(stateDir, { recursive: true })
    await writeFile(infoPath, JSON.stringify({ pid: 55555 }))

    expect(await readAgentDeviceDaemonPid(stateDir)).toBe(55555)
    expect(
      isAgentDeviceDaemonCommand(
        '/Applications/Kettu.app/.../agent-device/dist/src/internal/daemon.js',
      ),
    ).toBe(true)
    expect(isAgentDeviceDaemonCommand('/usr/bin/vim notes.txt')).toBe(false)

    // Refuses to kill a recycled PID whose command line is unrelated.
    const unrelatedSignals: Array<NodeJS.Signals | 0> = []
    const killedUnrelated = await reapAgentDeviceDaemonByStateFile(stateDir, () => {}, {
      platform: 'darwin',
      readCommand: async () => '/usr/bin/ssh example.com',
      signal: (_pid, sig) => {
        unrelatedSignals.push(sig)
        return true
      },
      sleep: async () => {},
    })
    expect(killedUnrelated).toBe(false)
    expect(unrelatedSignals).toEqual([0])

    // Terminates a verified agent-device daemon with SIGTERM -> SIGKILL fallback and removes daemon.json.
    const signals: Array<NodeJS.Signals | 0> = []
    let alive = true
    const killed = await reapAgentDeviceDaemonByStateFile(stateDir, () => {}, {
      platform: 'darwin',
      readCommand: async () => 'Kettu Helper /app/node_modules/agent-device/dist/src/daemon.js',
      signal: (_pid, sig) => {
        signals.push(sig)
        if (sig === 'SIGKILL') alive = false
        return alive || sig === 'SIGKILL'
      },
      sleep: async () => {},
      termWaitMs: 50,
      killWaitMs: 50,
    })
    expect(killed).toBe(true)
    expect(signals).toContain('SIGTERM')
    expect(signals).toContain('SIGKILL')
    await expect(stat(infoPath)).rejects.toThrow()
  })
})

describe('AgentActions screenshot compression and temp cleanup', () => {
  it('returns compressed image with imageMimeType and removes the source PNG file', async () => {
    const dataDir = await makeTempDir()
    const shotPath = path.join(dataDir, 'shot.png')
    const rawPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    await writeFile(shotPath, rawPng)

    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      () => {},
      'darwin',
      {
        execCli: async (args) => {
          if (args[0] === 'screenshot') {
            return { code: 0, stdout: JSON.stringify({ data: { path: shotPath } }), stderr: '' }
          }
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        compressScreenshot: async (filePath, bytes) => {
          expect(filePath).toBe(shotPath)
          expect(bytes.equals(rawPng)).toBe(true)
          return { bytes: fakeJpeg, mimeType: 'image/jpeg' }
        },
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )

    const result = await actions.run(
      's1',
      DEVICE_B,
      { type: 'screenshot' },
      new AbortController().signal,
    )

    expect(result).toEqual({
      text: 'Screenshot of the device.',
      image: fakeJpeg.toString('base64'),
      imageMimeType: 'image/jpeg',
    })
    await expect(stat(shotPath)).rejects.toThrow()
    await actions.dispose()
  })

  it('removes the source PNG file even if compression fails or the action is aborted', async () => {
    const dataDir = await makeTempDir()
    const shotPath = path.join(dataDir, 'shot-fail.png')
    await writeFile(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))

    const controller = new AbortController()
    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      () => {},
      'darwin',
      {
        execCli: async (args) => {
          if (args[0] === 'screenshot') {
            return { code: 0, stdout: JSON.stringify({ data: { path: shotPath } }), stderr: '' }
          }
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        compressScreenshot: async () => {
          controller.abort()
          throw new Error('unexpected compressor error')
        },
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )

    await expect(
      actions.run('s1', DEVICE_B, { type: 'screenshot' }, controller.signal),
    ).rejects.toThrow('unexpected compressor error')
    await expect(stat(shotPath)).rejects.toThrow()
    await actions.dispose()
  })
})
