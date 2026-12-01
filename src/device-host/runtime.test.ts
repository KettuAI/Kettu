import { describe, expect, it } from 'vitest'
import { nodeCommand } from './runtime'

describe('nodeCommand', () => {
  it('resolves the macOS Helper binary and sets ELECTRON_RUN_AS_NODE under Electron', () => {
    const mainExec = '/Applications/Kettu.app/Contents/MacOS/Kettu'
    const helperExec =
      '/Applications/Kettu.app/Contents/Frameworks/Kettu Helper.app/Contents/MacOS/Kettu Helper'

    expect(
      nodeCommand(
        { PATH: '/usr/bin' },
        {
          isElectron: true,
          execPath: mainExec,
          platform: 'darwin',
          exists: (file) => file === helperExec,
        },
      ),
    ).toEqual({
      file: helperExec,
      env: { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' },
    })
  })

  it('falls back to execPath under Electron when the macOS Helper binary is missing', () => {
    const mainExec = '/Applications/Kettu.app/Contents/MacOS/Kettu'

    expect(
      nodeCommand(
        { PATH: '/usr/bin' },
        {
          isElectron: true,
          execPath: mainExec,
          platform: 'darwin',
          exists: () => false,
        },
      ),
    ).toEqual({
      file: mainExec,
      env: { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' },
    })
  })

  it('leaves standalone Node.js untouched without injecting ELECTRON_RUN_AS_NODE', () => {
    const env = { PATH: '/usr/bin' }

    expect(
      nodeCommand(env, {
        isElectron: false,
        execPath: '/opt/homebrew/bin/node',
        platform: 'darwin',
        exists: () => true,
      }),
    ).toEqual({
      file: '/opt/homebrew/bin/node',
      env,
    })
  })

  it('replaces case variants of ELECTRON_RUN_AS_NODE on Windows under Electron', () => {
    const result = nodeCommand(
      { Path: 'C:\\Windows\\System32', electron_run_as_node: '0' },
      {
        isElectron: true,
        execPath: 'C:\\Program Files\\Kettu\\Kettu.exe',
        platform: 'win32',
      },
    )

    expect(result).toEqual({
      file: 'C:\\Program Files\\Kettu\\Kettu.exe',
      env: { Path: 'C:\\Windows\\System32', ELECTRON_RUN_AS_NODE: '1' },
    })
    expect('electron_run_as_node' in result.env).toBe(false)
  })
})
