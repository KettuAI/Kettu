import { describe, expect, it, vi } from 'vitest'
import type { PtyProcess } from './terminals'
import { disableWindowsConsoleListKill, killWindowsProcessTree } from './windows-kill'

function makeFakePty(): PtyProcess {
  return {
    pid: 1234,
    process: 'powershell.exe',
    onData: () => ({ dispose: () => undefined }),
    onExit: () => ({ dispose: () => undefined }),
    write: () => undefined,
    resize: () => undefined,
    kill: () => undefined,
    pause: () => undefined,
    resume: () => undefined,
  }
}

describe('killWindowsProcessTree (#3326)', () => {
  it('invokes SystemRoot taskkill.exe with /PID /T /F and windowsHide: true', async () => {
    const execMock = vi.fn(
      (
        _file: string,
        _args: readonly string[],
        _options: { timeout: number; windowsHide: boolean },
        callback: (error: Error | null) => void,
      ) => {
        callback(null)
      },
    )

    await killWindowsProcessTree(4321, { SystemRoot: 'D:\\Windows' }, 2500, execMock as never)

    expect(execMock).toHaveBeenCalledTimes(1)
    expect(execMock).toHaveBeenCalledWith(
      'D:\\Windows\\System32\\taskkill.exe',
      ['/PID', '4321', '/T', '/F'],
      { timeout: 2500, windowsHide: true },
      expect.any(Function),
    )
  })

  it('ignores invalid PIDs without spawning taskkill and resolves safely on taskkill errors', async () => {
    const execMock = vi.fn(
      (
        _file: string,
        _args: readonly string[],
        _options: { timeout: number; windowsHide: boolean },
        callback: (error: Error | null) => void,
      ) => {
        callback(new Error('ERROR: The process was not found.'))
      },
    )

    await killWindowsProcessTree(0, {}, 1000, execMock as never)
    await killWindowsProcessTree(-5, {}, 1000, execMock as never)
    await killWindowsProcessTree(Number.NaN, {}, 1000, execMock as never)
    expect(execMock).not.toHaveBeenCalled()

    await expect(
      killWindowsProcessTree(9999, { windir: 'C:\\Windows' }, 1000, execMock as never),
    ).resolves.toBeUndefined()
    expect(execMock).toHaveBeenCalledTimes(1)
    expect(execMock).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\taskkill.exe',
      ['/PID', '9999', '/T', '/F'],
      { timeout: 1000, windowsHide: true },
      expect.any(Function),
    )
  })
})

describe('disableWindowsConsoleListKill (#3326)', () => {
  it('replaces node-pty _agent._getConsoleProcessList with a no-op empty list', async () => {
    const originalHelper = vi.fn(async () => [1234, 5678])
    const pty = Object.assign(makeFakePty(), {
      _agent: {
        _getConsoleProcessList: originalHelper,
      },
    })

    const wrapped = disableWindowsConsoleListKill(pty)

    expect(wrapped).toBe(pty)
    expect(await wrapped._agent._getConsoleProcessList()).toEqual([])
    expect(originalHelper).not.toHaveBeenCalled()
  })

  it('leaves PTY instances without _agent._getConsoleProcessList untouched', () => {
    const pty = makeFakePty()
    expect(disableWindowsConsoleListKill(pty)).toBe(pty)
  })
})
