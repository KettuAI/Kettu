import { describe, expect, it } from 'vitest'
import type { HostInfo } from './remote/host-admin'
import type { UpdateStatus } from './updates'
import {
  compareStrictSemver,
  countBusyHostWork,
  evaluateSshAutoUpdate,
  isRemoteStatusInFlight,
  isSshDaemonStrictlyOlder,
  isValidDesktopReleaseVersion,
  isValidRemoteDaemonVersion,
  parseSemver,
  type SshAutoUpdateCandidateInput,
} from './ssh-auto-update'

const HOST_INFO = (overrides: Partial<HostInfo> = {}): HostInfo => ({
  name: 'Kettu',
  version: '0.1.40',
  system: 'Ubuntu 24.04',
  userDataPath: '/home/dev/.local/share/kettu',
  isPackaged: true,
  sharing: false,
  updates: true,
  remoteUpdateFlow: true,
  remoteSwitch: false,
  remoteReset: true,
  thumbnails: false,
  ...overrides,
})

const UPDATE_STATUS = (overrides: Partial<UpdateStatus> = {}): UpdateStatus => ({
  state: { kind: 'idle', checkedAt: null },
  mode: 'install',
  readOnly: false,
  current: '0.1.40',
  updatedFrom: null,
  dismissed: null,
  restartWhenIdle: null,
  phase: 'idle',
  ...overrides,
})

const BASE_INPUT = (
  overrides: Partial<SshAutoUpdateCandidateInput> = {},
): SshAutoUpdateCandidateInput => ({
  enabled: true,
  desktopVersion: '0.1.42',
  desktopIsDev: false,
  host: {
    id: 'ssh-host-1',
    hasSsh: true,
    connectionState: 'online',
    version: '0.1.40',
  },
  hostInfo: HOST_INFO(),
  remoteStatus: UPDATE_STATUS(),
  sshUpdateState: null,
  hasRestartSession: false,
  hasPendingAction: false,
  hasLegacyIdleWait: false,
  attemptedVersion: null,
  ...overrides,
})

describe('ssh-auto-update semver helpers', () => {
  it('parses strict semver strings and normalizes leading v and build metadata', () => {
    expect(parseSemver('0.1.42')).toEqual({
      major: 0,
      minor: 1,
      patch: 42,
      prerelease: null,
      normalized: '0.1.42',
    })
    expect(parseSemver(' v1.2.3-beta.1+sha123 ')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: 'beta.1',
      normalized: '1.2.3-beta.1',
    })
    expect(parseSemver('')).toBeNull()
    expect(parseSemver('latest')).toBeNull()
    expect(parseSemver('0.1')).toBeNull()
  })

  it('orders semver versions including prereleases without falling back to lexical guesses', () => {
    expect(compareStrictSemver('0.1.40', '0.1.42')).toBeLessThan(0)
    expect(compareStrictSemver('0.1.42', '0.1.42')).toBe(0)
    expect(compareStrictSemver('0.2.0', '0.1.99')).toBeGreaterThan(0)
    expect(compareStrictSemver('0.1.42-beta.1', '0.1.42')).toBeLessThan(0)
    expect(compareStrictSemver('0.1.42-beta.2', '0.1.42-beta.10')).toBeLessThan(0)
    expect(compareStrictSemver('0.1.42-1', '0.1.42-alpha')).toBeLessThan(0)
    expect(compareStrictSemver('invalid', '0.1.42')).toBeNull()
  })

  it('rejects 0.0.0 local dev builds and desktop prereleases from triggering auto-updates', () => {
    expect(isValidDesktopReleaseVersion('0.0.0')).toBe(false)
    expect(isValidDesktopReleaseVersion('0.0.0-dev.1')).toBe(false)
    expect(isValidDesktopReleaseVersion('0.1.42-beta.1')).toBe(false)
    expect(isValidDesktopReleaseVersion('0.1.42')).toBe(true)

    expect(isValidRemoteDaemonVersion('0.0.0')).toBe(false)
    expect(isValidRemoteDaemonVersion('0.1.40')).toBe(true)
    expect(isValidRemoteDaemonVersion('0.1.42-rc.1')).toBe(true)

    expect(isSshDaemonStrictlyOlder('0.1.40', '0.1.42')).toBe(true)
    expect(isSshDaemonStrictlyOlder('0.1.42-rc.1', '0.1.42')).toBe(true)
    expect(isSshDaemonStrictlyOlder('0.1.42', '0.1.42')).toBe(false)
    expect(isSshDaemonStrictlyOlder('0.1.43', '0.1.42')).toBe(false)
    expect(isSshDaemonStrictlyOlder('0.1.40', '0.0.0')).toBe(false)
    expect(isSshDaemonStrictlyOlder('0.0.0', '0.1.42')).toBe(false)
    expect(isSshDaemonStrictlyOlder('0.1.40', '0.1.42-beta.1')).toBe(false)
  })
})

describe('evaluateSshAutoUpdate', () => {
  it('triggers native remote-admin update for an older connected SSH daemon with AdminUpdates', () => {
    expect(evaluateSshAutoUpdate(BASE_INPUT())).toEqual({
      action: 'trigger',
      channel: 'remote-admin',
      fromVersion: '0.1.40',
      targetVersion: '0.1.42',
    })
  })

  it('triggers legacy ssh channel when remote hostInfo reports updates: false', () => {
    expect(
      evaluateSshAutoUpdate(
        BASE_INPUT({
          hostInfo: HOST_INFO({ updates: false, remoteUpdateFlow: false }),
          remoteStatus: null,
        }),
      ),
    ).toEqual({
      action: 'trigger',
      channel: 'ssh',
      fromVersion: '0.1.40',
      targetVersion: '0.1.42',
    })
  })

  it('waits for hostInfo and remoteStatus before choosing a channel', () => {
    expect(evaluateSshAutoUpdate(BASE_INPUT({ hostInfo: null, remoteStatus: null }))).toEqual({
      action: 'wait_for_info',
    })
    expect(
      evaluateSshAutoUpdate(
        BASE_INPUT({ hostInfo: HOST_INFO({ updates: true }), remoteStatus: null }),
      ),
    ).toEqual({
      action: 'wait_for_info',
    })
  })

  it('skips when disabled, non-SSH, offline, dev desktop, dev remote, or same/newer remote version', () => {
    expect(evaluateSshAutoUpdate(BASE_INPUT({ enabled: false }))).toEqual({
      action: 'skip',
      reason: 'disabled',
    })
    expect(
      evaluateSshAutoUpdate(
        BASE_INPUT({
          host: { id: 'h1', hasSsh: false, connectionState: 'online', version: '0.1.40' },
        }),
      ),
    ).toEqual({
      action: 'skip',
      reason: 'not_ssh',
    })
    expect(
      evaluateSshAutoUpdate(
        BASE_INPUT({
          host: { id: 'h1', hasSsh: true, connectionState: 'offline', version: '0.1.40' },
        }),
      ),
    ).toEqual({
      action: 'skip',
      reason: 'offline',
    })
    expect(evaluateSshAutoUpdate(BASE_INPUT({ desktopVersion: '0.0.0' }))).toEqual({
      action: 'skip',
      reason: 'invalid_desktop_version',
    })
    expect(evaluateSshAutoUpdate(BASE_INPUT({ desktopIsDev: true }))).toEqual({
      action: 'skip',
      reason: 'invalid_desktop_version',
    })
    expect(
      evaluateSshAutoUpdate(
        BASE_INPUT({
          host: { id: 'h1', hasSsh: true, connectionState: 'online', version: '0.0.0' },
          hostInfo: HOST_INFO({ version: '0.0.0' }),
          remoteStatus: UPDATE_STATUS({ current: '0.0.0' }),
        }),
      ),
    ).toEqual({
      action: 'skip',
      reason: 'invalid_remote_version',
    })
    expect(
      evaluateSshAutoUpdate(
        BASE_INPUT({
          host: { id: 'h1', hasSsh: true, connectionState: 'online', version: '0.1.42' },
          hostInfo: HOST_INFO({ version: '0.1.42' }),
          remoteStatus: UPDATE_STATUS({ current: '0.1.42' }),
        }),
      ),
    ).toEqual({
      action: 'skip',
      reason: 'not_older',
    })
    expect(
      evaluateSshAutoUpdate(
        BASE_INPUT({
          host: { id: 'h1', hasSsh: true, connectionState: 'online', version: '0.1.45' },
          hostInfo: HOST_INFO({ version: '0.1.45' }),
          remoteStatus: UPDATE_STATUS({ current: '0.1.45' }),
        }),
      ),
    ).toEqual({
      action: 'skip',
      reason: 'not_older',
    })
  })

  it('prefers live remoteStatus.current over a stale host.version snapshot', () => {
    expect(
      evaluateSshAutoUpdate(
        BASE_INPUT({
          host: { id: 'h1', hasSsh: true, connectionState: 'online', version: '0.1.40' },
          hostInfo: HOST_INFO({ version: '0.1.42' }),
          remoteStatus: UPDATE_STATUS({ current: '0.1.42' }),
        }),
      ),
    ).toEqual({
      action: 'skip',
      reason: 'not_older',
    })
  })

  it('skips when an update is already in flight or remote updater is off', () => {
    expect(evaluateSshAutoUpdate(BASE_INPUT({ hasRestartSession: true }))).toEqual({
      action: 'skip',
      reason: 'in_flight',
    })
    expect(evaluateSshAutoUpdate(BASE_INPUT({ sshUpdateState: 'updating' }))).toEqual({
      action: 'skip',
      reason: 'in_flight',
    })
    expect(evaluateSshAutoUpdate(BASE_INPUT({ hasPendingAction: true }))).toEqual({
      action: 'skip',
      reason: 'in_flight',
    })
    expect(evaluateSshAutoUpdate(BASE_INPUT({ hasLegacyIdleWait: true }))).toEqual({
      action: 'skip',
      reason: 'in_flight',
    })
    expect(
      evaluateSshAutoUpdate(
        BASE_INPUT({
          remoteStatus: UPDATE_STATUS({
            state: { kind: 'ready', version: '0.1.42' },
            phase: 'waiting_for_idle',
            restartWhenIdle: { sessions: 1 },
          }),
        }),
      ),
    ).toEqual({
      action: 'skip',
      reason: 'in_flight',
    })
    expect(
      evaluateSshAutoUpdate(
        BASE_INPUT({
          remoteStatus: UPDATE_STATUS({
            state: { kind: 'off', reason: 'unsupported' },
            phase: 'off',
          }),
        }),
      ),
    ).toEqual({
      action: 'skip',
      reason: 'unsupported_remote',
    })
    expect(
      isRemoteStatusInFlight(
        UPDATE_STATUS({
          state: { kind: 'downloading', version: '0.1.42', percent: 40, manual: true },
          phase: 'downloading',
        }),
      ),
    ).toBe(true)
  })

  it('deduplicates per (hostId, desktopVersion) and re-enables once desktop advances to a newer version', () => {
    expect(evaluateSshAutoUpdate(BASE_INPUT({ attemptedVersion: '0.1.42' }))).toEqual({
      action: 'skip',
      reason: 'already_attempted',
    })
    expect(
      evaluateSshAutoUpdate(
        BASE_INPUT({
          desktopVersion: '0.1.43',
          attemptedVersion: '0.1.42',
        }),
      ),
    ).toEqual({
      action: 'trigger',
      channel: 'remote-admin',
      fromVersion: '0.1.40',
      targetVersion: '0.1.43',
    })
  })
})

describe('countBusyHostWork', () => {
  it('counts only active non-subagent unarchived sessions and live busy terminals', () => {
    expect(
      countBusyHostWork(
        [
          { status: 'running', archivedAt: null },
          { status: 'awaiting_permission', archivedAt: null },
          { status: 'running', origin: 'subagent', archivedAt: null },
          { status: 'running', archivedAt: 12345 },
          { status: 'idle', archivedAt: null },
        ],
        [
          { busy: true, exitCode: null },
          { busy: true, exitCode: 0 },
          { busy: false, exitCode: null },
        ],
      ),
    ).toEqual({ sessions: 2, terminals: 1 })
  })
})
