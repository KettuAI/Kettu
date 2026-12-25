import { afterEach, describe, expect, it, vi } from 'vitest'
import { PAGE_RECOVERY_ARG } from '@shared/page-recovery'
import { DEBUG_ENV } from '@shared/debug'
import { OPENED_AT_LOGIN_FLAG } from './login-item'

const appState = { isPackaged: true }

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return appState.isPackaged
    },
    commandLine: {
      hasSwitch: () => false,
      getSwitchValue: () => '',
      appendSwitch: vi.fn(),
    },
    getPath: () => '/tmp/kettu-debug-test',
    whenReady: () => Promise.resolve(),
  },
}))

vi.mock('./events', () => ({
  broadcast: vi.fn(),
}))

vi.mock('./log', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

import { prepareRelaunch } from './debug-mode'

describe('debug-mode prepareRelaunch', () => {
  const originalArgv = process.argv
  const originalDebugEnv = process.env[DEBUG_ENV]

  afterEach(() => {
    process.argv = originalArgv
    if (originalDebugEnv === undefined) delete process.env[DEBUG_ENV]
    else process.env[DEBUG_ENV] = originalDebugEnv
    appState.isPackaged = true
  })

  it('adds one-shot --page-recovery when restarting after repeated crashes and strips it on normal restarts', () => {
    process.argv = ['Kettu', '--user-data-dir=/tmp/u', PAGE_RECOVERY_ARG]
    expect(prepareRelaunch(false)).toEqual({
      args: ['--user-data-dir=/tmp/u'],
    })

    expect(prepareRelaunch(false, { pageRecovery: true })).toEqual({
      args: ['--user-data-dir=/tmp/u', PAGE_RECOVERY_ARG],
    })

    expect(prepareRelaunch(true, { pageRecovery: true })).toEqual({
      args: ['--user-data-dir=/tmp/u', '--debug', PAGE_RECOVERY_ARG],
    })
  })

  it('keeps persistent flags without duplication and strips one-shot flags, deep links, and opened files in packaged runs', () => {
    process.argv = [
      'Kettu',
      '--user-data-dir=/tmp/isolated-data',
      '--user-data-dir=/tmp/isolated-data',
      '--use-mock-keychain',
      '--verbose',
      '--debug',
      '--remote-debugging-port=9222',
      '--updated',
      OPENED_AT_LOGIN_FLAG,
      '--safe-theme',
      '--safe-mode=1',
      '--squirrel-firstrun',
      '-psn_0_12345',
      'kettu://session/abc',
      '/path/to/opened-file.md',
      '--',
      '/another/opened-file.txt',
    ]

    expect(prepareRelaunch(true)).toEqual({
      args: ['--user-data-dir=/tmp/isolated-data', '--use-mock-keychain', '--verbose', '--debug'],
    })

    expect(prepareRelaunch(false)).toEqual({
      args: ['--user-data-dir=/tmp/isolated-data', '--use-mock-keychain', '--verbose'],
    })
  })

  it('keeps the dev entry point and debugging port while stripping one-shot arguments in unpackaged runs', () => {
    appState.isPackaged = false
    process.argv = [
      'Electron',
      'out/main/index.js',
      '--remote-debugging-port=9333',
      '--use-mock-keychain',
      OPENED_AT_LOGIN_FLAG,
      '--safe-theme',
      '--updated',
      'kettu://marketplace/test',
      '/tmp/one-shot-file.md',
    ]

    expect(prepareRelaunch(true)).toEqual({
      args: ['out/main/index.js', '--remote-debugging-port=9333', '--use-mock-keychain'],
    })
    expect(process.env[DEBUG_ENV]).toBe('1')

    expect(prepareRelaunch(false)).toEqual({
      args: ['out/main/index.js', '--remote-debugging-port=9333', '--use-mock-keychain'],
    })
    expect(process.env[DEBUG_ENV]).toBeUndefined()
  })
})
