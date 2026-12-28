import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ActionError,
  AgentActions,
  agentDeviceStateDir,
  isAgentDeviceDaemonCommand,
  LOG_TAIL_MAX_BYTES,
  readAgentDeviceDaemonPid,
  readBoundedLogTail,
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

describe('AgentActions device_logs path parsing, error handling, and privacy (#11131)', () => {
  it('reads logs from paths containing spaces (macOS Application Support) in JSON and plain text', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'Library', 'Application Support', 'Kettu')
    const logDir = path.join(dataDir, 'agent-device', 'sessions', 's1')
    const logPath = path.join(logDir, 'app.log')
    await mkdir(logDir, { recursive: true })
    await writeFile(logPath, 'line 1\nline 2\nline 3\nline 4')

    const calls: string[][] = []
    let mode: 'json' | 'text' = 'json'
    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      () => {},
      'darwin',
      {
        execCli: async (args) => {
          calls.push(args)
          if (args[0] === 'logs' && args[1] === 'path') {
            return {
              code: 0,
              stdout:
                mode === 'json'
                  ? JSON.stringify({ ok: true, data: { path: logPath, active: true } })
                  : `Log file: ${logPath}\n`,
              stderr: '',
            }
          }
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )

    const jsonRes = await actions.run(
      's1',
      DEVICE_A,
      { type: 'logs', lines: 2 },
      new AbortController().signal,
    )
    expect(jsonRes).toEqual({ text: 'line 3\nline 4' })
    expect(calls.some((args) => args[0] === 'logs' && args[1] === 'start')).toBe(false)

    mode = 'text'
    const textRes = await actions.run(
      's1',
      DEVICE_A,
      { type: 'logs', lines: 3 },
      new AbortController().signal,
    )
    expect(textRes).toEqual({ text: 'line 2\nline 3\nline 4' })
    expect(calls.some((args) => args[0] === 'logs' && args[1] === 'start')).toBe(false)
    await actions.dispose()
  })

  it('supports Windows drive and UNC log paths with spaces without leaking paths on read failure', async () => {
    const winPath =
      'C:\\Users\\Jane Doe\\AppData\\Roaming\\Kettu\\agent-device\\sessions\\s1\\app.log'
    const uncPath = '\\\\fileserver\\team logs\\Kettu\\app.log'
    const logged: string[] = []
    const readPaths: string[] = []
    let stdout = `Path: ${winPath}`

    const actions = new AgentActions(
      'C:\\Users\\Jane Doe\\AppData\\Roaming\\Kettu',
      async () => ({}),
      async () => TOOLS,
      (msg) => logged.push(msg),
      'win32',
      {
        execCli: async (args) => {
          if (args[0] === 'logs' && args[1] === 'path') {
            return { code: 0, stdout, stderr: '' }
          }
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        readLogFile: async (filePath) => {
          readPaths.push(filePath)
          return 'win-line-1\nwin-line-2'
        },
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )

    const winRes = await actions.run(
      's1',
      DEVICE_A,
      { type: 'logs', lines: 10 },
      new AbortController().signal,
    )
    expect(readPaths).toEqual([winPath])
    expect(winRes).toEqual({ text: 'win-line-1\nwin-line-2' })

    stdout = `Log file: ${uncPath} (active)`
    const uncRes = await actions.run(
      's1',
      DEVICE_A,
      { type: 'logs', lines: 1 },
      new AbortController().signal,
    )
    expect(readPaths).toEqual([winPath, uncPath])
    expect(uncRes).toEqual({ text: 'win-line-2' })
    expect(logged.join('\n')).not.toContain('Jane Doe')
    await actions.dispose()
  })

  it('reports non-ENOENT read errors without looping into logs start or leaking full user paths', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'Private User Folder', 'Application Support', 'Kettu')
    // A directory at the .log path deterministically triggers EISDIR across all platforms.
    const dirAsLog = path.join(dataDir, 'agent-device', 'sessions', 's1', 'app.log')
    await mkdir(dirAsLog, { recursive: true })

    const calls: string[][] = []
    const logged: string[] = []
    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      (msg) => logged.push(msg),
      'darwin',
      {
        execCli: async (args) => {
          calls.push(args)
          if (args[0] === 'logs' && args[1] === 'path') {
            return {
              code: 0,
              stdout: JSON.stringify({ ok: true, data: { path: dirAsLog, active: true } }),
              stderr: '',
            }
          }
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )

    let caught: unknown = null
    try {
      await actions.run('s1', DEVICE_A, { type: 'logs', lines: 50 }, new AbortController().signal)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ActionError)
    const message = (caught as ActionError).message
    expect(message).toMatch(/could not read device logs/i)
    expect(message).not.toContain(dataDir)
    expect(message).not.toContain('Private User Folder')
    expect(logged.join('\n')).not.toContain(dataDir)
    expect(logged.join('\n')).not.toContain('Private User Folder')
    expect(calls.some((args) => args[0] === 'logs' && args[1] === 'start')).toBe(false)
    await actions.dispose()
  })

  it('starts log capture at most once on missing file and fails clearly instead of looping forever', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'User Space', 'Kettu')
    const missingLog = path.join(dataDir, 'agent-device', 'sessions', 's1', 'app.log')

    const calls: string[][] = []
    const logged: string[] = []
    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      (msg) => logged.push(msg),
      'darwin',
      {
        execCli: async (args) => {
          calls.push(args)
          if (args[0] === 'logs' && args[1] === 'path') {
            return {
              code: 0,
              stdout: JSON.stringify({ ok: true, data: { path: missingLog, active: false } }),
              stderr: '',
            }
          }
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )

    // First call starts capture once.
    const first = await actions.run(
      's1',
      DEVICE_A,
      { type: 'logs', lines: 50 },
      new AbortController().signal,
    )
    expect(first.text).toMatch(/Log capture started/i)
    expect(calls.filter((args) => args[0] === 'logs' && args[1] === 'start')).toHaveLength(1)

    // Second call while the file is still missing must NOT loop back into `logs start`.
    let secondError: unknown = null
    try {
      await actions.run('s1', DEVICE_A, { type: 'logs', lines: 50 }, new AbortController().signal)
    } catch (error) {
      secondError = error
    }
    expect(secondError).toBeInstanceOf(ActionError)
    expect((secondError as ActionError).message).not.toContain('User Space')
    expect(logged.join('\n')).not.toContain('User Space')
    expect(calls.filter((args) => args[0] === 'logs' && args[1] === 'start')).toHaveLength(1)
    await actions.dispose()
  })

  it('reports logs start failure without claiming capture started or leaking paths', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'Secret User', 'Kettu')
    const missingLog = path.join(dataDir, 'agent-device', 'sessions', 's1', 'app.log')
    const logged: string[] = []

    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      (msg) => logged.push(msg),
      'darwin',
      {
        execCli: async (args) => {
          if (args[0] === 'logs' && args[1] === 'path') {
            return {
              code: 0,
              stdout: JSON.stringify({ ok: true, data: { path: missingLog, active: false } }),
              stderr: '',
            }
          }
          if (args[0] === 'logs' && args[1] === 'start') {
            return {
              code: 1,
              stdout: '',
              stderr: `Failed to open ${missingLog}: permission denied`,
            }
          }
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )

    let caught: unknown = null
    try {
      await actions.run('s1', DEVICE_A, { type: 'logs', lines: 50 }, new AbortController().signal)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ActionError)
    expect((caught as ActionError).message).toMatch(/could not start device log capture/i)
    expect((caught as ActionError).message).not.toContain('Secret User')
    expect(logged.join('\n')).not.toContain('Secret User')
    await actions.dispose()
  })
})

describe('AgentActions CLI abort termination (#11619)', () => {
  type FakeCliProcess = ChildProcess & {
    stdout: EventEmitter
    stderr: EventEmitter
    kill: ReturnType<typeof vi.fn>
  }

  function createFakeCliProcess(): FakeCliProcess {
    const proc = new EventEmitter() as FakeCliProcess
    proc.stdout = new EventEmitter() as FakeCliProcess['stdout']
    proc.stderr = new EventEmitter() as FakeCliProcess['stderr']
    proc.kill = vi.fn(() => true)
    return proc
  }

  it('escalates SIGTERM to SIGKILL on only the spawned child and waits for exit before settling', async () => {
    vi.useFakeTimers()
    const dataDir = await makeTempDir()
    const child = createFakeCliProcess()
    const spawnCli = vi.fn(() => child)
    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      () => {},
      'darwin',
      {
        spawnCli,
        abortKillGraceMs: 50,
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )

    const controller = new AbortController()
    const running = actions.run(
      's1',
      DEVICE_A,
      { type: 'launch', app: 'com.example.a' },
      controller.signal,
    )
    let settled = false
    void running.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )

    await vi.waitFor(() => expect(spawnCli).toHaveBeenCalledTimes(1))
    controller.abort()
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(settled).toBe(false)

    // Still alive while ignoring SIGTERM; SIGKILL fires after grace and settles only on exit.
    await vi.advanceTimersByTimeAsync(60)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(settled).toBe(false)

    child.emit('exit', null, 'SIGKILL')
    await expect(running).rejects.toMatchObject({ code: 'stopped' })
  })

  it('does not spawn a CLI child when the AbortSignal is already aborted', async () => {
    const dataDir = await makeTempDir()
    const spawnCli = vi.fn(() => createFakeCliProcess())
    const actions = new AgentActions(
      dataDir,
      async () => ({}),
      async () => TOOLS,
      () => {},
      'darwin',
      {
        spawnCli,
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )

    const controller = new AbortController()
    controller.abort()

    await expect(
      actions.run('s1', DEVICE_A, { type: 'launch', app: 'com.example.a' }, controller.signal),
    ).rejects.toMatchObject({ code: 'stopped' })
    expect(spawnCli).not.toHaveBeenCalled()
  })

  it('reads only a bounded tail window for large device log files without OOM or broken UTF-8 (#12074)', async () => {
    const root = await makeTempDir()
    const logPath = path.join(root, 'huge.log')
    // Build a >1 MiB log file containing multi-byte UTF-8 lines.
    const fillerLine = `${'日志条目-'.repeat(20)}payload\n`
    const fillerCount = Math.ceil((LOG_TAIL_MAX_BYTES * 2) / Buffer.byteLength(fillerLine, 'utf8'))
    const trailing = ['tail-line-1-中文', 'tail-line-2-🚀', 'tail-line-3-end']
    await writeFile(logPath, fillerLine.repeat(fillerCount) + trailing.join('\n'), 'utf8')

    // Requesting a few trailing lines returns them cleanly without truncation notice.
    const exactTail = await readBoundedLogTail(logPath, 3)
    expect(exactTail.truncated).toBe(false)
    expect(exactTail.text).toBe(trailing.join('\n'))

    // Requesting more lines than fit inside the byte cap truncates cleanly with notice and valid UTF-8.
    const capped = await readBoundedLogTail(logPath, 50_000, 16 * 1024)
    expect(capped.truncated).toBe(true)
    expect(capped.text.startsWith('[truncated: showing tail (')).toBe(true)
    expect(capped.text).toContain('tail-line-3-end')
    expect(capped.text).not.toContain('\uFFFD')
    expect(Buffer.byteLength(capped.text, 'utf8')).toBeLessThanOrEqual(16 * 1024 + 128)

    // End-to-end through AgentActions `logs` action on the real file.
    const actions = new AgentActions(
      root,
      async () => ({}),
      async () => TOOLS,
      () => {},
      'darwin',
      {
        execCli: async (args) => {
          if (args[0] === 'logs' && args[1] === 'path') {
            return { code: 0, stdout: JSON.stringify({ path: logPath, active: true }), stderr: '' }
          }
          return { code: 0, stdout: 'ok', stderr: '' }
        },
        readDaemonPid: async () => null,
        reapDaemon: async () => false,
      },
    )
    const res = await actions.run(
      's1',
      DEVICE_A,
      { type: 'logs', lines: 2 },
      new AbortController().signal,
    )
    expect(res).toEqual({ text: 'tail-line-2-🚀\ntail-line-3-end' })
    await actions.dispose()
  })
})
