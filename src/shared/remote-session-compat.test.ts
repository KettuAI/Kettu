import { describe, expect, it, vi } from 'vitest'
import { PortRequestError } from './port-rpc'
import {
  formatRemoteHostTooOld,
  isRawUnknownMethodMessage,
  isUnsupportedRemoteMethodError,
  REMOTE_AUTO_CONTINUE_MIN_VERSION,
  runCompatGoalAction,
} from './remote-session-compat'
import enCommon from './locales/en/common.json'
import zhCommon from './locales/zh-CN/common.json'
import enSession from './locales/en/session.json'
import zhSession from './locales/zh-CN/session.json'

describe('remote-session-compat (#13486)', () => {
  it('detects unknown_method, unsupported, and raw Unknown method wire errors', () => {
    expect(
      isUnsupportedRemoteMethodError(
        new PortRequestError({
          code: 'unknown_method',
          message: 'Unknown method "sessions.goalAction"',
        }),
      ),
    ).toBe(true)
    expect(isUnsupportedRemoteMethodError({ code: 'unsupported', message: 'Not supported' })).toBe(
      true,
    )
    expect(
      isUnsupportedRemoteMethodError(new Error('Unknown method "sessions.planContinue"')),
    ).toBe(true)
    expect(isUnsupportedRemoteMethodError({ code: 'busy', message: 'Host is busy' })).toBe(false)
    expect(isRawUnknownMethodMessage('Unknown method "sessions.planContinue"')).toBe(true)
    expect(isRawUnknownMethodMessage('')).toBe(true)
    expect(isRawUnknownMethodMessage('Custom localized message')).toBe(false)
  })

  it('falls back to sessions.cancel for Goal pause and cancel on older remote hosts while rethrowing for resume', async () => {
    const unknownMethod = new PortRequestError({
      code: 'unknown_method',
      message: 'Unknown method "sessions.goalAction"',
    })

    const cancelPause = vi.fn(async () => {})
    await expect(
      runCompatGoalAction({
        action: 'pause',
        callGoalAction: async () => {
          throw unknownMethod
        },
        callCancelFallback: cancelPause,
      }),
    ).resolves.toEqual({ fallback: 'cancel' })
    expect(cancelPause).toHaveBeenCalledTimes(1)

    const cancelStop = vi.fn(async () => {})
    await expect(
      runCompatGoalAction({
        action: 'cancel',
        callGoalAction: async () => {
          throw unknownMethod
        },
        callCancelFallback: cancelStop,
      }),
    ).resolves.toEqual({ fallback: 'cancel' })
    expect(cancelStop).toHaveBeenCalledTimes(1)

    // Resume cannot be emulated with sessions.cancel and propagates so UI shows an upgrade prompt.
    const cancelResume = vi.fn(async () => {})
    await expect(
      runCompatGoalAction({
        action: 'resume',
        callGoalAction: async () => {
          throw unknownMethod
        },
        callCancelFallback: cancelResume,
      }),
    ).rejects.toBe(unknownMethod)
    expect(cancelResume).not.toHaveBeenCalled()

    // Non-compatibility errors (e.g. offline) propagate directly without falling back.
    const offline = new PortRequestError({ code: 'host_offline', message: 'Offline' })
    const cancelOffline = vi.fn(async () => {})
    await expect(
      runCompatGoalAction({
        action: 'pause',
        callGoalAction: async () => {
          throw offline
        },
        callCancelFallback: cancelOffline,
      }),
    ).rejects.toBe(offline)
    expect(cancelOffline).not.toHaveBeenCalled()
  })

  it('formats host-named and version-aware upgrade prompts and keeps en/zh-CN keys in sync', () => {
    const translate = (key: string, values?: Record<string, string>) =>
      `${key}:${JSON.stringify(values ?? {})}`

    expect(
      formatRemoteHostTooOld(
        'sessions.goalAction',
        { hostName: 'Win-PC', hostVersion: 'v0.1.111' },
        translate,
      ),
    ).toBe(
      `session:remoteCompat.hostTooOldNamedVersion:${JSON.stringify({
        host: 'Win-PC',
        currentVersion: '0.1.111',
        version: REMOTE_AUTO_CONTINUE_MIN_VERSION['sessions.goalAction'],
      })}`,
    )

    expect(formatRemoteHostTooOld('sessions.planContinue', { hostName: 'Win-PC' }, translate)).toBe(
      `session:remoteCompat.hostTooOldNamed:${JSON.stringify({
        host: 'Win-PC',
        version: REMOTE_AUTO_CONTINUE_MIN_VERSION['sessions.planContinue'],
      })}`,
    )

    expect(formatRemoteHostTooOld('sessions.planContinue', {}, translate)).toBe(
      `session:remoteCompat.hostTooOld:${JSON.stringify({
        version: REMOTE_AUTO_CONTINUE_MIN_VERSION['sessions.planContinue'],
      })}`,
    )

    expect(Object.keys(enSession.remoteCompat).sort()).toEqual(
      Object.keys(zhSession.remoteCompat).sort(),
    )
    expect(enCommon.errors.hostTooOld).toBeTruthy()
    expect(zhCommon.errors.hostTooOld).toBeTruthy()
  })
})
