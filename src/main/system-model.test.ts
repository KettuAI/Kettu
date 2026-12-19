import { afterEach, describe, expect, it, vi } from 'vitest'

type ExecFileCallback = (
  error: NodeJS.ErrnoException | null,
  stdout: string,
  stderr: string,
) => void

const execFileMock = vi.fn()
const readFileMock = vi.fn()

vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}))

vi.mock('node:fs/promises', () => ({
  readFile: (...args: unknown[]) => readFileMock(...args),
}))

function spawnError(code: string, message = `spawn ${code}`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code, syscall: 'spawn' })
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

afterEach(() => {
  execFileMock.mockReset()
  readFileMock.mockReset()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('system-model spawn error resilience', () => {
  it('readModel returns empty string when execFile throws spawn EPERM or other spawn errors on win32', async () => {
    vi.resetModules()
    const { readModel } = await import('./system-model')

    execFileMock.mockImplementationOnce(() => {
      throw spawnError('EPERM')
    })
    await expect(readModel('win32')).resolves.toBe('')

    execFileMock.mockImplementationOnce(() => {
      throw spawnError('EINVAL')
    })
    await expect(readModel('win32')).resolves.toBe('')

    execFileMock.mockImplementationOnce((_cmd, _args, _opts, cb: ExecFileCallback) => {
      cb(spawnError('ENOENT'), '', '')
    })
    await expect(readModel('win32')).resolves.toBe('')
  })

  it('readModel returns empty string when execFile throws spawn EPERM on darwin or readFile fails on linux', async () => {
    vi.resetModules()
    const { readModel } = await import('./system-model')

    execFileMock.mockImplementationOnce(() => {
      throw spawnError('EPERM')
    })
    await expect(readModel('darwin')).resolves.toBe('')

    readFileMock.mockRejectedValueOnce(spawnError('EACCES', 'EACCES: permission denied'))
    await expect(readModel('linux')).resolves.toBe('')
  })

  it('readModel parses reg.exe output on win32 and respects SystemRoot', async () => {
    vi.resetModules()
    vi.stubEnv('SystemRoot', 'D:\\Windows')
    const { readModel } = await import('./system-model')

    execFileMock.mockImplementationOnce((_cmd, _args, _opts, cb: ExecFileCallback) => {
      cb(
        null,
        '\r\nHKEY_LOCAL_MACHINE\\HARDWARE\\DESCRIPTION\\System\\BIOS\r\n    SystemProductName    REG_SZ    ThinkPad X1 Carbon\r\n',
        '',
      )
    })

    await expect(readModel('win32')).resolves.toBe('ThinkPad X1 Carbon')
    expect(execFileMock).toHaveBeenCalledWith(
      'D:\\Windows\\System32\\reg.exe',
      ['query', 'HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS', '/v', 'SystemProductName'],
      expect.objectContaining({ windowsHide: true }),
      expect.any(Function),
    )
  })

  it('computerModelForRun caches fallback empty string without unhandled rejections on spawn EPERM', async () => {
    vi.resetModules()
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const { computerModelForRun } = await import('./system-model')
      execFileMock.mockImplementation(() => {
        throw spawnError('EPERM')
      })

      const first = await computerModelForRun()
      const second = await computerModelForRun()
      await flushMicrotasks()

      expect(first).toBe('')
      expect(second).toBe('')
      expect(execFileMock).toHaveBeenCalledTimes(1)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('readComputerModel degrades to empty string on fire-and-forget call and rejects gracefully', async () => {
    vi.resetModules()
    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const { readComputerModel } = await import('./system-model')
      execFileMock.mockImplementation(() => {
        throw spawnError('EPERM')
      })

      const onModel = vi.fn()
      void readComputerModel(undefined, onModel)
      await flushMicrotasks()

      expect(onModel).toHaveBeenCalledWith('')
      expect(unhandled).toEqual([])

      const onRejectedModel = vi.fn()
      await expect(
        readComputerModel(() => Promise.reject(spawnError('EPERM')), onRejectedModel),
      ).resolves.toBe('')
      expect(onRejectedModel).not.toHaveBeenCalled()

      const onSyncThrowModel = vi.fn()
      await expect(
        readComputerModel(() => {
          throw spawnError('EPERM')
        }, onSyncThrowModel),
      ).resolves.toBe('')
      expect(onSyncThrowModel).not.toHaveBeenCalled()

      const onSuccessModel = vi.fn()
      await expect(
        readComputerModel(() => Promise.resolve('Surface Laptop 7'), onSuccessModel),
      ).resolves.toBe('Surface Laptop 7')
      expect(onSuccessModel).toHaveBeenCalledWith('Surface Laptop 7')
      await flushMicrotasks()
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })
})
