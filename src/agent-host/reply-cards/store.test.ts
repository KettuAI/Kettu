import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CardFileEntry, CardSource } from '@shared/market-cards'
import { CardStaleError, previewCardFolder, ReplyCardStore } from './store'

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

const listing = (slug: string, version = '1.0.0'): CardSource => ({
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
    ] as CardSource[]) {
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

  it('previews a local folder without writing and keeps a github card as an own card', async () => {
    const at = await folder(files('gantt'))
    expect(await previewCardFolder(at)).toMatchObject({
      ok: true,
      manifest: { id: 'gantt', name: 'gantt', use: 'shows gantt', columns: ['Name'] },
    })
    expect(await readdir(data)).not.toContain('reply-cards')

    const ghUrl = 'https://github.com/acme/cards/tree/main/gantt'
    expect(
      await store.install(entries(files('gantt')), { kind: 'github', url: ghUrl }),
    ).toMatchObject({
      ok: true,
      card: {
        ref: 'me/gantt',
        author: 'me',
        enabled: true,
        source: { kind: 'github', url: ghUrl },
      },
    })
  })

  it('rejects overly deep asset paths before writing, enforces expectedRef, and serializes noReplace installs', async () => {
    const tooDeep = { ...files('deep'), 'assets/a/b/c/d/e/f/dot.png': 'dot' }
    expect((await store.install(entries(tooDeep), listing('deep'))).ok).toBe(false)
    expect(await readdir(data)).not.toContain('reply-cards')

    const okDepth = { ...files('okdepth'), 'assets/a/b/c/d/e/dot.png': 'dot' }
    expect((await store.install(entries(okDepth), listing('okdepth'))).ok).toBe(true)

    const wrongRef = await store.install(
      entries(files('swapped')),
      { kind: 'local', path: '/tmp/swapped' },
      { expectedRef: 'me/original', noReplace: true },
    )
    expect(wrongRef.ok).toBe(false)

    const [first, second] = await Promise.all([
      store.install(
        entries(files('race')),
        { kind: 'github', url: 'https://github.com/a/r' },
        { noReplace: true },
      ),
      store.install(
        entries(files('race')),
        { kind: 'github', url: 'https://github.com/b/r' },
        { noReplace: true },
      ),
    ])
    expect(first.ok).toBe(true)
    expect(second).toMatchObject({ ok: false, conflict: true })

    // Expected card state guards remove and setEnabled inside the serialized mutation queue.
    const installed = (first as { ok: true; card: { ref: string; installedAt: number } }).card
    await expect(
      store.setEnabled(installed.ref, false, {
        installedAt: installed.installedAt + 1,
        enabled: true,
      }),
    ).rejects.toBeInstanceOf(CardStaleError)
    await expect(
      store.remove(installed.ref, { installedAt: installed.installedAt + 1, enabled: true }),
    ).rejects.toBeInstanceOf(CardStaleError)
    expect((await store.list()).some((card) => card.ref === installed.ref)).toBe(true)

    // Failed initial load clears the cached promise so a subsequent call can recover.
    const badPath = path.join(data, 'not-a-dir')
    await writeFile(badPath, 'file')
    const broken = new ReplyCardStore(badPath)
    await expect(broken.list()).rejects.toThrow()
    await rm(badPath)
    await mkdir(badPath, { recursive: true })
    expect(await broken.list()).toEqual([])

    // Failed post-write reload also clears the cached promise so later reads recover.
    const reloadDir = path.join(data, 'reload-retry')
    const reloadStore = new ReplyCardStore(reloadDir)
    const realLoad = (reloadStore as unknown as { load: () => Promise<void> }).load.bind(
      reloadStore,
    )
    let loadCalls = 0
    ;(reloadStore as unknown as { load: () => Promise<void> }).load = async () => {
      loadCalls += 1
      if (loadCalls === 2) throw new Error('transient reload error')
      return realLoad()
    }
    await expect(
      reloadStore.install(entries(files('reloaded')), listing('reloaded')),
    ).rejects.toThrow('transient reload error')
    expect((await reloadStore.list()).map((card) => card.ref)).toEqual(['someone/reloaded'])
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
})
