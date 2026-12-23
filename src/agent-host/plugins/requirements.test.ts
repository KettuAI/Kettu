import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MarketListing } from '@shared/market-publish'
import { addressOf } from './requirements'
import { PluginsService, type PluginsDeps } from './service'
import { emptyPluginsFile } from './store'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-requires-'))
})
afterEach(() => rm(root, { recursive: true, force: true }))

/** A service whose Marketplace lists acme's plugins, each with the names it needs. */
function market(listed: Record<string, { requires?: string[]; permissions?: string[] }>) {
  let saved = emptyPluginsFile()
  const deps = {
    userDataPath: root,
    file: {
      load: () => Promise.resolve(structuredClone(saved)),
      save: (value: typeof saved) => void (saved = structuredClone(value)),
      flush: () => Promise.resolve(),
    },
    log: () => {},
    appVersion: '0.3.0',
    settings: () => Promise.resolve({ skills: [], servers: [] }),
    editSettings: () => Promise.resolve(),
    workflows: { remove: () => Promise.resolve(), changed: () => {} },
    listingNamed: (publisher: string, name: string) =>
      Promise.resolve(publisher === 'acme' && listed[name] ? name : null),
    kettu: (id: string) => {
      const listing = { id, handle: 'acme', slug: id, name: id, version: '1.0.0' } as MarketListing
      const manifest = {
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: id,
        version: '1.0.0',
        extensions: { 'sh.kettu': { format: 1, api: 1, script: './main.js', ...listed[id] } },
      }
      const files = { 'plugin.json': JSON.stringify(manifest), 'main.js': '' }
      return Promise.resolve({
        listing,
        files: Object.entries(files).map(([name, text]) => ({
          path: name,
          data: Buffer.from(text),
        })),
      })
    },
    changed: () => {},
  } as unknown as PluginsDeps
  const plugins = new PluginsService(deps)
  const inspect = (id: string) => plugins.inspect({ kind: 'kettu', id })
  const names = async () => (await plugins.list()).map((plugin) => plugin.contents.name).sort()
  return { plugins, inspect, names }
}

describe('a plugin that needs others', () => {
  it('shows each with what it asks for, those they need too, and installs them together', async () => {
    const { plugins, inspect, names } = market({
      app: { requires: ['acme/words', 'acme/none', 'local:mine'] },
      words: { requires: ['acme/app', 'acme/net'], permissions: ['network:api.example.com'] },
      net: {},
    })
    const plan = await inspect('app')
    expect(plan.requires?.map(({ plugin, state }) => `${plugin} ${state}`)).toEqual([
      'acme/words missing',
      'acme/none unavailable',
      'local:mine unavailable',
      'acme/net missing',
    ])
    expect(plan.requires![0]!.plan!.contents.permissions).toEqual(['network:api.example.com'])
    const tokens = plan.requires!.flatMap(({ plan: needed }) => needed?.token ?? [])
    const app = await plugins.install(plan.token, undefined, tokens)
    expect(await names()).toEqual(['app', 'net', 'words'])
    expect(app.requires?.map(({ state }) => state)).toEqual(['installed', 'missing', 'missing'])
  })

  it('shows what an installed one it needs is missing, and installs that too', async () => {
    const { plugins, inspect, names } = market({
      app: { requires: ['acme/words'] },
      words: { requires: ['acme/net'] },
      net: { requires: ['acme/words', 'acme/app'] },
    })
    const words = await plugins.install((await inspect('words')).token)
    const shown = async () => {
      const plan = await inspect('app')
      return { plan, states: plan.requires!.map(({ plugin, state }) => `${plugin} ${state}`) }
    }
    expect((await shown()).states).toEqual(['acme/words installed', 'acme/net missing'])
    await plugins.setEnabled(words.id, false)
    const { plan, states } = await shown()
    expect(states).toEqual(['acme/words off', 'acme/net missing'])
    const tokens = plan.requires!.flatMap(({ plan: needed }) => needed?.token ?? [])
    await plugins.install(plan.token, undefined, tokens)
    expect(await names()).toEqual(['app', 'net', 'words'])
    // All here now, each needing another in a ring.
    expect((await shown()).states).toEqual(['acme/words off', 'acme/net installed'])
  })

  it('is installed alone unless the user agreed to the others', async () => {
    const { plugins, inspect, names } = market({ app: { requires: ['acme/words'] }, words: {} })
    const plan = await inspect('app')
    await plugins.install(plan.token)
    expect(await names()).toEqual(['app'])
    // What was held for the plan went with it.
    const [words] = plan.requires!
    await expect(plugins.install(words!.plan!.token)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('never installs along a plan that was not shown with it', async () => {
    const { plugins, inspect, names } = market({ app: {}, other: {} })
    const [app, other] = [await inspect('app'), await inspect('other')]
    await expect(plugins.install(app.token, undefined, [other.token])).rejects.toMatchObject({
      code: 'not_found',
    })
    expect(await names()).toEqual([])
  })

  it('brings at most eight along', async () => {
    const many = Array.from({ length: 10 }, (_, n) => `n${n}`)
    const { inspect } = market({
      app: { requires: many.map((name) => `acme/${name}`) },
      ...Object.fromEntries(many.map((name) => [name, {}])),
    })
    const { requires } = await inspect('app')
    expect(requires!.filter(({ plan }) => plan)).toHaveLength(8)
    expect(requires!.slice(8).map(({ state }) => state)).toEqual(['unavailable', 'unavailable'])
  })
})

describe('what names a plugin', () => {
  it('starts with where it is from, unless the Marketplace says who publishes it', () => {
    const contents = { name: 'words' }
    const named = (source: object, origin: string | null = null) =>
      addressOf({ source, origin, contents } as never)
    expect(named({ kind: 'kettu', id: 'x' }, '@acme/words')).toBe('acme/words')
    expect(named({ kind: 'kettu', id: 'x' })).toBeNull()
    expect(named({ kind: 'local', path: '/acme/words' }, '@acme/words')).toBe('local:words')
    expect(named({ kind: 'github', url: 'https://github.com/Acme/Words' })).toBe(
      'github:acme/words',
    )
  })
})
