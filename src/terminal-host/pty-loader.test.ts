import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ProjectRegistry } from './projects'
import { diagnoseNativePtyError, loadNodePty, nativePtyCandidates } from './pty-loader'
import { TerminalManager } from './terminals'

describe('nativePtyCandidates', () => {
  it('lists unix pty.node candidates in node-pty search order', () => {
    expect(nativePtyCandidates('/opt/kettu/node_modules/node-pty', 'linux', 'x64')).toEqual([
      path.join('/opt/kettu/node_modules/node-pty', 'build/Release', 'pty.node'),
      path.join('/opt/kettu/node_modules/node-pty', 'build/Debug', 'pty.node'),
      path.join('/opt/kettu/node_modules/node-pty', 'prebuilds/linux-x64', 'pty.node'),
    ])
  })

  it('includes conpty.node ahead of pty.node on Windows', () => {
    const candidates = nativePtyCandidates('C:/kettu/node-pty', 'win32', 'x64')
    expect(candidates[0]).toBe(path.join('C:/kettu/node-pty', 'build/Release', 'conpty.node'))
    expect(candidates).toContain(path.join('C:/kettu/node-pty', 'prebuilds/win32-x64', 'pty.node'))
  })
})

describe('diagnoseNativePtyError', () => {
  it('surfaces the real dlopen glibc error masked by node-pty trailing MODULE_NOT_FOUND', () => {
    const dir = '/home/user/.local/share/kettu/versions/0.1.63/daemon/node_modules/node-pty'
    const releaseBinary = path.join(dir, 'build/Release', 'pty.node')
    const masked = new Error(
      "Failed to load native module: pty.node, checked: build/Release, build/Debug, prebuilds/linux-x64: Error: Cannot find module './prebuilds/linux-x64//pty.node'",
    )
    const dlopenError = Object.assign(
      new Error(
        `/lib/x86_64-linux-gnu/libc.so.6: version 'GLIBC_2.38' not found (required by ${releaseBinary})`,
      ),
      { code: 'ERR_DLOPEN_FAILED' },
    )

    const diagnosed = diagnoseNativePtyError(masked, 'linux', {
      resolveNodePtyDir: () => dir,
      exists: (file) => file === releaseBinary,
      loadBinary: () => {
        throw dlopenError
      },
      arch: 'x64',
    })

    expect(diagnosed.message).toContain("version 'GLIBC_2.38' not found")
    expect(diagnosed.message).not.toContain('Cannot find module')
    expect(diagnosed.cause).toBe(dlopenError)
  })

  it('includes the candidate path when the native loader message omits it', () => {
    const dir = '/opt/kettu/node_modules/node-pty'
    const releaseBinary = path.join(dir, 'build/Release', 'pty.node')
    const nativeError = Object.assign(new Error('invalid ELF header'), {
      code: 'ERR_DLOPEN_FAILED',
    })

    const diagnosed = diagnoseNativePtyError(new Error('masked'), 'linux', {
      resolveNodePtyDir: () => dir,
      exists: (file) => file === releaseBinary,
      loadBinary: () => {
        throw nativeError
      },
      arch: 'arm64',
    })

    expect(diagnosed.message).toBe(
      `Failed to load native module ${releaseBinary}: invalid ELF header`,
    )
    expect(diagnosed.cause).toBe(nativeError)
  })

  it('preserves the original error when no native addon exists on disk', () => {
    const original = new Error('Failed to load native module: pty.node')
    const loadBinary = vi.fn()

    const diagnosed = diagnoseNativePtyError(original, 'linux', {
      resolveNodePtyDir: () => '/opt/kettu/node_modules/node-pty',
      exists: () => false,
      loadBinary,
      arch: 'x64',
    })

    expect(diagnosed).toBe(original)
    expect(loadBinary).not.toHaveBeenCalled()
  })

  it('preserves direct ERR_DLOPEN_FAILED errors without re-probing', () => {
    const direct = Object.assign(new Error('direct dlopen failure'), { code: 'ERR_DLOPEN_FAILED' })
    const resolveNodePtyDir = vi.fn()

    const diagnosed = diagnoseNativePtyError(direct, 'linux', { resolveNodePtyDir })

    expect(diagnosed).toBe(direct)
    expect(resolveNodePtyDir).not.toHaveBeenCalled()
  })
})

describe('loadNodePty', () => {
  it('rejects with the surfaced native dlopen error when import fails', async () => {
    const dir = '/opt/kettu/daemon/node_modules/node-pty'
    const releaseBinary = path.join(dir, 'build/Release', 'pty.node')

    await expect(
      loadNodePty('linux', {
        importPty: async () => {
          throw new Error("Cannot find module './prebuilds/linux-x64//pty.node'")
        },
        resolveNodePtyDir: () => dir,
        exists: (file) => file === releaseBinary,
        loadBinary: () => {
          throw Object.assign(
            new Error(
              `/lib/x86_64-linux-gnu/libc.so.6: version 'GLIBC_2.39' not found (required by ${releaseBinary})`,
            ),
            { code: 'ERR_DLOPEN_FAILED' },
          )
        },
        arch: 'x64',
      }),
    ).rejects.toThrow("version 'GLIBC_2.39' not found")
  })

  it('surfaces the diagnosed dlopen error through TerminalManager.warmUp', async () => {
    const dir = '/opt/kettu/daemon/node_modules/node-pty'
    const releaseBinary = path.join(dir, 'build/Release', 'pty.node')
    const manager = new TerminalManager({
      platform: 'linux',
      appVersion: '0.1.75',
      env: {},
      projects: new ProjectRegistry('linux'),
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
      loadPty: () =>
        loadNodePty('linux', {
          importPty: async () => {
            throw new Error(
              "Failed to load native module: pty.node, checked: build/Release, build/Debug, prebuilds/linux-x64: Error: Cannot find module './prebuilds/linux-x64//pty.node'",
            )
          },
          resolveNodePtyDir: () => dir,
          exists: (file) => file === releaseBinary,
          loadBinary: () => {
            throw Object.assign(
              new Error(
                `/lib/x86_64-linux-gnu/libc.so.6: version 'GLIBC_2.38' not found (required by ${releaseBinary})`,
              ),
              { code: 'ERR_DLOPEN_FAILED' },
            )
          },
          arch: 'x64',
        }),
    })

    const error = await manager.warmUp()
    expect(error).toContain("version 'GLIBC_2.38' not found")
    expect(error).not.toContain('Cannot find module')
  })
})
