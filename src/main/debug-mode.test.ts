import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  const originalAppImage = process.env['APPIMAGE']
  const originalPlatform = process.platform

  beforeEach(() => {
    delete process.env['APPIMAGE']
  })

  afterEach(() => {
    process.argv = originalArgv
    if (originalDebugEnv === undefined) delete process.env[DEBUG_ENV]
    else process.env[DEBUG_ENV] = originalDebugEnv
    if (originalAppImage === undefined) delete process.env['APPIMAGE']
    else process.env['APPIMAGE'] = originalAppImage
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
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

  it('preserves space-separated switch values while still dropping one-shot files and deep links', () => {
    process.argv = [
      'Kettu',
      '--user-data-dir',
      '/custom/profile',
      '--proxy-server',
      'http://127.0.0.1:7897',
      '--ozone-platform',
      'wayland',
      '--user-data-dir',
      '/custom/profile',
      '--remote-debugging-port',
      '9222',
      '--verbose',
      '/path/to/opened-file.md',
      'kettu://session/abc',
      '--',
      '/after-separator.txt',
    ]

    expect(prepareRelaunch(false)).toEqual({
      args: [
        '--user-data-dir',
        '/custom/profile',
        '--proxy-server',
        'http://127.0.0.1:7897',
        '--ozone-platform',
        'wayland',
        '--verbose',
      ],
    })

    expect(prepareRelaunch(true)).toEqual({
      args: [
        '--user-data-dir',
        '/custom/profile',
        '--proxy-server',
        'http://127.0.0.1:7897',
        '--ozone-platform',
        'wayland',
        '--verbose',
        '--debug',
      ],
    })
  })

  it('does not pair a dangling value switch with another flag, deep link, or post-separator arg', () => {
    process.argv = ['Kettu', '--user-data-dir', '--verbose', '/path/to/file.md']
    expect(prepareRelaunch(false)).toEqual({
      args: ['--user-data-dir', '--verbose'],
    })

    process.argv = ['Kettu', '--user-data-dir', 'kettu://session/abc', '/path/to/file.md']
    expect(prepareRelaunch(false)).toEqual({
      args: ['--user-data-dir'],
    })

    process.argv = ['Kettu', '--user-data-dir', '--', '/path/to/file.md']
    expect(prepareRelaunch(false)).toEqual({
      args: ['--user-data-dir'],
    })
  })

  it('keeps space-separated switch values before and after the dev entry point in unpackaged runs', () => {
    appState.isPackaged = false
    process.argv = [
      'Electron',
      '--user-data-dir',
      '/tmp/dev-profile',
      'out/main/index.js',
      '--remote-debugging-port',
      '9333',
      '/tmp/one-shot-file.md',
      'kettu://session/xyz',
    ]

    expect(prepareRelaunch(false)).toEqual({
      args: [
        '--user-data-dir',
        '/tmp/dev-profile',
        'out/main/index.js',
        '--remote-debugging-port',
        '9333',
      ],
    })
  })

  it('sets execPath to process.env.APPIMAGE only for packaged Linux AppImage runs', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    process.env['APPIMAGE'] = '/home/user/Applications/Kettu.AppImage'
    process.argv = ['Kettu', '--user-data-dir', '/custom/profile']

    expect(prepareRelaunch(false)).toEqual({
      execPath: '/home/user/Applications/Kettu.AppImage',
      args: ['--user-data-dir', '/custom/profile'],
    })

    expect(prepareRelaunch(true, { pageRecovery: true })).toEqual({
      execPath: '/home/user/Applications/Kettu.AppImage',
      args: ['--user-data-dir', '/custom/profile', '--debug', PAGE_RECOVERY_ARG],
    })

    // Whitespace-only APPIMAGE is ignored.
    process.env['APPIMAGE'] = '   '
    expect(prepareRelaunch(false)).toEqual({
      args: ['--user-data-dir', '/custom/profile'],
    })

    // Unpackaged dev runs keep Electron's own executable even if APPIMAGE is inherited.
    process.env['APPIMAGE'] = '/home/user/Applications/Kettu.AppImage'
    appState.isPackaged = false
    process.argv = ['Electron', 'out/main/index.js']
    expect(prepareRelaunch(false)).toEqual({
      args: ['out/main/index.js'],
    })

    // Non-Linux platforms ignore APPIMAGE.
    appState.isPackaged = true
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    process.argv = ['Kettu', '--verbose']
    expect(prepareRelaunch(false)).toEqual({
      args: ['--verbose'],
    })
  })
})
