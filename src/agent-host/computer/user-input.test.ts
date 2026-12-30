import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import {
  buildWindowsLastInputScript,
  buildWindowsLastInputWorkerScript,
  parseLinuxIdleMs,
  parseMacHidIdleMs,
  parseWindowsIdleMs,
  readUserIdleMs,
  resolveWindowsPowerShellPath,
  USER_IDLE_PROBE_MS,
  WindowsIdleWorker,
  type UserIdleExecFile,
  type UserIdleSpawn,
} from './user-input'

describe('user-input idle probe (#12657)', () => {
  it.each(['\n', 'q\n'])('handles async EPIPE after writing %j', async (brokenChunk) => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const kill = vi.fn()
    const child = Object.assign(new EventEmitter(), { stdin, stdout, exitCode: null, kill })
    const worker = new WindowsIdleWorker(() => child as unknown as ChildProcess)
    const error = Object.assign(new Error('broken pipe'), { code: 'EPIPE' })
    stdin.on('data', (chunk: Buffer) => {
      queueMicrotask(() => {
        if (chunk.toString() === brokenChunk) stdin.emit('error', error)
        else stdout.write('42\n')
      })
    })
    const query = worker.query({}, 60_000)
    queueMicrotask(() => stdout.write('READY\n'))
    await new Promise((resolve) => setImmediate(resolve))
    try {
      await expect(Promise.race([query, 'pending'])).resolves.toBe(brokenChunk === '\n' ? null : 42)
    } finally {
      worker.dispose()
    }
    await new Promise((resolve) => setImmediate(resolve))
    expect(child.kill).toHaveBeenCalledTimes(1)
  })

  it('builds a plain-text Windows PowerShell GetLastInputInfo probe without EncodedCommand', () => {
    const script = buildWindowsLastInputScript()
    expect(script).toContain('GetLastInputInfo')
    expect(script).toContain('GetTickCount')
    expect(script).toContain('user32.dll')
    expect(script).toContain('unchecked(now - info.dwTime)')
    expect(resolveWindowsPowerShellPath({ SystemRoot: 'D:\\Windows' })).toBe(
      'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    )
    expect(resolveWindowsPowerShellPath({ windir: 'C:\\WINNT' })).toBe(
      'C:\\WINNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    )
    expect(resolveWindowsPowerShellPath({})).toBe(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    )
  })

  it('parses Windows, macOS, and Linux idle outputs cleanly and rejects malformed values', () => {
    expect(parseWindowsIdleMs('97420\r\n')).toBe(97420)
    expect(parseWindowsIdleMs('0\n')).toBe(0)
    expect(parseWindowsIdleMs('warning line\r\n1250\r\n')).toBe(1250)
    expect(parseWindowsIdleMs('-1\r\n')).toBeNull()
    expect(parseWindowsIdleMs('')).toBeNull()

    expect(parseMacHidIdleMs('  "HIDIdleTime" = 322843792875\n')).toBe(322843)
    expect(parseMacHidIdleMs('  "HIDIdleTime" = 0\n')).toBe(0)
    // Large nanosecond idle counts stay accurate via BigInt division.
    expect(parseMacHidIdleMs('  "HIDIdleTime" = 99999999999999999\n')).toBe(99999999999)
    expect(parseMacHidIdleMs('"IOClass" = "IOHIDSystem"')).toBeNull()

    expect(parseLinuxIdleMs('45120\n')).toBe(45120)
    expect(parseLinuxIdleMs('0')).toBe(0)
    expect(parseLinuxIdleMs('not-a-number')).toBeNull()
  })

  it('invokes platform-specific probes and fails open to null on errors, Wayland, or OS mismatch', async () => {
    const calls: Array<{ file: string; args: readonly string[]; windowsHide?: boolean }> = []
    const execFile: UserIdleExecFile = async (file, args, options) => {
      calls.push({ file, args, windowsHide: options.windowsHide })
      if (file.endsWith('powershell.exe')) {
        return { stdout: '97250\r\n', stderr: '' }
      }
      if (file === '/usr/sbin/ioreg') {
        return { stdout: '  "HIDIdleTime" = 1500000000\n', stderr: '' }
      }
      if (file === 'xprintidle') {
        return { stdout: '3200\n', stderr: '' }
      }
      throw new Error('unexpected executable')
    }

    await expect(
      readUserIdleMs('win32', { execFile, env: { SystemRoot: 'C:\\Windows' } }),
    ).resolves.toBe(97250)
    expect(calls[0]).toMatchObject({
      file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      windowsHide: true,
    })
    expect(calls[0]!.args).not.toContain('-EncodedCommand')
    expect(calls[0]!.args).toContain('-Command')

    await expect(readUserIdleMs('darwin', { execFile })).resolves.toBe(1500)
    expect(calls[1]).toMatchObject({
      file: '/usr/sbin/ioreg',
      args: ['-r', '-c', 'IOHIDSystem', '-d', '1'],
    })

    // Linux X11 calls xprintidle; Wayland skips xprintidle so XWayland never gives stale idle times.
    await expect(readUserIdleMs('linux', { execFile, env: { DISPLAY: ':0' } })).resolves.toBe(3200)
    expect(calls).toHaveLength(3)
    await expect(
      readUserIdleMs('linux', {
        execFile,
        env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' },
      }),
    ).resolves.toBeNull()
    await expect(
      readUserIdleMs('linux', {
        execFile,
        env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' },
      }),
    ).resolves.toBeNull()
    expect(calls).toHaveLength(3)

    // Probe failures fail open to null.
    await expect(
      readUserIdleMs('win32', {
        execFile: async () => {
          throw new Error('Add-Type is disallowed in ConstrainedLanguage mode')
        },
        timeoutMs: USER_IDLE_PROBE_MS,
      }),
    ).resolves.toBeNull()

    // Without an injected execFile, mismatched hostPlatform skips spawning foreign binaries.
    await expect(readUserIdleMs('win32', { hostPlatform: 'linux' })).resolves.toBeNull()
    await expect(readUserIdleMs('darwin', { hostPlatform: 'win32' })).resolves.toBeNull()
  })

  it('reuses a warm persistent Windows PowerShell worker across probes instead of recompiling Add-Type each time (#13186)', async () => {
    expect(buildWindowsLastInputWorkerScript()).toContain('READY')
    expect(buildWindowsLastInputWorkerScript()).toContain('ReadLine')

    const answers = ['4200', '150', '9800']
    let spawns = 0
    const spawnFake: UserIdleSpawn = () => {
      spawns += 1
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const proc = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        killed: false,
        exitCode: null as number | null,
        unref: vi.fn(),
        kill: vi.fn(() => {
          proc.killed = true
          proc.exitCode = 0
          proc.emit('exit', 0, null)
          return true
        }),
      })
      stdin.setEncoding('utf8')
      stdin.on('data', (chunk: string) => {
        for (const line of chunk.split(/\r?\n/)) {
          if (line === 'q') {
            proc.exitCode = 0
            proc.emit('exit', 0, null)
            return
          }
          const next = answers.shift()
          if (next !== undefined) stdout.write(`${next}\r\n`)
        }
      })
      queueMicrotask(() => stdout.write('READY\r\n'))
      return proc as unknown as ChildProcess
    }

    const worker = new WindowsIdleWorker(spawnFake, 60_000)
    try {
      await expect(
        readUserIdleMs('win32', { windowsWorker: worker, hostPlatform: 'win32' }),
      ).resolves.toBe(4200)
      await expect(
        readUserIdleMs('win32', { windowsWorker: worker, hostPlatform: 'win32' }),
      ).resolves.toBe(150)
      await expect(
        readUserIdleMs('win32', { windowsWorker: worker, hostPlatform: 'win32' }),
      ).resolves.toBe(9800)
      // All three probes reused the single pre-warmed worker process.
      expect(spawns).toBe(1)
    } finally {
      worker.dispose()
    }
  })
})
