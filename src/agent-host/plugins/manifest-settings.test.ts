import { describe, expect, it } from 'vitest'
import { parseSettings } from './manifest-settings'

const options = [
  { value: 'a', title: 'A' },
  { value: 'b', title: { en: 'B', 'zh-CN': '乙' } },
]
const read = (...settings: unknown[]) => parseSettings(settings, 'settings', [], true)
const one = (fields: Record<string, unknown>) => ({ key: 'it', title: 'It', ...fields })

describe('the settings a manifest declares', () => {
  it('reads every field of the newer types', () => {
    const { settings } = read(
      one({ type: 'number', min: 1, max: 9, step: 2, unit: { en: 'days' }, default: 3 }),
      { ...one({ type: 'multiselect', options, default: ['b'], required: true }), key: 'any' },
      { ...one({ type: 'color', default: '#ABC' }), key: 'tint' },
    )
    expect(settings).toMatchObject([
      { type: 'number', min: 1, max: 9, step: 2, unit: 'days', default: 3 },
      { type: 'multiselect', default: ['b'], required: true },
      { type: 'color', default: '#aabbcc' },
    ])
  })

  it('puts a heading over the setting after it, and drops one over nothing', () => {
    const { settings, sections } = read(
      { type: 'section', title: 'One' },
      { type: 'section', title: 'Two', description: 'Of two' },
      one({ type: 'boolean' }),
      { type: 'section', title: 'Three' },
    )
    expect(settings).toHaveLength(1)
    expect(sections).toEqual([{ before: 'it', title: 'Two', description: 'Of two' }])
  })

  it('takes a condition on a setting before it, with values that setting can hold', () => {
    const mode = { key: 'mode', title: 'Mode', type: 'select', options }
    const when = (showWhen: unknown) => read(mode, one({ type: 'string', showWhen }))
    expect(when({ key: 'mode', is: 'a' }).settings[1]!.showWhen).toEqual({ key: 'mode', is: ['a'] })
    for (const refused of [
      { key: 'mode', is: 'c' },
      { key: 'mode', is: [] },
      { key: 'mode' },
      { key: 'it', is: 'a' },
      { key: 'later', is: 'a' },
      { key: 'mode', is: 'a', not: 'b' },
      'mode',
    ]) {
      expect(() => when(refused), JSON.stringify(refused)).toThrow(/showWhen/)
    }
    const secret = { key: 'token', title: 'Token', type: 'secret' }
    const onSecret = one({ type: 'string', showWhen: { key: 'token', is: 'x' } })
    expect(() => read(secret, onSecret)).toThrow(/showWhen/)
  })

  it.each([
    ['a type it does not know', { type: 'slider' }],
    ['a default of another type', { type: 'number', default: '5' }],
    ['a default out of range', { type: 'number', max: 3, default: 5 }],
    ['a default that is not an option', { type: 'multiselect', options, default: ['c'] }],
    ['a default for a model', { type: 'model', default: { provider: 'p', model: 'm' } }],
    ['a default for a secret', { type: 'secret', default: 'x' }],
    ['a default that is no whole path', { type: 'folder', default: './notes' }],
    ['a least above the most', { type: 'number', min: 5, max: 1 }],
    ['a step of nothing', { type: 'number', step: 0 }],
    ['a range on a text', { type: 'string', min: 1 }],
    ['a unit on a text', { type: 'string', unit: 'days' }],
    ['a list without options', { type: 'multiselect' }],
    ['options on a number', { type: 'number', options }],
    ['a switch that is required', { type: 'boolean', required: true }],
  ])('refuses %s', (_, fields) => {
    expect(() => read(one(fields))).toThrow(/settings\[0\]/)
  })
})
