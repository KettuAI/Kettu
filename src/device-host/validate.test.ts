import { describe, expect, it } from 'vitest'
import { parseDeviceAccessFile } from '../agent-host/devices/access'
import { computerValidators } from '../agent-host/validate/methods/computer'
import { ValidationError, validators } from './validate'

describe('deviceId validation for Android USB serial "?" (#15031)', () => {
  const computer = computerValidators()

  it('accepts android:? and android serials containing ? across device-host, access store, and computer RPCs', () => {
    expect(validators['devices.open']({ deviceId: 'android:?', sessionId: 's1' })).toEqual({
      deviceId: 'android:?',
      sessionId: 's1',
    })
    expect(
      validators['devices.screenshot']({ deviceId: 'android:K1P?1', sessionId: 's1' }),
    ).toEqual({
      deviceId: 'android:K1P?1',
      sessionId: 's1',
    })
    expect(
      validators['devices.open']({ deviceId: 'android:192.168.1.5:5555', sessionId: 's1' }),
    ).toEqual({ deviceId: 'android:192.168.1.5:5555', sessionId: 's1' })

    expect(parseDeviceAccessFile({ allowed: ['android:?', 'android:K1P?1', 'ios:?'] })).toEqual({
      version: 1,
      allowed: ['android:?', 'android:K1P?1'],
    })

    expect(computer['devices.forget']({ deviceId: 'android:?' })).toEqual({
      deviceId: 'android:?',
    })
    expect(computer['devices.revokeAccess']({ deviceId: 'android:?', sessionId: 's1' })).toEqual({
      deviceId: 'android:?',
      sessionId: 's1',
    })
  })

  it('keeps rejecting ? on non-android ids and unsafe characters on android ids', () => {
    for (const bad of ['ios:?', 'ios-sim:?', 'avd:?', 'android:', 'android:a/b', 'android:a;b']) {
      expect(() => validators['devices.open']({ deviceId: bad, sessionId: 's1' })).toThrow(
        ValidationError,
      )
      expect(() => computer['devices.forget']({ deviceId: bad })).toThrow()
    }
  })
})
