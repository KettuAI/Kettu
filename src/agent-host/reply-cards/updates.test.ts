import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CardFileEntry, CardSource } from '@shared/market-cards'
import type { CommunityStanding } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import { ReplyCardStore } from './store'
import { CardUpdates } from './updates'

let data: string
let store: ReplyCardStore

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

    updater.start()
    expect(await updater.checkUpdates(standings)).toEqual({ updated: [], waiting: [] })
    expect(downloads).toHaveLength(1)
    expect((await store.list()).map((c) => c.version)).toEqual(['1.0.0', '1.0.0'])
  })
})
