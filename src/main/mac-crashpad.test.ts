import { describe, expect, it, vi } from 'vitest'
import { cleanStaleCrashpadHandlers, parseDarwinPsOutput, type MacProcessRow } from './mac-crashpad'

const UID = 501
const APP_BUNDLE = '/Applications/Kettu.app'
const EXEC_PATH = `${APP_BUNDLE}/Contents/MacOS/Kettu`
const HANDLER_LINK = `${APP_BUNDLE}/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler`
const HANDLER_REAL = `${APP_BUNDLE}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler`
const CRASH_DB = '/Users/alice/Library/Application Support/Kettu/Crashpad'

const OLD_START = 'Fri Dec 25 08:00:00 2026'
const CURRENT_START = 'Fri Dec 25 10:00:00 2026'
const NEWER_START = 'Fri Dec 25 10:05:00 2026'

function crashpadArgs(
  options: {
    exe?: string
    database?: string
    productName?: string
    version?: string
    includeMonitorFlag?: boolean
  } = {},
): string {
  const {
    exe = HANDLER_LINK,
    database = CRASH_DB,
    productName = 'Kettu',
    version = '0.1.99',
    includeMonitorFlag = true,
  } = options
  const parts = [exe, '--no-rate-limit']
  if (includeMonitorFlag) parts.push('--monitor-self-annotation=ptype=crashpad-handler')
  if (database !== '') parts.push(`--database=${database}`)
  if (productName !== '') parts.push(`--annotation=_productName=${productName}`)
  if (version !== '') parts.push(`--annotation=_version=${version}`)
  parts.push('--annotation=plat=OS X', '--annotation=prod=Electron', '--annotation=ver=44.9.2')
  parts.push('--handshake-fd=17')
  return parts.join(' ')
}

function makeCurrentRow(pid = 5000): MacProcessRow {
  return {
    pid,
    ppid: 1,
    uid: UID,
    state: 'S',
    lstart: CURRENT_START,
    args: EXEC_PATH,
    comm: EXEC_PATH,
  }
}

describe('macOS stale chrome_crashpad_handler cleanup (#11286)', () => {
  it('parses macOS ps output with spaces in paths, OS X annotations, and single-digit days', () => {
    const raw = [
      `  1462     1   501 S    Fri Dec  5 08:00:00 2026 ${crashpadArgs({ version: '0.1.99' })}`,
      ` 32501  5000   501 S    Fri Dec 25 10:00:00 2026 ${crashpadArgs({ version: '0.1.107' })}`,
      'malformed line',
    ].join('\n')

    expect(parseDarwinPsOutput(raw)).toEqual([
      {
        pid: 1462,
        ppid: 1,
        uid: 501,
        state: 'S',
        lstart: 'Fri Dec  5 08:00:00 2026',
        args: crashpadArgs({ version: '0.1.99' }),
      },
      {
        pid: 32501,
        ppid: 5000,
        uid: 501,
        state: 'S',
        lstart: 'Fri Dec 25 10:00:00 2026',
        args: crashpadArgs({ version: '0.1.107' }),
      },
    ])
  })

  it('stops confirmed older crashpad handlers and logs no user paths or command lines', async () => {
    const olderSymlink: MacProcessRow = {
      pid: 1462,
      ppid: 1,
      uid: UID,
      state: 'S',
      lstart: OLD_START,
      args: crashpadArgs({ exe: HANDLER_LINK, version: '0.1.99' }),
      comm: HANDLER_LINK,
    }
    const olderReal: MacProcessRow = {
      pid: 1890,
      ppid: 1,
      uid: UID,
      state: 'S',
      lstart: 'Fri Dec 25 09:00:00 2026',
      args: crashpadArgs({ exe: HANDLER_REAL, version: '0.1.103' }),
      comm: HANDLER_REAL,
    }
    const currentHandler: MacProcessRow = {
      pid: 32501,
      ppid: 5000,
      uid: UID,
      state: 'S',
      lstart: CURRENT_START,
      args: crashpadArgs({ version: '0.1.107' }),
      comm: HANDLER_LINK,
    }
    const rows = [makeCurrentRow(5000), olderSymlink, olderReal, currentHandler]
    const killed: number[] = []
    const log = { info: vi.fn(), warn: vi.fn() }

    const stopped = await cleanStaleCrashpadHandlers({
      isPackaged: true,
      platform: 'darwin',
      execPath: EXEC_PATH,
      crashDumpsDir: CRASH_DB,
      productName: 'Kettu',
      currentVersion: '0.1.107',
      currentPid: 5000,
      uid: UID,
      log,
      realpath: async (p) => (p === HANDLER_LINK ? HANDLER_REAL : p),
      listProcesses: async () => rows,
      inspectProcess: async (pid) => rows.find((r) => r.pid === pid) ?? null,
      kill: (pid) => void killed.push(pid),
    })

    expect(stopped).toEqual([1462, 1890])
    expect(killed).toEqual([1462, 1890])

    const allLogs = [...log.info.mock.calls, ...log.warn.mock.calls].flat().join(' ')
    expect(allLogs).not.toContain('/Users/alice')
    expect(allLogs).not.toContain('/Applications/Kettu.app')
    expect(allLogs).not.toContain('--database=')
    expect(allLogs).not.toContain('chrome_crashpad_handler')
  })

  it.each<[string, Partial<MacProcessRow> & { args?: string }]>([
    [
      'different app bundle executable path',
      {
        args: crashpadArgs({
          exe: '/Applications/OtherApp.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler',
        }),
        comm: '/Applications/OtherApp.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler',
      },
    ],
    [
      'spoofed args whose kernel executable path (comm) does not match',
      {
        args: crashpadArgs({ version: '0.1.99' }),
        comm: '/usr/bin/python3',
      },
    ],
    [
      'different userData crashpad database folder',
      {
        args: crashpadArgs({
          database: '/Users/alice/Library/Application Support/Kettu Dev/Crashpad',
        }),
      },
    ],
    [
      'prefix-matching database folder that is not the exact directory',
      {
        args: crashpadArgs({ database: `${CRASH_DB}-other` }),
      },
    ],
    [
      'missing --database argument',
      {
        args: crashpadArgs({ database: '' }),
      },
    ],
    [
      'different _productName annotation',
      {
        args: crashpadArgs({ productName: 'OtherApp' }),
      },
    ],
    [
      'missing crashpad monitor-self annotation',
      {
        args: crashpadArgs({ includeMonitorFlag: false }),
      },
    ],
    [
      'same version as running Kettu',
      {
        args: crashpadArgs({ version: '0.1.107' }),
      },
    ],
    [
      'newer version than running Kettu',
      {
        args: crashpadArgs({ version: '0.1.108' }),
      },
    ],
    [
      'missing or invalid version annotation',
      {
        args: crashpadArgs({ version: '' }),
      },
    ],
    [
      'start time equal to current process',
      {
        lstart: CURRENT_START,
      },
    ],
    [
      'start time newer than current process',
      {
        lstart: NEWER_START,
      },
    ],
    [
      'unparseable start time',
      {
        lstart: 'not a date',
      },
    ],
    [
      'different user UID',
      {
        uid: UID + 1,
      },
    ],
    [
      'direct child of current process',
      {
        ppid: 5000,
      },
    ],
    [
      'zombie process state',
      {
        state: 'Z',
      },
    ],
  ])('leaves a process untouched when %s', async (_reason, overrides) => {
    const candidate: MacProcessRow = {
      pid: 2000,
      ppid: 1,
      uid: UID,
      state: 'S',
      lstart: OLD_START,
      args: crashpadArgs({ version: '0.1.99' }),
      comm: HANDLER_LINK,
      ...overrides,
    }
    const rows = [makeCurrentRow(5000), candidate]
    const killed: number[] = []

    const stopped = await cleanStaleCrashpadHandlers({
      isPackaged: true,
      platform: 'darwin',
      execPath: EXEC_PATH,
      crashDumpsDir: CRASH_DB,
      productName: 'Kettu',
      currentVersion: '0.1.107',
      currentPid: 5000,
      uid: UID,
      log: { info: vi.fn(), warn: vi.fn() },
      realpath: async (p) => p,
      listProcesses: async () => rows,
      inspectProcess: async (pid) => rows.find((r) => r.pid === pid) ?? null,
      kill: (pid) => void killed.push(pid),
    })

    expect(stopped).toEqual([])
    expect(killed).toEqual([])
  })

  it('aborts killing if the PID is reused or changed before the pre-kill identity check', async () => {
    const stale: MacProcessRow = {
      pid: 1462,
      ppid: 1,
      uid: UID,
      state: 'S',
      lstart: OLD_START,
      args: crashpadArgs({ version: '0.1.99' }),
      comm: HANDLER_LINK,
    }
    const reused: MacProcessRow = {
      pid: 1462,
      ppid: 1,
      uid: UID,
      state: 'S',
      lstart: NEWER_START,
      args: '/usr/bin/sleep 60',
      comm: '/usr/bin/sleep',
    }
    const killed: number[] = []

    const stopped = await cleanStaleCrashpadHandlers({
      isPackaged: true,
      platform: 'darwin',
      execPath: EXEC_PATH,
      crashDumpsDir: CRASH_DB,
      productName: 'Kettu',
      currentVersion: '0.1.107',
      currentPid: 5000,
      uid: UID,
      log: { info: vi.fn(), warn: vi.fn() },
      realpath: async (p) => p,
      listProcesses: async () => [makeCurrentRow(5000), stale],
      inspectProcess: async (pid) => (pid === 1462 ? reused : makeCurrentRow(5000)),
      kill: (pid) => void killed.push(pid),
    })

    expect(stopped).toEqual([])
    expect(killed).toEqual([])
  })

  it('does nothing when another Kettu main process from the same bundle is still running', async () => {
    const stale: MacProcessRow = {
      pid: 1462,
      ppid: 1,
      uid: UID,
      state: 'S',
      lstart: OLD_START,
      args: crashpadArgs({ version: '0.1.99' }),
      comm: HANDLER_LINK,
    }
    const otherMain: MacProcessRow = {
      pid: 1400,
      ppid: 1,
      uid: UID,
      state: 'S',
      lstart: OLD_START,
      args: EXEC_PATH,
      comm: EXEC_PATH,
    }
    const rows = [makeCurrentRow(5000), otherMain, stale]
    const killed: number[] = []

    const stopped = await cleanStaleCrashpadHandlers({
      isPackaged: true,
      platform: 'darwin',
      execPath: EXEC_PATH,
      crashDumpsDir: CRASH_DB,
      productName: 'Kettu',
      currentVersion: '0.1.107',
      currentPid: 5000,
      uid: UID,
      log: { info: vi.fn(), warn: vi.fn() },
      realpath: async (p) => p,
      listProcesses: async () => rows,
      inspectProcess: async (pid) => rows.find((r) => r.pid === pid) ?? null,
      kill: (pid) => void killed.push(pid),
    })

    expect(stopped).toEqual([])
    expect(killed).toEqual([])
  })

  it('does nothing on non-macOS, unpackaged builds, root, or 0.0.0 version', async () => {
    const stale: MacProcessRow = {
      pid: 1462,
      ppid: 1,
      uid: UID,
      state: 'S',
      lstart: OLD_START,
      args: crashpadArgs({ version: '0.1.99' }),
      comm: HANDLER_LINK,
    }
    const listProcesses = vi.fn(async () => [makeCurrentRow(5000), stale])
    const kill = vi.fn()
    const base = {
      execPath: EXEC_PATH,
      crashDumpsDir: CRASH_DB,
      productName: 'Kettu',
      currentVersion: '0.1.107',
      currentPid: 5000,
      uid: UID,
      log: { info: vi.fn(), warn: vi.fn() },
      realpath: async (p: string) => p,
      listProcesses,
      inspectProcess: async () => stale,
      kill,
    }

    await cleanStaleCrashpadHandlers({ ...base, isPackaged: false, platform: 'darwin' })
    await cleanStaleCrashpadHandlers({ ...base, isPackaged: true, platform: 'linux' })
    await cleanStaleCrashpadHandlers({ ...base, isPackaged: true, platform: 'darwin', uid: 0 })
    await cleanStaleCrashpadHandlers({
      ...base,
      isPackaged: true,
      platform: 'darwin',
      currentVersion: '0.0.0',
    })

    expect(listProcesses).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })
})
