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
              pluginName: 'sprint-kit',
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
        ref: 'sprint-kit/board',
        id: 'board',
        enabled: true,
        source: { kind: 'plugin', pluginId: 'p0123456789ab', plugin: 'Sprint Kit' },
      },
    ])
    expect(store.listingIds()).toEqual([])
    expect(store.offers().map((o) => o.name)).toEqual(['sprint-kit/board'])
    expect((await store.page('sprint-kit/board'))?.page).toContain('data:image/png;base64,')
    await expect(store.remove('sprint-kit/board')).rejects.toThrow(/plugin/)

    // Turn off the plugin card individually, then disable and re-enable the plugin.
    await store.setEnabled('sprint-kit/board', false)
    expect(store.offers()).toEqual([])

    enabled = false
    await store.syncPlugins()
    expect(await store.list()).toEqual([])
    expect(store.offers()).toEqual([])

    enabled = true
    await store.syncPlugins()
    expect(await store.list()).toMatchObject([{ ref: 'sprint-kit/board', enabled: false }])
    expect(changes).toBeGreaterThanOrEqual(3)

    // Uninstalling and forgetting clears the persisted off state so a future install starts on.
    enabled = false
    await store.syncPlugins()
    await store.forgetPlugin('p0123456789ab')
    enabled = true
    await store.syncPlugins()
    expect(await store.list()).toMatchObject([{ ref: 'sprint-kit/board', enabled: true }])
  })

  it('falls back to pluginId ref when a standalone card already uses the plugin name ref', async () => {
    await store.install(entries(files('board')), {
      kind: 'marketplace',
      listingId: 'id-board',
      handle: 'sprint-kit',
      slug: 'board',
      version: '1.0.0',
    })
    const pluginFolder = path.join(data, 'plugin-pkg', 'cards', 'board')
    for (const [name, text] of Object.entries(files('board'))) {
      await mkdir(path.dirname(path.join(pluginFolder, name)), { recursive: true })
      await writeFile(path.join(pluginFolder, name), text)
    }
    store.setPluginCards(async () => [
      {
        pluginId: 'p0123456789ab',
        pluginName: 'sprint-kit',
        pluginTitle: 'Sprint Kit',
        cardId: 'board',
        folder: pluginFolder,
        installedAt: 100,
      },
    ])
    const refs = (await store.list()).map((c) => c.ref).sort()
    expect(refs).toEqual(['p0123456789ab/board', 'sprint-kit/board'])
  })
})
