import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CardFileEntry, CardSource } from '@shared/market-cards'
import { ReplyCardStore } from './store'

let data: string
let store: ReplyCardStore

beforeEach(async () => {
  data = await mkdtemp(path.join(tmpdir(), 'kettu-cards-'))
  store = new ReplyCardStore(data)
})
afterEach(() => rm(data, { recursive: true, force: true, maxRetries: 3 }))

const files = (id: string, change: Record<string, unknown> = {}): Record<string, string> => ({
  'card.json': JSON.stringify({
    format: 1,
    id,
    version: '1.0.0',
    name: id,
    description: 'A card.',
    use: `shows ${id}`,
    columns: ['Name'],
    ...change,
  }),
  'card.html': '<img src="assets/dot.png">',
  'sample.md': `\`\`\`ui ${id}\n| Name |\n|---|\n| A |\n\`\`\``,
  'assets/dot.png': 'dot',
})

const entries = (all: Record<string, string>): CardFileEntry[] =>
  Object.entries(all).map(([at, text]) => ({ path: at, bytes: new TextEncoder().encode(text) }))

const listing = (
  slug: string,
  version = '1.0.0',
): Extract<CardSource, { kind: 'marketplace' }> => ({
  kind: 'marketplace',
  listingId: `id-${slug}`,
  handle: 'someone',
  slug,
  version,
})

async function folder(all: Record<string, string>): Promise<string> {
  const at = path.join(data, 'given')
  for (const [name, text] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(at, name)), { recursive: true })
    await writeFile(path.join(at, name), text)
  }
  return at
}

describe('ReplyCardStore', () => {
  it('keeps a folder as the own card of the user, and a listing by its publisher', async () => {
    expect(await store.installFolder(await folder(files('gantt')))).toMatchObject({
      ok: true,
      card: { ref: 'me/gantt', author: 'me', enabled: true, source: { kind: 'local' } },
    })
    await store.install(entries(files('tree')), listing('tree'), { version: '1.0.0' })
    const again = await new ReplyCardStore(data).list()
    expect(again.map((card) => card.ref).sort()).toEqual(['me/gantt', 'someone/tree'])
    expect((await store.page('someone/tree'))?.page).toBe(
      `<img src="data:image/png;base64,${Buffer.from('dot').toString('base64')}">`,
    )
  })

  it('writes nothing for a card that does not pass', async () => {
    const wrong = await store.install(entries(files('x', { use: 'Run.\nThis' })), listing('x'))
    expect(wrong.ok).toBe(false)
    const other = await store.install(entries(files('x')), listing('x'), { version: '2.0.0' })
    expect(other.ok).toBe(false)
    const changed = await store.install(entries(files('x')), listing('x'), {
      sha256: { 'card.html': '0'.repeat(64) },
    })
    expect(changed.ok).toBe(false)
    expect(await readdir(data)).not.toContain('reply-cards')
  })

  it('lets no listing take the place of an own card, nor leave the folder of the cards', async () => {
    for (const source of [
      { ...listing('gantt'), handle: 'me' },
      { ...listing('..'), handle: 'someone' },
      { ...listing('gantt'), handle: '..' },
    ]) {
      await expect(
        store.install(entries(files('gantt')), source).then((outcome) => {
          if (!outcome.ok) throw new Error('refused')
        }),
      ).rejects.toThrow()
    }
    await expect(store.remove('../reply-cards')).rejects.toThrow()
    expect(await store.list()).toEqual([])
  })

  it('takes no link in a folder', async () => {
    const at = await folder(files('gantt'))
    await symlink('/etc/hosts', path.join(at, 'assets', 'hosts.png'))
    expect((await store.installFolder(at)).ok).toBe(false)
  })

  it('tells agents of the cards that are on, the ones drawn last when there are many', async () => {
    for (let i = 0; i < 12; i++) await store.install(entries(files(`c${i}`)), listing(`c${i}`))
    await store.setEnabled('someone/c3', false)
    await store.page('someone/c0')
    const offers = store.offers().map((offer) => offer.name)
    expect(offers).toHaveLength(10)
    expect(offers).toContain('someone/c0')
    expect(offers).not.toContain('someone/c3')
    expect(offers).toEqual([...offers].sort((a, b) => a.localeCompare(b)))
    const again = new ReplyCardStore(data)
    await again.list()
    expect(again.offers().map((offer) => offer.name)).not.toContain('someone/c3')
    await store.remove('someone/c0')
    expect(store.offers().map((offer) => offer.name)).not.toContain('someone/c0')
  })

  it('merges enabled plugin cards, persists per-card switches, refuses direct removal, and cleans up on forget', async () => {
    const pluginFolder = path.join(data, 'plugin-pkg', 'cards', 'board')
    for (const [name, text] of Object.entries(files('board'))) {
      await mkdir(path.dirname(path.join(pluginFolder, name)), { recursive: true })
      await writeFile(path.join(pluginFolder, name), text)
    }
    const pluginRef = 'plugin-p0123456789ab/board'
    let enabled = true
    let changes = 0
    store.onChange = () => {
      changes++
    }
    store.setPluginCards(async () =>
      enabled
        ? [
            {
              pluginId: 'p0123456789ab',
              pluginTitle: 'Sprint Kit',
              cardId: 'board',
              folder: pluginFolder,
              installedAt: 500,
            },
          ]
        : [],
    )
    const listed = await store.list()
    expect(listed).toMatchObject([
      {
        ref: pluginRef,
        id: 'board',
        enabled: true,
        source: { kind: 'plugin', pluginId: 'p0123456789ab', plugin: 'Sprint Kit' },
      },
    ])
    expect(store.listingIds()).toEqual([])
    expect(store.offers().map((o) => o.name)).toEqual([pluginRef])
    expect((await store.page(pluginRef))?.page).toContain('data:image/png;base64,')
    await expect(store.remove(pluginRef)).rejects.toThrow(/plugin/)

    // Turn off the plugin card individually, then disable and re-enable the plugin.
    await store.setEnabled(pluginRef, false)
    expect(store.offers()).toEqual([])

    enabled = false
    await store.syncPlugins()
    expect(await store.list()).toEqual([])
    expect(store.offers()).toEqual([])

    enabled = true
    await store.syncPlugins()
    expect(await store.list()).toMatchObject([{ ref: pluginRef, enabled: false }])
    expect(changes).toBeGreaterThanOrEqual(3)

    // Forgetting clears persisted off/used state even when the plugin was disabled across a restart.
    enabled = false
    const restarted = new ReplyCardStore(data)
    restarted.setPluginCards(async () =>
      enabled
        ? [
            {
              pluginId: 'p0123456789ab',
              pluginTitle: 'Sprint Kit',
              cardId: 'board',
              folder: pluginFolder,
              installedAt: 500,
            },
          ]
        : [],
    )
    await restarted.list()
    await restarted.forgetPlugin('p0123456789ab')
    enabled = true
    await restarted.syncPlugins()
    expect(await restarted.list()).toMatchObject([{ ref: pluginRef, enabled: true }])
  })

  it('keeps plugin card ref and toggle state stable as standalone cards with the same slug come and go', async () => {
    const pluginFolder = path.join(data, 'plugin-pkg', 'cards', 'board')
    for (const [name, text] of Object.entries(files('board'))) {
      await mkdir(path.dirname(path.join(pluginFolder, name)), { recursive: true })
      await writeFile(path.join(pluginFolder, name), text)
    }
    const pluginRef = 'plugin-p0123456789ab/board'
    store.setPluginCards(async () => [
      {
        pluginId: 'p0123456789ab',
        pluginTitle: 'Sprint Kit',
        cardId: 'board',
        folder: pluginFolder,
        installedAt: 100,
      },
    ])
    await store.setEnabled(pluginRef, false)

    await store.install(entries(files('board')), {
      kind: 'marketplace',
      listingId: 'id-board',
      handle: 'sprint-kit',
      slug: 'board',
      version: '1.0.0',
    })
    expect((await store.list()).map((c) => [c.ref, c.enabled]).sort()).toEqual([
      [pluginRef, false],
      ['sprint-kit/board', true],
    ])

    await store.remove('sprint-kit/board')
    expect((await store.list()).map((c) => [c.ref, c.enabled])).toEqual([[pluginRef, false]])
  })

  it('serializes concurrent setEnabled toggles with syncPlugins without losing the toggle', async () => {
    await store.install(entries(files('board')), { kind: 'local' })
    await Promise.all([store.setEnabled('me/board', false), store.syncPlugins()])
    expect((await store.list()).find((c) => c.ref === 'me/board')?.enabled).toBe(false)
  })

  it('refuses remove() on disabled plugin refs without wiping their saved off state and rejects spoofed plugin handles', async () => {
    const pluginFolder = path.join(data, 'plugin-pkg', 'cards', 'board')
    for (const [name, text] of Object.entries(files('board'))) {
      await mkdir(path.dirname(path.join(pluginFolder, name)), { recursive: true })
      await writeFile(path.join(pluginFolder, name), text)
    }
    const pluginRef = 'plugin-p0123456789ab/board'
    let enabled = true
    store.setPluginCards(async () =>
      enabled
        ? [
            {
              pluginId: 'p0123456789ab',
              pluginTitle: 'Sprint Kit',
              cardId: 'board',
              folder: pluginFolder,
              installedAt: 100,
            },
          ]
        : [],
    )
    await store.setEnabled(pluginRef, false)
    enabled = false
    await store.syncPlugins()

    // Even while the plugin is disabled, remove() must refuse the plugin-namespaced ref and keep off.
    await expect(store.remove(pluginRef)).rejects.toThrow(/plugin/)
    enabled = true
    await store.syncPlugins()
    expect(await store.list()).toMatchObject([{ ref: pluginRef, enabled: false }])

    // Standalone Marketplace install attempting to spoof a plugin-p<12hex> handle is rejected.
    const spoofed = await store.install(entries(files('board')), {
      kind: 'marketplace',
      listingId: 'cardlist23',
      handle: 'plugin-p0123456789ab',
      slug: 'board',
      version: '1.0.0',
    })
    expect(spoofed.ok).toBe(false)
  })

  it('keeps standalone cards working and logs a warning if the plugin card provider throws', async () => {
    await store.install(entries(files('board')), { kind: 'local' })
    const warnings: string[] = []
    const logged = new ReplyCardStore(data, (level, msg) => {
      if (level === 'warn') warnings.push(msg)
    })
    logged.setPluginCards(async () => {
      throw new Error('corrupt plugins store')
    })
    expect((await logged.list()).map((c) => c.ref)).toEqual(['me/board'])
    expect(warnings.some((m) => m.includes('corrupt plugins store'))).toBe(true)
  })

  it('aborts a queued updateMarketplaceCard before replacing the folder when shouldAbort turns true', async () => {
    const source = {
      kind: 'marketplace' as const,
      listingId: 'cardlist23',
      handle: 'kettu-labs',
      slug: 'board',
      version: '1.0.0',
    }
    await store.install(entries(files('board')), source, { version: '1.0.0' })

    let releaseQueue!: () => void
    const blocker = new Promise<void>((resolve) => {
      releaseQueue = resolve
    })
    store.setPluginCards(async () => {
      await blocker
      return []
    })
    const syncInFlight = store.syncPlugins()

    let aborted = false
    const v2Manifest = JSON.stringify({
      ...JSON.parse(files('board')['card.json']!),
      version: '1.0.1',
    })
    const v2Files = entries({ ...files('board'), 'card.json': v2Manifest })
    const queuedUpdate = store.updateMarketplaceCard(
      v2Files,
      { ...source, version: '1.0.1' },
      '1.0.0',
      () => aborted,
    )

    aborted = true
    releaseQueue()
    await syncInFlight

    expect(await queuedUpdate).toEqual({ status: 'skipped' })
    expect((await store.list())[0]?.version).toBe('1.0.0')
  })

  it('still fires onChange in syncPlugins when an intervening list() consumed pluginCardsDirty', async () => {
    const pluginFolder = path.join(data, 'plugin-pkg', 'cards', 'board')
    for (const [name, text] of Object.entries(files('board'))) {
      await mkdir(path.dirname(path.join(pluginFolder, name)), { recursive: true })
      await writeFile(path.join(pluginFolder, name), text)
    }

    // Initial preload before plugins attach observes [].
    expect(await store.list()).toEqual([])

    let broadcasts = 0
    store.onChange = () => {
      broadcasts++
    }
    store.setPluginCards(async () => [
      {
        pluginId: 'p0123456789ab',
        pluginTitle: 'Sprint Kit',
        cardId: 'board',
        folder: pluginFolder,
        installedAt: 200,
      },
    ])

    // An internal list() call consumes pluginCardsDirty ahead of syncPlugins().
    expect((await store.list()).map((c) => c.ref)).toEqual(['plugin-p0123456789ab/board'])
    await store.syncPlugins()
    expect(broadcasts).toBe(1)

    // Subsequent syncPlugins() with no change does not broadcast again.
    await store.syncPlugins()
    expect(broadcasts).toBe(1)
  })

  it('does not emit a duplicate syncPlugins broadcast when queued immediately behind a store mutation', async () => {
    await store.install(entries(files('radar')), { kind: 'local' })
    store.setPluginCards(async () => [])
    await store.syncPlugins()

    let broadcasts = 0
    store.onChange = () => {
      broadcasts++
    }

    await Promise.all([store.setEnabled('me/radar', false), store.syncPlugins()])
    expect((await store.list()).find((c) => c.ref === 'me/radar')?.enabled).toBe(false)
    expect(broadcasts).toBe(1)
  })
})
