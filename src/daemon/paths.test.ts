import { describe, expect, it } from 'vitest'
import { candidateBridgeDataDirs, desktopDataPath, runAgentsCli } from './agents-cli'
import { pairSshForward } from './pair'
import {
  DATA_ENV,
  dataPath,
  HomeDirectoryError,
  logFolderPath,
  pairSshUser,
  safeHome,
  safeSystemUser,
  safeUid,
} from './paths'
import { resolveCliDaemonTarget } from './runtime'
import { inspectSystemdService, isServiceInstalled, type ServiceDeps } from './service'

function systemError(syscall: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`A system error occurred: ${syscall} returned ENOENT`), {
    code: 'ERR_SYSTEM_ERROR',
    errno: -2,
    syscall,
  })
}

describe('daemon safe home/user lookup under arbitrary container UIDs (#12497)', () => {
  const throwingHome = (): string => {
    throw systemError('uv_os_homedir')
  }
  const throwingUserInfo = (): never => {
    throw systemError('uv_os_get_passwd')
  }

  it('falls back safely when os.homedir throws ERR_SYSTEM_ERROR / ENOENT', () => {
    expect(safeHome({}, throwingHome)).toBeUndefined()
    expect(safeHome({ HOME: '   ' }, throwingHome)).toBeUndefined()
    expect(safeHome({ HOME: '/home/node' }, throwingHome)).toBe('/home/node')
    expect(safeHome({}, () => '/home/alice')).toBe('/home/alice')
  })

  it('guards os.userInfo username and uid lookups without throwing', () => {
    expect(safeSystemUser(throwingUserInfo)).toBeUndefined()
    expect(safeSystemUser(() => ({ username: '   ' }))).toBeUndefined()
    expect(safeSystemUser(() => ({ username: 'node' }))).toBe('node')

    expect(safeUid(null, throwingUserInfo)).toBe(-1)
    expect(safeUid(() => 10001, throwingUserInfo)).toBe(10001)
    expect(safeUid(null, () => ({ uid: 1000 }))).toBe(1000)

    expect(pairSshUser({}, throwingUserInfo)).toBeUndefined()
    expect(pairSshUser({ USER: 'container-user' }, throwingUserInfo)).toBe('container-user')
    expect(pairSshUser({ USER: 'bad user\n' }, throwingUserInfo)).toBeUndefined()
    expect(pairSshUser({ USER: 'env-user' }, () => ({ username: 'passwd-user' }))).toBe(
      'passwd-user',
    )
  })

  it('resolves dataPath and logFolderPath without home when DATA_ENV or absolute XDG is set', () => {
    const withDataEnv = { [DATA_ENV]: '/data/kettu' }
    expect(dataPath({ platform: 'linux', home: undefined, env: withDataEnv, cwd: '/' })).toBe(
      '/data/kettu',
    )
    expect(logFolderPath({ platform: 'linux', home: undefined, env: withDataEnv, cwd: '/' })).toBe(
      '/data/kettu/logs',
    )

    const withXdg = { XDG_DATA_HOME: '/var/lib/kettu-data', XDG_STATE_HOME: '/var/lib/kettu-state' }
    expect(dataPath({ platform: 'linux', home: undefined, env: withXdg, cwd: '/' })).toBe(
      '/var/lib/kettu-data/kettu',
    )
    expect(logFolderPath({ platform: 'linux', home: undefined, env: withXdg, cwd: '/' })).toBe(
      '/var/lib/kettu-state/kettu/logs',
    )

    expect(() => dataPath({ platform: 'linux', home: undefined, env: {}, cwd: '/' })).toThrow(
      HomeDirectoryError,
    )
    expect(() => logFolderPath({ platform: 'linux', home: undefined, env: {}, cwd: '/' })).toThrow(
      HomeDirectoryError,
    )
    expect(() => dataPath({ platform: 'darwin', home: undefined, env: {}, cwd: '/' })).toThrow(
      HomeDirectoryError,
    )
  })

  it('returns null SSH forward in kettu pair when passwd entry and USER are absent', () => {
    const listening = { state: 'listening' as const, port: 4567, addresses: [], on: ['127.0.0.1'] }
    expect(pairSshForward({}, listening, true, 'box', throwingUserInfo)).toBeNull()
    expect(pairSshForward({ USER: 'dev' }, listening, true, 'box', throwingUserInfo)).toEqual({
      port: 4567,
      host: '127.0.0.1',
      target: 'dev@box',
    })
    expect(
      pairSshForward(
        { SSH_CONNECTION: '10.0.0.2 50000 10.0.0.1 22' },
        listening,
        true,
        'box',
        () => ({ username: 'alice' }),
      ),
    ).toEqual({
      port: 4567,
      host: '127.0.0.1',
      target: 'alice@10.0.0.1',
    })
  })

  it('resolves CLI daemon targets and service probes without home when DATA_ENV or XDG is set', async () => {
    const target = await resolveCliDaemonTarget({
      platform: 'linux',
      home: undefined,
      env: { [DATA_ENV]: '/data/kettu' },
      cwd: '/',
      uid: 10001,
      probeControl: async () => null,
    })
    expect(target.dataPath).toBe('/data/kettu')
    expect(target.logDir).toBe('/data/kettu/logs')

    const xdgTarget = await resolveCliDaemonTarget({
      platform: 'linux',
      home: undefined,
      env: { XDG_DATA_HOME: '/var/lib/xdg-data', XDG_STATE_HOME: '/var/lib/xdg-state' },
      cwd: '/',
      uid: 10001,
      probeControl: async () => null,
      inspectService: async () => null,
    })
    expect(xdgTarget.dataPath).toBe('/var/lib/xdg-data/kettu')
    expect(xdgTarget.logDir).toBe('/var/lib/xdg-state/kettu/logs')

    const serviceDeps: ServiceDeps = {
      platform: 'linux',
      home: undefined,
      env: {},
      uid: 10001,
      run: async () => ({ code: 1, stdout: '', stderr: 'no bus' }),
    }
    expect(await isServiceInstalled(serviceDeps)).toBe(false)
    expect(await inspectSystemdService(serviceDeps)).toBeNull()
  })

  it('handles unset home in kettu agents CLI commands cleanly', async () => {
    expect(desktopDataPath({ platform: 'linux', home: undefined, env: {} })).toBeNull()
    expect(
      candidateBridgeDataDirs({
        platform: 'linux',
        home: undefined,
        env: { [DATA_ENV]: '/data/kettu' },
        cwd: '/',
      }),
    ).toEqual(['/data/kettu'])
    expect(
      candidateBridgeDataDirs({
        platform: 'linux',
        home: undefined,
        env: {},
        cwd: '/',
      }),
    ).toEqual([])

    let stdout = ''
    let stderr = ''
    expect(
      await runAgentsCli(['--help'], {
        platform: 'linux',
        home: '',
        env: {},
        cwd: '/',
        stdout: (text) => {
          stdout += text
        },
        stderr: (text) => {
          stderr += text
        },
      }),
    ).toBe(0)
    expect(stdout).toContain('kettu agents')
    expect(stderr).toBe('')

    stderr = ''
    expect(
      await runAgentsCli(['list'], {
        platform: 'linux',
        home: '',
        env: {},
        cwd: '/',
        stdout: () => {},
        stderr: (text) => {
          stderr += text
        },
      }),
    ).toBe(1)
    expect(stderr).toContain('Cannot determine the home directory')
  })
})
