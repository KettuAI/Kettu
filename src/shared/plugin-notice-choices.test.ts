import { describe, expect, it } from 'vitest'
import {
  isPluginNoticeChoices,
  pluginNoticeShown,
  readPluginNoticeChoices,
} from './plugin-notice-choices'
import { pluginSlotKey } from './plugin-slot-key'

const kind = pluginSlotKey('p0123456789ab', 'build-failed')
const other = pluginSlotKey('p0123456789ab', 'build-passed')

describe('the choices kept for kinds of plugins’ notifications', () => {
  it('reads those it knows of a stored list, and leaves out the rest', () => {
    const stored = {
      [kind]: { sound: 'chime', when: 'background', later: true },
      [other]: { sound: 'gong', when: 'never' },
      'build-failed': { sound: 'pop' },
      __proto__: { sound: 'pop' },
    }
    expect(readPluginNoticeChoices(stored)).toEqual({
      [kind]: { sound: 'chime', when: 'background' },
    })
    for (const value of [null, [], 'chime', 1]) expect(readPluginNoticeChoices(value)).toEqual({})
  })

  it('takes a change only when all of it is known', () => {
    expect(isPluginNoticeChoices({})).toBe(true)
    expect(isPluginNoticeChoices({ [kind]: { sound: 'none' }, [other]: {} })).toBe(true)
    for (const value of [
      null,
      [],
      { [kind]: true },
      { [kind]: { sound: '../a.wav' } },
      { [kind]: { when: 'always' } },
      { [kind]: { later: true } },
      { 'build-failed': { sound: 'pop' } },
    ]) {
      expect(isPluginNoticeChoices(value), JSON.stringify(value)).toBe(false)
    }
  })
})

describe('whether a plugin’s notification shows', () => {
  const settings = (
    plugins: boolean,
    pluginSlots: Record<string, boolean> = {},
    pluginKinds = {},
  ) => ({ appearance: { pluginSlots }, notifications: { plugins, pluginKinds } })

  it('shows one without a kind, and a kind the user has not changed', () => {
    expect(pluginNoticeShown(settings(true), null, true)).toEqual({})
    expect(pluginNoticeShown(settings(true), kind, true)).toEqual({})
  })

  it('keeps away a kind that is off, and every one while those of plugins are', () => {
    const off = settings(true, { [kind]: false })
    expect(pluginNoticeShown(off, kind, false)).toBeNull()
    expect(pluginNoticeShown(off, other, false)).toEqual({})
    expect(pluginNoticeShown(settings(false, { [kind]: true }), kind, false)).toBeNull()
    expect(pluginNoticeShown(settings(false), null, false)).toBeNull()
  })

  it('waits until Kettu is not in front, and gives the sound that was picked', () => {
    const chosen = settings(true, {}, { [kind]: { sound: 'chime', when: 'background' } })
    expect(pluginNoticeShown(chosen, kind, true)).toBeNull()
    expect(pluginNoticeShown(chosen, kind, false)).toEqual({ sound: 'chime' })
  })
})
