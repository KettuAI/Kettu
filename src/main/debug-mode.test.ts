import { afterEach, describe, expect, it, vi } from 'vitest'
import { PAGE_RECOVERY_ARG } from '@shared/page-recovery'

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

  afterEach(() => {
    process.argv = originalArgv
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
})
