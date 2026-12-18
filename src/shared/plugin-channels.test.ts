import { describe, expect, it } from 'vitest'
import {
  channelKindsDisabledInSystem,
  channelKindsMatchSystem,
  PLUGIN_NOTICE_KINDS,
  systemEnabledNoticeKinds,
  type SystemNoticeSwitches,
} from './plugin-channels'

const SYSTEM_WITHOUT_TURN_ENDED: SystemNoticeSwitches = {
  permission: true,
  turnEnded: false,
  error: true,
  routines: false,
  planLimits: true,
}

describe('plugin channel system-notification helpers', () => {
  it('lists enabled system notification kinds in canonical order', () => {
    expect(systemEnabledNoticeKinds(SYSTEM_WITHOUT_TURN_ENDED)).toEqual([
      'permission',
      'error',
      'planLimits',
    ])
    expect(
      systemEnabledNoticeKinds({
        permission: false,
        turnEnded: false,
        error: false,
        routines: false,
        planLimits: false,
      }),
    ).toEqual([])
    expect(
      systemEnabledNoticeKinds({
        permission: true,
        turnEnded: true,
        error: true,
        routines: true,
        planLimits: true,
      }),
    ).toEqual([...PLUGIN_NOTICE_KINDS])
  })

  it('reports only channel kinds that are turned off in system notifications', () => {
    // Channel still sends turnEnded and routines even though system notifications turned them off.
    expect(
      channelKindsDisabledInSystem(
        ['routines', 'permission', 'turnEnded', 'turnEnded'],
        SYSTEM_WITHOUT_TURN_ENDED,
      ),
    ).toEqual(['turnEnded', 'routines'])

    // A channel choosing a strict subset of system notifications is intentional and not a mismatch.
    expect(channelKindsDisabledInSystem(['permission'], SYSTEM_WITHOUT_TURN_ENDED)).toEqual([])
    expect(channelKindsDisabledInSystem([], SYSTEM_WITHOUT_TURN_ENDED)).toEqual([])
  })

  it('detects whether channel kinds match system notifications regardless of order or duplicates', () => {
    expect(
      channelKindsMatchSystem(['planLimits', 'error', 'permission'], SYSTEM_WITHOUT_TURN_ENDED),
    ).toBe(true)
    expect(
      channelKindsMatchSystem(
        ['permission', 'error', 'planLimits', 'error'],
        SYSTEM_WITHOUT_TURN_ENDED,
      ),
    ).toBe(true)
    expect(channelKindsMatchSystem(['permission', 'error'], SYSTEM_WITHOUT_TURN_ENDED)).toBe(false)
    expect(
      channelKindsMatchSystem(
        ['permission', 'turnEnded', 'error', 'planLimits'],
        SYSTEM_WITHOUT_TURN_ENDED,
      ),
    ).toBe(false)
  })

  it('round-trips a one-shot copy from system notifications into a matching channel state', () => {
    const copied = systemEnabledNoticeKinds(SYSTEM_WITHOUT_TURN_ENDED)
    expect(channelKindsMatchSystem(copied, SYSTEM_WITHOUT_TURN_ENDED)).toBe(true)
    expect(channelKindsDisabledInSystem(copied, SYSTEM_WITHOUT_TURN_ENDED)).toEqual([])
  })
})
