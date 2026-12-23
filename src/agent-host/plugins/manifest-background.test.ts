import { describe, expect, it } from 'vitest'
import { parseManifest } from './manifest'

const read = (entry: Record<string, unknown>) =>
  parseManifest(
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'watch',
      extensions: {
        'sh.kettu': {
          format: 1,
          script: './main.js',
          api: 1,
          permissions: ['background'],
          ...entry,
        },
      },
    }),
    '0.3.0',
  )
const MINUTE = 60_000

describe('what a manifest says of running in the background', () => {
  it('reads an interval, named schedules and a start with Kettu', () => {
    expect(read({ background: { every: '15m' } }).kettu?.background).toEqual({
      start: false,
      schedules: [{ name: 'default', every: 15 * MINUTE }],
    })
    expect(read({ background: [{ name: 'mail', every: '2h' }] }).kettu?.background).toEqual({
      start: false,
      schedules: [{ name: 'mail', every: 120 * MINUTE }],
    })
    expect(read({ background: { start: true } }).kettu?.background).toEqual({
      start: true,
      schedules: [],
    })
    expect(read({}).kettu?.background).toBeNull()
  })

  it('leaves it out, and says so, without the permission', () => {
    const { kettu, warnings } = read({ background: { start: true }, permissions: [] })
    expect(kettu?.background).toBeNull()
    expect(warnings).toHaveLength(1)
  })

  it.each([
    ['less than a minute', { every: '30s' }],
    ['no time at all', { every: '0m' }],
    ['a number', { every: 15 }],
    ['more than a year', { every: '9000h' }],
    ['a field it does not know', { cron: '* * * * *' }],
    ['a name twice', [mail('5m'), mail('6m')]],
    [
      'a name of the interval twice',
      { every: '5m', schedules: [{ name: 'default', every: '5m' }] },
    ],
    ['a name with a slash', [{ name: 'a/b', every: '5m' }]],
    ['a text', '15m'],
  ])('refuses %s', (_, background) => {
    expect(() => read({ background })).toThrow(/background/)
  })
})

function mail(every: string) {
  return { name: 'mail', every }
}

describe('what a manifest offers other plugins and needs of them', () => {
  it('reads both, with the names as Kettu writes them', () => {
    const { kettu } = read({
      provides: [{ name: 'find', description: 'Finds a word' }],
      requires: ['@Acme/Words', 'acme/words', 'github:Acme/Tools/Plugins/Words', 'local:words'],
    })
    expect(kettu?.provides).toEqual([{ name: 'find', description: 'Finds a word' }])
    expect(kettu?.requires).toEqual([
      'acme/words',
      'github:acme/tools/plugins/words',
      'local:words',
    ])
  })

  it.each([
    ['a function twice', { provides: [offered('find'), offered('find')] }],
    ['a name no script can export', { provides: [offered('find-word')] }],
    ['no description', { provides: [{ name: 'find' }] }],
    ['a schema that is not an object', { provides: [{ ...offered('find'), inputSchema: 1 }] }],
    ['a name with no publisher', { requires: ['words'] }],
    ['a path out of the repository', { requires: ['github:acme/tools/../other'] }],
    ['an address', { requires: ['https://github.com/acme/tools'] }],
  ])('refuses %s', (_, entry) => {
    expect(() => read(entry)).toThrow(/provides|requires/)
  })
})

function offered(name: string) {
  return { name, description: name }
}
