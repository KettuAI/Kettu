import { describe, expect, it } from 'vitest'
import {
  checkSetting,
  effectiveSetting,
  emptyRequired,
  settingFromScalar,
  settingScalar,
  settingsForClients,
  settingTravels,
  shownSettings,
  type PluginSetting,
  type PluginSettingType,
} from './plugin-settings'

const setting = (type: PluginSettingType, more: Partial<PluginSetting> = {}): PluginSetting => ({
  key: type,
  type,
  title: type,
  ...more,
})
const options = [
  { value: 'a', title: 'A' },
  { value: 'b', title: 'B' },
]

/** For each type: what it takes, as it keeps it, and what it refuses. */
const CASES: [PluginSetting, [unknown, unknown][], unknown[]][] = [
  [setting('boolean'), [[true, true]], ['true', 1, null]],
  [setting('string'), [['x', 'x']], [1, null, 'x'.repeat(2049)]],
  [setting('text'), [['a\nb', 'a\nb']], [1, 'x'.repeat(50_001)]],
  [
    setting('url'),
    [
      [' https://a.example ', 'https://a.example'],
      ['', ''],
    ],
    ['ftp://a.example', 'https://u:p@a.example', 'a.example'],
  ],
  [setting('secret'), [], ['x']],
  [
    setting('number', { min: 1, max: 9, step: 0.5 }),
    [
      [1.5, 1.5],
      [9, 9],
      [null, null],
    ],
    ['5', 0.5, 9.5, 1.2, NaN, Infinity],
  ],
  [setting('select', { options }), [['a', 'a']], ['c', '', ['a']]],
  [
    setting('multiselect', { options }),
    [
      [
        ['b', 'a', 'b'],
        ['a', 'b'],
      ],
      [[], []],
    ],
    ['a', ['c'], [1], null],
  ],
  [
    setting('folder'),
    [
      ['/home/ada', '/home/ada'],
      ['~/notes', '~/notes'],
      ['C:\\notes', 'C:\\notes'],
      ['', ''],
    ],
    ['notes', './notes', '../x', 5, '/a\u0000b'],
  ],
  [setting('file'), [['/a.txt', '/a.txt']], ['a.txt']],
  [
    setting('model'),
    [
      [
        { provider: 'p', model: 'm' },
        { provider: 'p', model: 'm' },
      ],
      [
        { agent: 'codex', model: 'm' },
        { agent: 'codex', model: 'm' },
      ],
      [null, null],
    ],
    ['m', {}, { provider: 'p' }, { provider: 'p', agent: 'a', model: 'm' }, { model: 'm', x: 1 }],
  ],
  [setting('agent'), [['codex', 'codex']], [1, 'x'.repeat(300)]],
  [
    setting('color'),
    [
      ['#ABC', '#aabbcc'],
      ['#3B82F6', '#3b82f6'],
      ['', ''],
    ],
    ['red', '#12', '#12345678', 'url(x)'],
  ],
  [
    setting('shortcut'),
    [
      ['Mod+Shift+K', 'Mod+Shift+K'],
      ['', ''],
    ],
    ['K', 'Mod+C', 5],
  ],
  [
    setting('date'),
    [
      ['2028-02-29', '2028-02-29'],
      ['', ''],
    ],
    ['2026-02-29', '2026-13-01', '26-1-1', '2026-12-31T00:00', 5],
  ],
]

describe('what each type of setting takes', () => {
  it.each(CASES)('$type', (declared, takes, refuses) => {
    for (const [given, kept] of takes) {
      expect(checkSetting(declared, given), JSON.stringify(given)).toEqual({ value: kept })
    }
    for (const given of refuses) {
      expect(checkSetting(declared, given), JSON.stringify(given)?.slice(0, 80)).toHaveProperty(
        'error',
      )
    }
  })

  it('goes back to the default when what is kept no longer fits', () => {
    const limit = setting('number', { min: 1, max: 9, default: 5 })
    expect(effectiveSetting(limit, 3)).toBe(3)
    expect(effectiveSetting(limit, 30)).toBe(5)
    expect(effectiveSetting(limit, 'three')).toBe(5)
    expect(effectiveSetting(setting('number'), undefined)).toBeNull()
    expect(effectiveSetting(setting('multiselect', { options }), ['gone'])).toEqual([])
    expect(effectiveSetting(setting('secret'), 'leaked')).toBeNull()
  })
})

describe('settings that depend on others', () => {
  const settings = [
    setting('select', { key: 'mode', options }),
    setting('string', { key: 'name', required: true, showWhen: { key: 'mode', is: ['b'] } }),
    setting('date', { key: 'day', required: true, showWhen: { key: 'name', is: ['x'] } }),
  ]
  const keys = (values: Record<string, unknown>) =>
    shownSettings(settings, values).map(({ key }) => key)

  it('shows one only while the setting it follows shows and holds the value', () => {
    expect(keys({})).toEqual(['mode'])
    expect(keys({ mode: 'b' })).toEqual(['mode', 'name'])
    expect(keys({ mode: 'b', name: 'x' })).toEqual(['mode', 'name', 'day'])
    expect(keys({ mode: 'a', name: 'x' })).toEqual(['mode'])
  })

  it('asks for a required one only while it shows', () => {
    const missing = (values: Record<string, unknown>) =>
      emptyRequired(settings, values, []).map(({ key }) => key)
    expect(missing({})).toEqual([])
    expect(missing({ mode: 'b', name: '  ' })).toEqual(['name'])
    expect(missing({ mode: 'b', name: 'x' })).toEqual(['day'])
  })
})

describe('settings on their way to others', () => {
  const settings = [
    setting('string'),
    setting('folder'),
    setting('number'),
    setting('model'),
    setting('color'),
  ]

  it('gives a client that knows the first types nothing it cannot draw', () => {
    const sent = settingsForClients({ settings, name: 'x' })
    expect(sent.settings.map(({ key, type }) => [key, type])).toEqual([
      ['string', 'string'],
      ['folder', 'string'],
      ['color', 'string'],
    ])
    expect(sent).toMatchObject({ allSettings: settings, name: 'x' })
    const old = { settings: [setting('boolean')] }
    expect(settingsForClients(old)).toBe(old)
  })

  it('keeps what belongs to one computer there', () => {
    const stay = CASES.map(([{ type }]) => type).filter((type) => !settingTravels(type))
    expect(stay).toEqual(['secret', 'folder', 'file', 'model', 'agent', 'shortcut'])
  })

  it('reads back what the settings tools carry as text', () => {
    const list = setting('multiselect', { options })
    const model = setting('model')
    for (const [declared, value] of [
      [list, ['a']],
      [model, { provider: 'p', model: 'm' }],
      [setting('number'), 4],
    ] as const) {
      expect(settingFromScalar(declared, settingScalar(value as never))).toEqual({ value })
    }
    expect(settingFromScalar(model, null)).toEqual({ value: null })
    expect(settingFromScalar(list, 'a')).toHaveProperty('error')
    expect(settingFromScalar(model, '{"provider":')).toHaveProperty('error')
  })
})
