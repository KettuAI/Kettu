import { describe, expect, it } from 'vitest'
import type { HostInfo } from './remote/host-admin'
import type { UpdateStatus } from './updates'
import { evaluateSshAutoUpdate, type SshAutoUpdateCandidateInput } from './ssh-auto-update'

function makeHostInfo(overrides: Partial<HostInfo> = {}): HostInfo {
  return {
    name: 'Linux SSH Box',
    version: '0.1.77',
    system: 'Linux 6.8 (x64)',
    userDataPath: '/home/user/.local/share/kettu',
    isPackaged: true,
    sharing: false,
    updates: true,
    remoteSwitch: false,
    remoteReset: true,
    thumbnails: false,
    ...overrides,
  }
}

function makeStatus(overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    current: '0.1.77',
    mode: 'install',
    readOnly: false,
    dismissed: null,
    updatedFrom: null,
    restartWhenIdle: null,
    phase: 'idle',
    channel: 'stable',
    state: { kind: 'idle', checkedAt: 1_700_000_000_000 },
    ...overrides,
  }
}

function makeInput(
  overrides: Partial<SshAutoUpdateCandidateInput> = {},
): SshAutoUpdateCandidateInput {
  return {
    enabled: true,
    desktopVersion: '0.1.78',
    desktopIsDev: false,
    desktopChannel: 'stable',
    desktopIsBetaBuild: false,
    host: {
      id: 'ssh-host-1',
      hasSsh: true,
      connectionState: 'online',
      version: '0.1.77',
    },
    hostInfo: makeHostInfo(),
    remoteStatus: makeStatus(),
    sshUpdateState: null,
    hasRestartSession: false,
    hasPendingAction: false,
    hasLegacyIdleWait: false,
    attemptedVersion: null,
    ...overrides,
  }
}

describe('evaluateSshAutoUpdate channel isolation (#6490)', () => {
  it('skips stable remote-admin SSH hosts when desktop runs on the beta channel', () => {
    expect(
      evaluateSshAutoUpdate(
        makeInput({
          desktopChannel: 'beta',
          remoteStatus: makeStatus({ channel: 'stable' }),
        }),
      ),
    ).toEqual({ action: 'skip', reason: 'channel_mismatch' })

    // Also skips when the running desktop version is an active beta build even after switching channel back.
    expect(
      evaluateSshAutoUpdate(
        makeInput({
          desktopChannel: 'stable',
          desktopIsBetaBuild: true,
          remoteStatus: makeStatus({ channel: 'stable' }),
        }),
      ),
    ).toEqual({ action: 'skip', reason: 'channel_mismatch' })

    // Older remote daemons omitting `channel` default to stable and must also be skipped for beta desktops.
    expect(
      evaluateSshAutoUpdate(
        makeInput({
          desktopChannel: 'beta',
          remoteStatus: makeStatus({ channel: undefined }),
        }),
      ),
    ).toEqual({ action: 'skip', reason: 'channel_mismatch' })
  })

  it('skips legacy SSH fallback daemons when desktop runs a beta release', () => {
    expect(
      evaluateSshAutoUpdate(
        makeInput({
          desktopChannel: 'beta',
          hostInfo: makeHostInfo({ updates: false }),
          remoteStatus: null,
        }),
      ),
    ).toEqual({ action: 'skip', reason: 'channel_mismatch' })
  })

  it('allows beta desktop to auto-update remote-admin SSH hosts that opted into beta', () => {
    expect(
      evaluateSshAutoUpdate(
        makeInput({
          desktopChannel: 'beta',
          remoteStatus: makeStatus({ channel: 'beta' }),
        }),
      ),
    ).toEqual({
      action: 'trigger',
      channel: 'remote-admin',
      fromVersion: '0.1.77',
      targetVersion: '0.1.78',
    })
  })

  it('allows stable desktop to auto-update older stable and beta SSH hosts', () => {
    expect(
      evaluateSshAutoUpdate(
        makeInput({
          desktopChannel: 'stable',
          remoteStatus: makeStatus({ channel: 'stable' }),
        }),
      ),
    ).toEqual({
      action: 'trigger',
      channel: 'remote-admin',
      fromVersion: '0.1.77',
      targetVersion: '0.1.78',
    })

    expect(
      evaluateSshAutoUpdate(
        makeInput({
          desktopChannel: 'stable',
          hostInfo: makeHostInfo({ updates: false }),
          remoteStatus: null,
        }),
      ),
    ).toEqual({
      action: 'trigger',
      channel: 'ssh',
      fromVersion: '0.1.77',
      targetVersion: '0.1.78',
    })
  })

  it('skips SSH fallback auto-updates when hostInfo explicitly reports an unavailable reason (#6971)', () => {
    for (const reason of ['container', 'foreground', 'development', 'package_manager'] as const) {
      expect(
        evaluateSshAutoUpdate(
          makeInput({
            desktopChannel: 'stable',
            hostInfo: makeHostInfo({ updates: false, updatesUnavailableReason: reason }),
            remoteStatus: null,
          }),
        ),
      ).toEqual({ action: 'skip', reason: 'unsupported_remote' })
    }
  })
})
