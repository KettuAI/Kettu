import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CardFileEntry, CardSource } from '@shared/market-cards'
import type { CommunityStanding } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import { ReplyCardStore } from './store'
import { CARD_UPDATE_AHEAD_RETRY_MS, CardUpdates } from './updates'

let data: string
let store: ReplyCardStore

const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

beforeEach(async () => {
  data = await mkdtemp(path.join(tmpdir(), 'kettu-card-updates-'))
  store = new ReplyCardStore(data)
})
afterEach(() => rm(data, { recursive: true, force: true, maxRetries: 3 }))

function cardFiles(
  id: string,
  version: string,
  change: Record<string, unknown> = {},
  html = '<div>v1</div>',
): Record<string, string> {
  return {
    'card.json': JSON.stringify({
      format: 1,
      id,
      version,
      name: id,
      description: 'A card.',
      use: `shows ${id} items`,
      columns: ['Name', 'Status'],
      options: [{ name: 'unit', about: 'units for numbers' }],
      ...change,
    }),
    'card.html': html,
    'sample.md': `\`\`\`ui ${id}\n| Name | Status |\n|---|---|\n| A | ok |\n\`\`\``,
  }
}

const entries = (all: Record<string, string>): CardFileEntry[] =>
  Object.entries(all).map(([at, text]) => ({ path: at, bytes: new TextEncoder().encode(text) }))

const downloaded = (all: Record<string, string>) =>
  Object.entries(all).map(([at, text]) => ({ path: at, data: Buffer.from(text) }))

const listingOf = (id: string, slug: string, version: string): MarketListing => ({
  id,
  handle: 'kettu-labs',
  slug,
  name: slug,
  kind: 'card',
  description: 'A card.',
  visibility: 'public',
  official: true,
  version,
  versions: ['1.0.0', version],
  installs: 0,
  updatedAt: '2026-12-28T00:00:00Z',
  mine: false,
})

const sourceOf = (
  listingId: string,
  slug: string,
  version = '1.0.0',
): Extract<CardSource, { kind: 'marketplace' }> => ({
  kind: 'marketplace',
  listingId,
  handle: 'kettu-labs',
  slug,
  version,
})

describe('CardUpdates', () => {
  it('auto-updates drawing-only changes and leaves contract changes waiting for the user', async () => {
    await store.install(entries(cardFiles('radar', '1.0.0')), sourceOf('cardlist23', 'radar'))
    await store.install(entries(cardFiles('board', '1.0.0')), sourceOf('cardlist24', 'board'))

    const downloads: string[] = []
    const counted: string[] = []
    const remote: Record<string, { version: string; files: Record<string, string> }> = {
      cardlist23: {
        version: '1.0.1',
        files: cardFiles('radar', '1.0.1', {}, '<div>v1.0.1 improved drawing</div>'),
      },
      cardlist24: {
        version: '1.1.0',
        files: cardFiles('board', '1.1.0', { columns: ['Name', 'Status', 'Owner'] }),
      },
    }
    const standings: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '1.0.1', versions: ['1.0.0', '1.0.1'] },
      cardlist24: { state: 'listed', current: '1.1.0', versions: ['1.0.0', '1.1.0'] },
    }

    const updater = new CardUpdates({
      cards: store,
      standings: async () => standings,
      download: async (id) => {
        downloads.push(id)
        const next = remote[id]!
        return {
          listing: listingOf(id, id === 'cardlist23' ? 'radar' : 'board', next.version),
          files: downloaded(next.files),
        }
      },
      count: (id, version, reason) => {
        counted.push(`${reason}:${id}:${version}`)
      },
      log: () => {},
    })

    const first = await updater.checkUpdates(standings)
    expect(first).toEqual({ updated: ['kettu-labs/radar'], waiting: ['kettu-labs/board'] })
    expect(counted).toEqual(['update:cardlist23:1.0.1'])

    const listed = await store.list()
    expect(listed.find((c) => c.ref === 'kettu-labs/radar')?.version).toBe('1.0.1')
    expect((await store.page('kettu-labs/radar'))?.page).toContain('improved drawing')
    expect(listed.find((c) => c.ref === 'kettu-labs/board')?.version).toBe('1.0.0')

    // Re-checking the same standing does not re-download the waiting version.
    downloads.length = 0
    const second = await updater.checkUpdates(standings)
    expect(second).toEqual({ updated: [], waiting: ['kettu-labs/board'] })
    expect(downloads).toEqual([])
  })

  it('holds updates when options or use line changed', async () => {
    await store.install(entries(cardFiles('opt', '1.0.0')), sourceOf('cardopt234', 'opt'))
    await store.install(entries(cardFiles('use', '1.0.0')), sourceOf('carduse234', 'use'))

    const updater = new CardUpdates({
      cards: store,
      standings: async () => ({
        cardopt234: { state: 'listed', current: '1.1.0', versions: ['1.0.0', '1.1.0'] },
        carduse234: { state: 'listed', current: '1.1.0', versions: ['1.0.0', '1.1.0'] },
      }),
      download: async (id) =>
        id === 'cardopt234'
          ? {
              listing: listingOf(id, 'opt', '1.1.0'),
              files: downloaded(
                cardFiles('opt', '1.1.0', {
                  options: [{ name: 'unit', about: 'changed meaning' }],
                }),
              ),
            }
          : {
              listing: listingOf(id, 'use', '1.1.0'),
              files: downloaded(cardFiles('use', '1.1.0', { use: 'tracks different events' })),
            },
      log: () => {},
    })

    const res = await updater.checkUpdates()
    expect(res.updated).toEqual([])
    expect(res.waiting.sort()).toEqual(['kettu-labs/opt', 'kettu-labs/use'])
    for (const card of await store.list()) expect(card.version).toBe('1.0.0')
  })

  it('respects autoUpdateSafeExtensions=false and skips disabled cards', async () => {
    await store.install(entries(cardFiles('radar', '1.0.0')), sourceOf('cardlist23', 'radar'))
    await store.setEnabled('kettu-labs/radar', false)

    let downloadedCount = 0
    const standings: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '1.0.1', versions: ['1.0.0', '1.0.1'] },
    }
    let auto = true
    const updater = new CardUpdates({
      cards: store,
      standings: async () => standings,
      download: async () => {
        downloadedCount++
        return {
          listing: listingOf('cardlist23', 'radar', '1.0.1'),
          files: downloaded(cardFiles('radar', '1.0.1', {}, '<div>v2</div>')),
        }
      },
      autoUpdateSafeExtensions: () => auto,
      log: () => {},
    })

    // Disabled card is skipped.
    expect(await updater.checkUpdates(standings)).toEqual({ updated: [], waiting: [] })
    expect(downloadedCount).toBe(0)

    // Re-enabled card with auto-update off stays waiting.
    await store.setEnabled('kettu-labs/radar', true)
    auto = false
    expect(await updater.checkUpdates(standings)).toEqual({ updated: [], waiting: [] })
    expect(downloadedCount).toBe(0)

    // Turning auto-update back on installs the drawing-only update.
    auto = true
    expect(await updater.checkUpdates(standings)).toEqual({
      updated: ['kettu-labs/radar'],
      waiting: [],
    })
    expect((await store.list())[0]?.version).toBe('1.0.1')
  })

  it('stops mid-batch when autoUpdateSafeExtensions turns off during a download', async () => {
    await store.install(entries(cardFiles('radar', '1.0.0')), sourceOf('cardlist23', 'radar'))
    await store.install(entries(cardFiles('board', '1.0.0')), sourceOf('cardlist24', 'board'))

    const downloads: string[] = []
    let auto = true
    const standings: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '1.0.1', versions: ['1.0.0', '1.0.1'] },
      cardlist24: { state: 'listed', current: '1.0.1', versions: ['1.0.0', '1.0.1'] },
    }
    const updater = new CardUpdates({
      cards: store,
      standings: async () => standings,
      download: async (id) => {
        downloads.push(id)
        auto = false
        return {
          listing: listingOf(id, id === 'cardlist23' ? 'radar' : 'board', '1.0.1'),
          files: downloaded(
            cardFiles(id === 'cardlist23' ? 'radar' : 'board', '1.0.1', {}, '<div>v2</div>'),
          ),
        }
      },
      autoUpdateSafeExtensions: () => auto,
      log: () => {},
    })

    expect(await updater.checkUpdates(standings)).toEqual({ updated: [], waiting: [] })
    expect(downloads).toHaveLength(1)
    expect((await store.list()).map((c) => c.version)).toEqual(['1.0.0', '1.0.0'])
  })

  it('never resurrects a card that the user removes while its update is downloading', async () => {
    await store.install(entries(cardFiles('radar', '1.0.0')), sourceOf('cardlist23', 'radar'))

    let counted = 0
    const standings: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '1.0.1', versions: ['1.0.0', '1.0.1'] },
    }
    const updater = new CardUpdates({
      cards: store,
      standings: async () => standings,
      download: async () => {
        await store.remove('kettu-labs/radar')
        return {
          listing: listingOf('cardlist23', 'radar', '1.0.1'),
          files: downloaded(cardFiles('radar', '1.0.1', {}, '<div>v2</div>')),
        }
      },
      count: () => {
        counted++
      },
      log: () => {},
    })

    expect(await updater.checkUpdates(standings)).toEqual({ updated: [], waiting: [] })
    expect(await store.list()).toEqual([])
    expect(counted).toBe(0)
  })

  it('rejects stale mirror downgrades or mismatched listing ids while allowing explicit withdrawn-version moves', async () => {
    await store.install(
      entries(cardFiles('radar', '1.2.0')),
      sourceOf('cardlist23', 'radar', '1.2.0'),
    )
    let counted = 0
    let returnedListing = listingOf('cardlist23', 'radar', '1.1.0')
    let returnedFiles = cardFiles('radar', '1.1.0', {}, '<div>stale 1.1.0</div>')

    const standingsUpgrade: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '1.3.0', versions: ['1.0.0', '1.2.0', '1.3.0'] },
    }
    const updater = new CardUpdates({
      cards: store,
      standings: async () => standingsUpgrade,
      download: async () => ({
        listing: returnedListing,
        files: downloaded(returnedFiles),
      }),
      count: () => {
        counted++
      },
      log: () => {},
    })

    // Stale CDN returning 1.1.0 when standing promised 1.3.0 must NOT downgrade 1.2.0.
    expect(await updater.checkUpdates(standingsUpgrade)).toEqual({ updated: [], waiting: [] })
    expect((await store.list())[0]?.version).toBe('1.2.0')
    expect(counted).toBe(0)

    // Stale intermediate version behind nextVersion (1.0.0 < 1.2.5 < 1.3.0) is also rejected.
    returnedListing = listingOf('cardlist23', 'radar', '1.2.5')
    returnedFiles = cardFiles('radar', '1.2.5', {}, '<div>stale intermediate 1.2.5</div>')
    expect(await updater.checkUpdates(standingsUpgrade)).toEqual({ updated: [], waiting: [] })
    expect((await store.list())[0]?.version).toBe('1.2.0')
    expect(counted).toBe(0)

    // Ahead-of-standings contract-changing version (1.4.0 > nextVersion 1.3.0) is cached without re-downloading.
    let aheadDownloads = 0
    const aheadUpdater = new CardUpdates({
      cards: store,
      standings: async () => standingsUpgrade,
      download: async () => {
        aheadDownloads++
        return {
          listing: listingOf('cardlist23', 'radar', '1.4.0'),
          files: downloaded(
            cardFiles('radar', '1.4.0', { columns: ['Name', 'Status', 'Owner'] }, '<div>1.4</div>'),
          ),
        }
      },
      log: () => {},
    })
    expect(await aheadUpdater.checkUpdates(standingsUpgrade)).toEqual({
      updated: [],
      waiting: ['kettu-labs/radar'],
    })
    expect(await aheadUpdater.checkUpdates(standingsUpgrade)).toEqual({
      updated: [],
      waiting: ['kettu-labs/radar'],
    })
    expect(aheadDownloads).toBe(1)

    // Mismatched listing id is also rejected.
    returnedListing = listingOf('otherlst23', 'radar', '1.3.0')
    returnedFiles = cardFiles('radar', '1.3.0', {}, '<div>wrong id</div>')
    expect(await updater.checkUpdates(standingsUpgrade)).toEqual({ updated: [], waiting: [] })
    expect((await store.list())[0]?.version).toBe('1.2.0')
    expect(counted).toBe(0)

    // Explicit withdrawn-version move (1.2.0 withdrawn, current is 1.1.0 === nextVersion) succeeds.
    const standingsWithdrawn: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '1.1.0', versions: ['1.0.0', '1.1.0'] },
    }
    returnedListing = listingOf('cardlist23', 'radar', '1.1.0')
    returnedFiles = cardFiles('radar', '1.1.0', {}, '<div>safe 1.1.0</div>')
    expect(await updater.checkUpdates(standingsWithdrawn)).toEqual({
      updated: ['kettu-labs/radar'],
      waiting: [],
    })
    expect((await store.list())[0]?.version).toBe('1.1.0')
    expect(counted).toBe(1)
  })

  it('rejects a withdrawn intermediate 1.1.0 from a stale mirror when 1.0.0 is installed and 1.2.0 is current', async () => {
    await store.install(
      entries(cardFiles('radar', '1.0.0')),
      sourceOf('cardlist23', 'radar', '1.0.0'),
    )
    let counted = 0
    const standings: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '1.2.0', versions: ['1.0.0', '1.2.0'] },
    }
    const updater = new CardUpdates({
      cards: store,
      standings: async () => standings,
      download: async () => ({
        listing: listingOf('cardlist23', 'radar', '1.1.0'),
        files: downloaded(cardFiles('radar', '1.1.0', {}, '<div>withdrawn 1.1.0</div>')),
      }),
      count: () => {
        counted++
      },
      log: () => {},
    })

    expect(await updater.checkUpdates(standings)).toEqual({ updated: [], waiting: [] })
    expect((await store.list())[0]?.version).toBe('1.0.0')
    expect(counted).toBe(0)
  })

  it('aborts an in-flight update batch immediately when stop() is called during shutdown', async () => {
    await store.install(entries(cardFiles('radar', '1.0.0')), sourceOf('cardlist23', 'radar'))
    await store.install(entries(cardFiles('board', '1.0.0')), sourceOf('cardlist24', 'board'))

    const downloads: string[] = []
    const standings: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '1.0.1', versions: ['1.0.0', '1.0.1'] },
      cardlist24: { state: 'listed', current: '1.0.1', versions: ['1.0.0', '1.0.1'] },
    }
    const updater = new CardUpdates({
      cards: store,
      standings: async () => standings,
      download: async (id) => {
        downloads.push(id)
        updater.stop()
        return {
          listing: listingOf(id, id === 'cardlist23' ? 'radar' : 'board', '1.0.1'),
          files: downloaded(
            cardFiles(id === 'cardlist23' ? 'radar' : 'board', '1.0.1', {}, '<div>v2</div>'),
          ),
        }
      },
      log: () => {},
    })

    try {
      updater.start()
      expect(await updater.checkUpdates(standings)).toEqual({ updated: [], waiting: [] })
      expect(downloads).toHaveLength(1)
      expect((await store.list()).map((c) => c.version)).toEqual(['1.0.0', '1.0.0'])
    } finally {
      updater.stop()
    }
  })

  it('re-evaluates a cached waiting target when a manual install changes the installed card version', async () => {
    const threeCols = { columns: ['Name', 'Status', 'Owner'] }
    await store.install(entries(cardFiles('board', '1.0.0')), sourceOf('cardlist24', 'board'))

    let downloads = 0
    const standings: Record<string, CommunityStanding> = {
      cardlist24: {
        state: 'listed',
        current: '1.2.0',
        versions: ['1.0.0', '1.1.0', '1.2.0'],
      },
    }
    const updater = new CardUpdates({
      cards: store,
      standings: async () => standings,
      download: async () => {
        downloads++
        return {
          listing: listingOf('cardlist24', 'board', '1.2.0'),
          files: downloaded(cardFiles('board', '1.2.0', threeCols, '<div>v1.2.0 drawing</div>')),
        }
      },
      log: () => {},
    })

    // 1.0.0 (2 cols) -> 1.2.0 (3 cols) waits for the user.
    expect(await updater.checkUpdates(standings)).toEqual({
      updated: [],
      waiting: ['kettu-labs/board'],
    })
    expect(downloads).toBe(1)

    // User manually installs 1.1.0 which already has the 3-column contract.
    await store.install(
      entries(cardFiles('board', '1.1.0', threeCols, '<div>v1.1.0</div>')),
      sourceOf('cardlist24', 'board', '1.1.0'),
      { version: '1.1.0' },
    )

    // Because installedVersion changed from 1.0.0 to 1.1.0, 1.1.0 -> 1.2.0 is re-checked and auto-applied.
    expect(await updater.checkUpdates(standings)).toEqual({
      updated: ['kettu-labs/board'],
      waiting: [],
    })
    expect(downloads).toBe(2)
    expect((await store.list())[0]?.version).toBe('1.2.0')
  })

  it('cancels a post-download update that is queued behind store work when stop() is called', async () => {
    await store.install(entries(cardFiles('radar', '1.0.0')), sourceOf('cardlist23', 'radar'))

    let releaseStore!: () => void
    const storeBlocked = new Promise<void>((resolve) => {
      releaseStore = resolve
    })
    let notifyDownloadDone!: () => void
    const downloadDone = new Promise<void>((resolve) => {
      notifyDownloadDone = resolve
    })
    let counted = 0
    const standings: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '1.0.1', versions: ['1.0.0', '1.0.1'] },
    }

    const updater = new CardUpdates({
      cards: store,
      standings: async () => standings,
      download: async () => {
        // Hold the store queue right before download resolves so updateMarketplaceCard queues behind it.
        store.setPluginCards(async () => {
          await storeBlocked
          return []
        })
        void store.syncPlugins()
        queueMicrotask(() => notifyDownloadDone())
        return {
          listing: listingOf('cardlist23', 'radar', '1.0.1'),
          files: downloaded(cardFiles('radar', '1.0.1', {}, '<div>v1.0.1</div>')),
        }
      },
      count: () => {
        counted++
      },
      log: () => {},
    })

    try {
      updater.start()
      const run = updater.checkUpdates(standings)
      await downloadDone
      await flushMicrotasks()
      // Download already completed and updateMarketplaceCard is queued; now shut down before store unblocks.
      updater.stop()
      releaseStore()

      expect(await run).toEqual({ updated: [], waiting: [] })
      expect((await store.list())[0]?.version).toBe('1.0.0')
      expect(counted).toBe(0)
    } finally {
      updater.stop()
      releaseStore()
    }
  })

  it('invalidates the waiting cache and applies 2.0.0 when contract-changing 3.0.0 is withdrawn', async () => {
    await store.install(entries(cardFiles('radar', '1.0.0')), sourceOf('cardlist23', 'radar'))

    let downloads = 0
    let currentRelease: '3.0.0' | '2.0.0' = '3.0.0'
    const standings3: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '3.0.0', versions: ['1.0.0', '2.0.0', '3.0.0'] },
    }
    const standings2Withdrawn: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '2.0.0', versions: ['1.0.0', '2.0.0'] },
    }

    const updater = new CardUpdates({
      cards: store,
      standings: async () => standings3,
      download: async () => {
        downloads++
        if (currentRelease === '3.0.0') {
          return {
            listing: listingOf('cardlist23', 'radar', '3.0.0'),
            files: downloaded(
              cardFiles(
                'radar',
                '3.0.0',
                { columns: ['Name', 'Status', 'Owner'] },
                '<div>v3</div>',
              ),
            ),
          }
        }
        return {
          listing: listingOf('cardlist23', 'radar', '2.0.0'),
          files: downloaded(cardFiles('radar', '2.0.0', {}, '<div>v2 drawing-only</div>')),
        }
      },
      log: () => {},
    })

    // 3.0.0 changes contract -> cached as waiting.
    expect(await updater.checkUpdates(standings3)).toEqual({
      updated: [],
      waiting: ['kettu-labs/radar'],
    })
    expect(downloads).toBe(1)

    // Publisher withdraws 3.0.0 back to drawing-only 2.0.0 -> cache invalidates and auto-updates to 2.0.0.
    currentRelease = '2.0.0'
    expect(await updater.checkUpdates(standings2Withdrawn)).toEqual({
      updated: ['kettu-labs/radar'],
      waiting: [],
    })
    expect(downloads).toBe(2)
    expect((await store.list())[0]?.version).toBe('2.0.0')
  })

  it('refreshes advertisedVersion when standings catch up to downloadedVersion so a later withdrawal back to 2.0.0 auto-updates', async () => {
    await store.install(entries(cardFiles('radar', '1.0.0')), sourceOf('cardlist23', 'radar'))

    let downloads = 0
    let currentRelease: '3.0.0' | '2.0.0' = '3.0.0'
    const standingsLagging2: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '2.0.0', versions: ['1.0.0', '2.0.0'] },
    }
    const standingsCaughtUp3: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '3.0.0', versions: ['1.0.0', '2.0.0', '3.0.0'] },
    }
    const standingsWithdrawnTo2: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '2.0.0', versions: ['1.0.0', '2.0.0'] },
    }

    const updater = new CardUpdates({
      cards: store,
      standings: async () => standingsLagging2,
      download: async () => {
        downloads++
        if (currentRelease === '3.0.0') {
          return {
            listing: listingOf('cardlist23', 'radar', '3.0.0'),
            files: downloaded(
              cardFiles(
                'radar',
                '3.0.0',
                { columns: ['Name', 'Status', 'Owner'] },
                '<div>v3</div>',
              ),
            ),
          }
        }
        return {
          listing: listingOf('cardlist23', 'radar', '2.0.0'),
          files: downloaded(cardFiles('radar', '2.0.0', {}, '<div>v2 drawing-only</div>')),
        }
      },
      log: () => {},
    })

    // 1. Standings advertise 2.0.0, but CDN ahead-of-standings returns contract-changing 3.0.0.
    expect(await updater.checkUpdates(standingsLagging2)).toEqual({
      updated: [],
      waiting: ['kettu-labs/radar'],
    })
    expect(downloads).toBe(1)

    // 2. Standings catch up to 3.0.0 -> cache hit refreshes advertisedVersion to 3.0.0 without re-downloading.
    expect(await updater.checkUpdates(standingsCaughtUp3)).toEqual({
      updated: [],
      waiting: ['kettu-labs/radar'],
    })
    expect(downloads).toBe(1)

    // 3. Publisher withdraws 3.0.0 back to drawing-only 2.0.0 -> 2.0.0 is now downloaded and auto-applied!
    currentRelease = '2.0.0'
    expect(await updater.checkUpdates(standingsWithdrawnTo2)).toEqual({
      updated: ['kettu-labs/radar'],
      waiting: [],
    })
    expect(downloads).toBe(2)
    expect((await store.list())[0]?.version).toBe('2.0.0')
  })

  it('prunes waiting cache entries when cards are disabled or uninstalled', async () => {
    await store.install(entries(cardFiles('radar', '1.0.0')), sourceOf('cardlist23', 'radar'))

    let downloads = 0
    const standings: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '2.0.0', versions: ['1.0.0', '2.0.0'] },
    }
    const updater = new CardUpdates({
      cards: store,
      standings: async () => standings,
      download: async () => {
        downloads++
        return {
          listing: listingOf('cardlist23', 'radar', '2.0.0'),
          files: downloaded(
            cardFiles('radar', '2.0.0', { columns: ['Name', 'Status', 'Owner'] }, '<div>v2</div>'),
          ),
        }
      },
      log: () => {},
    })

    expect(await updater.checkUpdates(standings)).toEqual({
      updated: [],
      waiting: ['kettu-labs/radar'],
    })
    expect(downloads).toBe(1)

    // Disabling the only card prunes its waiting entry even when installed.length === 0.
    await store.setEnabled('kettu-labs/radar', false)
    expect(await updater.checkUpdates(standings)).toEqual({ updated: [], waiting: [] })

    // Re-enabling re-evaluates freshly rather than reading a stale waiting entry.
    await store.setEnabled('kettu-labs/radar', true)
    expect(await updater.checkUpdates(standings)).toEqual({
      updated: [],
      waiting: ['kettu-labs/radar'],
    })
    expect(downloads).toBe(2)
  })

  it('defers and throttles a drawing-only update ahead of cached standings until standings advertises it', async () => {
    await store.install(entries(cardFiles('radar', '1.0.0')), sourceOf('cardlist23', 'radar'))

    const now = 1_000
    let downloads = 0
    let counted = 0
    const standingsLagging13: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '1.3.0', versions: ['1.0.0', '1.3.0'] },
    }
    const standingsCaughtUp14: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '1.4.0', versions: ['1.0.0', '1.3.0', '1.4.0'] },
    }

    const updater = new CardUpdates({
      cards: store,
      standings: async () => standingsLagging13,
      download: async () => {
        downloads++
        return {
          listing: listingOf('cardlist23', 'radar', '1.4.0'),
          files: downloaded(cardFiles('radar', '1.4.0', {}, '<div>v1.4.0 drawing-only</div>')),
        }
      },
      count: () => {
        counted++
      },
      now: () => now,
      log: () => {},
    })

    // While cached standings only advertises 1.3.0, auto-install of 1.4.0 is deferred and throttled.
    expect(await updater.checkUpdates(standingsLagging13)).toEqual({ updated: [], waiting: [] })
    expect(await updater.checkUpdates(standingsLagging13)).toEqual({ updated: [], waiting: [] })
    expect(downloads).toBe(1)
    expect((await store.list())[0]?.version).toBe('1.0.0')
    expect(counted).toBe(0)

    // Once standings refreshes to advertise 1.4.0, it bypasses the cooldown and applies immediately.
    expect(await updater.checkUpdates(standingsCaughtUp14)).toEqual({
      updated: ['kettu-labs/radar'],
      waiting: [],
    })
    expect(downloads).toBe(2)
    expect((await store.list())[0]?.version).toBe('1.4.0')
    expect(counted).toBe(1)
  })

  it('re-evaluates an ahead-of-standings contract change after cooldown if 3.0.0 was withdrawn before standings ever reached 3.0.0', async () => {
    await store.install(entries(cardFiles('radar', '1.0.0')), sourceOf('cardlist23', 'radar'))

    let now = 10_000
    let downloads = 0
    let currentRelease: '3.0.0' | '2.0.0' = '3.0.0'
    const standings2: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '2.0.0', versions: ['1.0.0', '2.0.0'] },
    }

    const updater = new CardUpdates({
      cards: store,
      standings: async () => standings2,
      download: async () => {
        downloads++
        if (currentRelease === '3.0.0') {
          return {
            listing: listingOf('cardlist23', 'radar', '3.0.0'),
            files: downloaded(
              cardFiles(
                'radar',
                '3.0.0',
                { columns: ['Name', 'Status', 'Owner'] },
                '<div>v3</div>',
              ),
            ),
          }
        }
        return {
          listing: listingOf('cardlist23', 'radar', '2.0.0'),
          files: downloaded(cardFiles('radar', '2.0.0', {}, '<div>v2 drawing-only</div>')),
        }
      },
      now: () => now,
      log: () => {},
    })

    // Standings lags at 2.0.0 while CDN returns contract-changing 3.0.0.
    expect(await updater.checkUpdates(standings2)).toEqual({
      updated: [],
      waiting: ['kettu-labs/radar'],
    })
    expect(downloads).toBe(1)

    // Publisher withdraws 3.0.0 back to 2.0.0 before standings ever advertised 3.0.0.
    currentRelease = '2.0.0'
    // Within the cooldown window, the ahead-of-standings entry throttles repeat downloads.
    expect(await updater.checkUpdates(standings2)).toEqual({
      updated: [],
      waiting: ['kettu-labs/radar'],
    })
    expect(downloads).toBe(1)

    // Once the ahead-of-standings TTL expires, 2.0.0 is re-evaluated and auto-installed!
    now += CARD_UPDATE_AHEAD_RETRY_MS
    expect(await updater.checkUpdates(standings2)).toEqual({
      updated: ['kettu-labs/radar'],
      waiting: [],
    })
    expect(downloads).toBe(2)
    expect((await store.list())[0]?.version).toBe('2.0.0')
  })

  it('treats a publisher handle or slug rename as a contract change and caches it in waiting without re-downloading', async () => {
    await store.install(entries(cardFiles('radar', '1.0.0')), sourceOf('cardlist23', 'radar'))
    await store.install(entries(cardFiles('board', '1.0.0')), sourceOf('cardlist24', 'board'))

    let downloads = 0
    const standings: Record<string, CommunityStanding> = {
      cardlist23: { state: 'listed', current: '1.0.1', versions: ['1.0.0', '1.0.1'] },
      cardlist24: { state: 'listed', current: '1.0.1', versions: ['1.0.0', '1.0.1'] },
    }

    const updater = new CardUpdates({
      cards: store,
      standings: async () => standings,
      download: async (id) => {
        downloads++
        if (id === 'cardlist23') {
          return {
            listing: { ...listingOf('cardlist23', 'radar', '1.0.1'), handle: 'kettu-studio' },
            files: downloaded(cardFiles('radar', '1.0.1', {}, '<div>v1.0.1</div>')),
          }
        }
        return {
          listing: listingOf('cardlist24', 'kanban', '1.0.1'),
          files: downloaded(
            cardFiles('kanban', '1.0.1', { use: 'shows board items' }, '<div>v1.0.1</div>'),
          ),
        }
      },
      log: () => {},
    })

    // First run sees handle/slug changed (which changes `ref`), records both in `waiting`, and keeps 1.0.0.
    expect(await updater.checkUpdates(standings)).toEqual({
      updated: [],
      waiting: ['kettu-labs/board', 'kettu-labs/radar'],
    })
    expect(downloads).toBe(2)
    expect((await store.list()).map((c) => `${c.ref}@${c.version}`)).toEqual([
      'kettu-labs/board@1.0.0',
      'kettu-labs/radar@1.0.0',
    ])

    // Subsequent run hits the waiting cache instead of re-downloading indefinitely.
    expect(await updater.checkUpdates(standings)).toEqual({
      updated: [],
      waiting: ['kettu-labs/board', 'kettu-labs/radar'],
    })
    expect(downloads).toBe(2)
  })
})
