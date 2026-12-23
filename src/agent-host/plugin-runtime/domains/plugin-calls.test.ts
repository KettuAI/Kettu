import { describe, expect, it } from 'vitest'
import type { PluginContents } from '@shared/plugins'
import type { PluginHostParts } from '../../host/plugin-domains'
import type { PluginRecord } from '../../plugins/store'
import { pluginCallsDomain, WaitingCalls } from './plugin-calls'

type Fn = (args: unknown, context: unknown) => unknown

interface Installed {
  source?: PluginRecord['source']
  origin?: string
  enabled?: boolean
  provides?: PluginContents['provides']
  fns?: Record<string, Fn>
}

/** Installed plugins by id, whose functions run here in place of their scripts. */
function setup(installed: Record<string, Installed>) {
  const did: [string, unknown][] = []
  const woken: string[] = []
  const records = Object.entries(installed).map(([id, plugin], at) => ({
    id,
    source: plugin.source ?? { kind: 'kettu', id: `listing-${id}` },
    origin: plugin.origin ?? `@acme/${id}`,
    enabled: plugin.enabled ?? true,
    installedAt: at,
    contents: { name: id, title: id.toUpperCase(), provides: plugin.provides ?? [] },
  })) as unknown as PluginRecord[]
  const parts = {
    plugins: { records: () => records },
    activity: { record: (id: string, entry: unknown) => did.push([id, entry]) },
    wake: (id: string, trigger: string) => {
      woken.push(`${id}:${trigger}`)
      return Promise.resolve()
    },
    pluginHost: {
      call: async (id: string, fn: string, [args, context]: [unknown, unknown]) =>
        (await installed[id]!.fns![fn]!(args, context)) ?? null,
    },
  } as unknown as PluginHostParts
  const domain = pluginCallsDomain(() => parts)
  const as =
    (pluginId: string) =>
    (plugin: unknown, fn: unknown, args?: unknown): Promise<unknown> =>
      Promise.resolve(
        domain.calls['plugins.call']!.run(
          { pluginId, record: (entry: unknown) => did.push([pluginId, entry]) } as never,
          [plugin, fn, args],
        ),
      )
  return { as, did, woken }
}

const named = (...names: string[]) => names.map((name) => ({ name, description: name }))

describe('a call from one plugin to another', () => {
  it('runs the function with who calls it, and shows on both pages', async () => {
    const { as, did, woken } = setup({
      app: {},
      words: { provides: named('find'), fns: { find: (args, context) => ({ args, context }) } },
    })
    expect(await as('app')('@Acme/Words', 'find', { q: 1 })).toEqual({
      args: { q: 1 },
      context: { from: { publisher: 'acme', name: 'app', plugin: 'acme/app' } },
    })
    expect(woken).toEqual(['words:provides'])
    expect(did).toEqual([
      ['app', { kind: 'plugin', target: 'WORDS' }],
      ['words', { kind: 'called', target: 'APP' }],
    ])
  })

  it('never lets one from a folder pass for a publisher', async () => {
    const { as } = setup({
      app: { source: { kind: 'local', path: '/plugins/app' }, origin: '@acme/app' },
      words: { provides: named('who'), fns: { who: (_args, context) => context } },
    })
    expect(await as('app')('acme/words', 'who')).toEqual({
      from: { publisher: null, name: 'app', plugin: 'local:app' },
    })
  })

  it('reaches only what the other plugin offers, while it is on', async () => {
    const { as, woken } = setup({
      app: {},
      words: { provides: named('find'), fns: { find: () => 1, secret: () => 2 } },
      off: { enabled: false, provides: named('find'), fns: { find: () => 1 } },
    })
    const call = as('app')
    await expect(call('acme/words', 'secret')).rejects.toThrow(/offers no function "secret"/)
    await expect(call('acme/words', 'constructor')).rejects.toThrow(/offers no function/)
    await expect(call('acme/words', { name: 'find' })).rejects.toThrow(/offers no function/)
    await expect(call('acme/off', 'find')).rejects.toThrow(/turned off/)
    await expect(call('acme/none', 'find')).rejects.toThrow(/not installed/)
    await expect(call('../words', 'find')).rejects.toThrow(/Name the plugin/)
    expect(woken).toEqual([])
  })

  it('checks the argument against the schema it declares', async () => {
    const inputSchema = {
      type: 'object' as const,
      properties: { word: { type: 'string' as const } },
      required: ['word'],
      additionalProperties: false as const,
    }
    const { as } = setup({
      app: {},
      words: {
        provides: [{ name: 'find', description: 'Finds', inputSchema }],
        fns: { find: (args) => args },
      },
    })
    expect(await as('app')('acme/words', 'find', { word: 'hi' })).toEqual({ word: 'hi' })
    await expect(as('app')('acme/words', 'find', { word: 5 })).rejects.toThrow(/word/)
    await expect(as('app')('acme/words', 'find')).rejects.toThrow()
  })

  it('refuses a circle and a chain that is too long', async () => {
    const calls: Record<string, ReturnType<ReturnType<typeof setup>['as']>> = {}
    const next = (from: string, to: string) => () => calls[from]!(`acme/${to}`, 'go')
    const host = setup({
      a: { provides: named('go'), fns: { go: next('a', 'b') } },
      b: { provides: named('go'), fns: { go: next('b', 'a') } },
      ...Object.fromEntries(
        [1, 2, 3, 4, 5, 6].map((n) => [
          `n${n}`,
          {
            provides: named('go'),
            fns: { go: n === 6 ? () => 'end' : next(`n${n}`, `n${n + 1}`) },
          },
        ]),
      ),
    })
    for (const id of ['a', 'b', 'n1', 'n2', 'n3', 'n4', 'n5']) calls[id] = host.as(id)
    await expect(calls.a!('acme/b', 'go')).rejects.toThrow(/wait for each other/)
    await expect(calls.a!('acme/a', 'go')).rejects.toThrow(/its own functions/)
    await expect(calls.n1!('acme/n2', 'go')).rejects.toThrow(/Too many plugins/)
    expect(await calls.n2!('acme/n3', 'go')).toBe('end')
    // Nothing is left waiting after the refusals.
    await expect(calls.a!('acme/b', 'go')).rejects.toThrow(/wait for each other/)
  })
})

describe('who waits for whom', () => {
  it('lets a plugin be called twice at once', async () => {
    const waiting = new WaitingCalls()
    await waiting.during('a', 'b', async () => {
      expect(waiting.waits('b', 'a')).toBe(false)
      expect(waiting.waits('a', 'b')).toBe(true)
      await waiting.during('c', 'b', () => Promise.resolve())
      expect(waiting.depth('b')).toBe(1)
    })
    expect(waiting.depth('b')).toBe(0)
  })
})
