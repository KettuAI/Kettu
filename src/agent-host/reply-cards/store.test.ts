import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CardFileEntry, CardSource } from '@shared/market-cards'
import { CardStateChangedError, previewLocalCardFolder, ReplyCardStore } from './store'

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
    const gh = await store.install(entries(files('board')), {
      kind: 'github',
      url: 'https://github.com/acme/cards/tree/main/board',
    })
    expect(gh).toMatchObject({
      ok: true,
      card: {
        ref: 'me/board',
        author: 'me',
        enabled: true,
        source: { kind: 'github', url: 'https://github.com/acme/cards/tree/main/board' },
      },
    })
    expect(gh.ok ? gh.card.folder : 'bad').toBeUndefined()
    await store.install(entries(files('tree')), listing('tree'), { version: '1.0.0' })
    const again = await new ReplyCardStore(data).list()
    expect(again.map((card) => card.ref).sort()).toEqual(['me/board', 'me/gantt', 'someone/tree'])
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

  it('refuses to overwrite an existing ref, listing id, or concurrent install when createOnly is set', async () => {
    const first = await store.install(entries(files('tree', { name: 'Original' })), listing('tree'))
    expect(first.ok).toBe(true)

    // Same ref refused under createOnly
    const sameRef = await store.install(
      entries(files('tree', { name: 'Replaced' })),
      listing('tree', '1.1.0'),
      { createOnly: true },
    )
    expect(sameRef.ok).toBe(false)

    // Same listingId with a renamed slug refused under createOnly
    const sameListing = await store.install(
      entries(files('tree-v2', { name: 'Renamed' })),
      { ...listing('tree-v2'), listingId: 'id-tree' },
      { createOnly: true },
    )
    expect(sameListing.ok).toBe(false)
    expect((await store.list()).map((c) => `${c.ref}:${c.name}`)).toEqual(['someone/tree:Original'])

    // Concurrent createOnly installs serialize cleanly so only the first wins
    const [r1, r2] = await Promise.all([
      store.install(
        entries(files('race', { name: 'First' })),
        { kind: 'local', path: '/a' },
        { createOnly: true },
      ),
      store.install(
        entries(files('race', { name: 'Second' })),
        { kind: 'local', path: '/b' },
        { createOnly: true },
      ),
    ])
    expect([r1.ok, r2.ok]).toEqual([true, false])
    expect((await store.list()).find((c) => c.ref === 'me/race')?.name).toBe('First')
  })

  it('guards conditional Undo remove and setEnabled inside the write queue when a replacement queues ahead', async () => {
    const first = await store.install(entries(files('tree', { name: 'V1' })), listing('tree'))
    expect(first.ok).toBe(true)
    if (!first.ok) return

    // Queue an unconditional replacement ahead of conditional Undo remove in the same turn
    const replacing = store.install(
      entries(files('tree', { name: 'V2' })),
      listing('tree', '2.0.0'),
    )
    const staleRemove = store.remove('someone/tree', { installedAt: first.card.installedAt })
    const replaced = await replacing
    expect(replaced.ok).toBe(true)
    if (!replaced.ok) return
    await expect(staleRemove).rejects.toBeInstanceOf(CardStateChangedError)
    expect((await store.list()).find((c) => c.ref === 'someone/tree')?.name).toBe('V2')

    // Queue an unconditional replacement ahead of conditional Undo setEnabled
    await store.setEnabled('someone/tree', false)
    const replacingAgain = store.install(
      entries(files('tree', { name: 'V3' })),
      listing('tree', '3.0.0'),
    )
    const staleToggle = store.setEnabled('someone/tree', true, {
      installedAt: replaced.card.installedAt,
      currentEnabled: false,
    })
    expect((await replacingAgain).ok).toBe(true)
    await expect(staleToggle).rejects.toBeInstanceOf(CardStateChangedError)
    expect((await store.list()).find((c) => c.ref === 'someone/tree')).toMatchObject({
      name: 'V3',
      enabled: false,
    })

    // Ordinary unconditional calls omit expected and apply cleanly
    await store.setEnabled('someone/tree', true)
    expect((await store.list()).find((c) => c.ref === 'someone/tree')?.enabled).toBe(true)
    await store.remove('someone/tree')
    expect(await store.list()).toEqual([])
  })

  it('rejects non-card local folders in previewLocalCardFolder without enumerating filenames', async () => {
    expect((await previewLocalCardFolder('relative/folder')).ok).toBe(false)

    // Arbitrary non-card folder with sensitive filenames and symlinks
    const secretDir = path.join(data, 'ssh-like')
    await mkdir(path.join(secretDir, 'sub'), { recursive: true })
    await writeFile(path.join(secretDir, 'id_rsa'), 'secret-key')
    await writeFile(path.join(secretDir, 'sub', 'tokens.txt'), 'token')
    await symlink('/etc/hosts', path.join(secretDir, 'linked-hosts'))
    const nonCard = await previewLocalCardFolder(secretDir)
    expect(nonCard.ok).toBe(false)
    expect(JSON.stringify(nonCard)).not.toMatch(/id_rsa|tokens\.txt|linked-hosts|\/etc\/hosts/)

    // Folder with an unrelated card.json (missing format) does not enumerate sibling files
    const unrelatedJsonDir = path.join(data, 'unrelated-json')
    await mkdir(unrelatedJsonDir, { recursive: true })
    await writeFile(path.join(unrelatedJsonDir, 'card.json'), JSON.stringify({ title: 'other' }))
    await writeFile(path.join(unrelatedJsonDir, 'private.pem'), 'pem')
    const unrelated = await previewLocalCardFolder(unrelatedJsonDir)
    expect(unrelated.ok).toBe(false)
    expect(JSON.stringify(unrelated)).not.toContain('private.pem')

    // Symlinked folder (with or without trailing slash) and symlinked card.json are both refused
    const realCardDir = await folder(files('gantt'))
    const linkedDir = path.join(data, 'linked-card-dir')
    await symlink(realCardDir, linkedDir)
    expect((await previewLocalCardFolder(linkedDir)).ok).toBe(false)
    expect((await previewLocalCardFolder(`${linkedDir}/`)).ok).toBe(false)
    expect((await previewLocalCardFolder(`${linkedDir}///`)).ok).toBe(false)
    expect((await previewLocalCardFolder(`${linkedDir}/.`)).ok).toBe(false)
    expect((await previewLocalCardFolder(`${linkedDir}/./`)).ok).toBe(false)

    const linkedManifestDir = path.join(data, 'linked-manifest')
    await mkdir(linkedManifestDir, { recursive: true })
    await symlink(path.join(realCardDir, 'card.json'), path.join(linkedManifestDir, 'card.json'))
    expect((await previewLocalCardFolder(linkedManifestDir)).ok).toBe(false)

    // Valid card folder succeeds and snapshots its files
    const okPreview = await previewLocalCardFolder(realCardDir)
    expect(okPreview.ok).toBe(true)
  })

  it('rejects setEnabled on missing cards, clears stale state.off on createOnly install, and rolls back failed createOnly writes', async () => {
    // setEnabled on an uninstalled card throws and writes no ghost state.off
    await expect(store.setEnabled('someone/missing', false)).rejects.toBeInstanceOf(
      CardStateChangedError,
    )
    expect(await readdir(data)).not.toContain('reply-cards')

    // Pre-seed a stale state.off entry; a fresh createOnly install clears it so the card starts enabled
    await mkdir(store.root, { recursive: true })
    await writeFile(
      path.join(store.root, 'state.json'),
      JSON.stringify({ off: ['someone/fresh'], used: {} }),
    )
    const freshStore = new ReplyCardStore(data)
    const installed = await freshStore.install(entries(files('fresh')), listing('fresh'), {
      createOnly: true,
    })
    expect(installed).toMatchObject({ ok: true, card: { ref: 'someone/fresh', enabled: true } })
    const savedState = JSON.parse(await readFile(path.join(store.root, 'state.json'), 'utf8')) as {
      off: string[]
    }
    expect(savedState.off).not.toContain('someone/fresh')

    // Post-write load failure during createOnly removes the orphan folder so retry succeeds
    const internal = freshStore as unknown as { load: () => Promise<void> }
    const realLoad = internal.load.bind(freshStore)
    let failOnce = true
    internal.load = async () => {
      if (failOnce) {
        failOnce = false
        throw new Error('simulated post-write load failure')
      }
      return realLoad()
    }
    await expect(
      freshStore.install(entries(files('rollback')), listing('rollback'), { createOnly: true }),
    ).rejects.toThrow('simulated post-write load failure')
    const retried = await freshStore.install(entries(files('rollback')), listing('rollback'), {
      createOnly: true,
    })
    expect(retried).toMatchObject({ ok: true, card: { ref: 'someone/rollback', enabled: true } })
  })

  it('recovers from a transient initial load error instead of permanently wedging future operations', async () => {
    const recoveringStore = new ReplyCardStore(data)
    const internal = recoveringStore as unknown as { load: () => Promise<void> }
    const realLoad = internal.load.bind(recoveringStore)
    let failInitial = true
    internal.load = async () => {
      if (failInitial) {
        failInitial = false
        throw new Error('transient startup I/O error')
      }
      return realLoad()
    }

    await expect(recoveringStore.list()).rejects.toThrow('transient startup I/O error')
    expect(await recoveringStore.list()).toEqual([])
    const installed = await recoveringStore.install(
      entries(files('recovered')),
      listing('recovered'),
      { createOnly: true },
    )
    expect(installed).toMatchObject({ ok: true, card: { ref: 'someone/recovered', enabled: true } })
    await recoveringStore.setEnabled('someone/recovered', false)
    expect((await recoveringStore.list())[0]?.enabled).toBe(false)
  })

  it('prevents phantom card caching across failed installs/removals and keeps installedAt strictly monotonic', async () => {
    // Seed a card whose installedAt is ahead of Date.now(), then remove + reinstall:
    // lastInstalledAt keeps installedAt strictly monotonic across same-ms or clock-skewed reinstalls.
    const first = await store.install(entries(files('mono')), listing('mono'))
    expect(first.ok).toBe(true)
    const futureAt = Date.now() + 60_000
    await writeFile(
      path.join(store.folder('someone/mono'), '.kettu-source.json'),
      JSON.stringify({ source: listing('mono'), installedAt: futureAt }),
    )
    const monotonicStore = new ReplyCardStore(data)
    expect((await monotonicStore.list())[0]?.installedAt).toBe(futureAt)
    await monotonicStore.remove('someone/mono')
    const reinstalled = await monotonicStore.install(entries(files('mono')), listing('mono'))
    expect(reinstalled.ok).toBe(true)
    if (reinstalled.ok) {
      expect(reinstalled.card.installedAt).toBeGreaterThan(futureAt)
      await expect(
        monotonicStore.remove('someone/mono', { installedAt: futureAt }),
      ).rejects.toBeInstanceOf(CardStateChangedError)
    }

    // Concurrent list() during createOnly rollback cannot permanently cache the orphan folder
    await mkdir(monotonicStore.root, { recursive: true })
    await writeFile(
      path.join(monotonicStore.root, 'state.json'),
      JSON.stringify({ off: ['someone/phantom'], used: {} }),
    )
    const raceStore = new ReplyCardStore(data)
    await raceStore.remove('someone/mono')
    const internal = raceStore as unknown as {
      saveState: (state: unknown) => Promise<void>
    }
    const realSaveState = internal.saveState.bind(raceStore)
    let concurrentRead: Promise<unknown> | null = null
    let failSaveOnce = true
    internal.saveState = async (nextState: unknown) => {
      if (failSaveOnce) {
        failSaveOnce = false
        concurrentRead = raceStore.list()
        throw new Error('saveState failed after writeCard')
      }
      return realSaveState(nextState)
    }
    await expect(
      raceStore.install(entries(files('phantom')), listing('phantom'), { createOnly: true }),
    ).rejects.toThrow('saveState failed after writeCard')
    await concurrentRead
    expect(await raceStore.list()).toEqual([])
    const retried = await raceStore.install(entries(files('phantom')), listing('phantom'), {
      createOnly: true,
    })
    expect(retried).toMatchObject({ ok: true, card: { ref: 'someone/phantom', enabled: true } })

    // saveState failure after removeFolder in remove() invalidates the cache so deleted card is gone
    let failRemoveSaveOnce = true
    internal.saveState = async (nextState: unknown) => {
      if (failRemoveSaveOnce) {
        failRemoveSaveOnce = false
        throw new Error('saveState failed after removeFolder')
      }
      return realSaveState(nextState)
    }
    await expect(raceStore.remove('someone/phantom')).rejects.toThrow(
      'saveState failed after removeFolder',
    )
    expect(await raceStore.list()).toEqual([])
  })
})
