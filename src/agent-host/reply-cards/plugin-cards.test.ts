import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { pluginCardAuthor } from '@shared/market-cards'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { applyListEdit } from '@shared/settings'
import { createHostCards } from '../host/card-handlers'
import type { MarketCommunityService } from '../marketplace/community'
import { PluginsService } from '../plugins/service'
import { emptyPluginsFile, parsePluginsFile } from '../plugins/store'
import { pluginCardsOf } from './plugin-cards'
import { ReplyCardStore } from './store'

const SCHEMA = 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json'
const log = () => {}

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-plugin-cards-'))
})
afterEach(() => rm(root, { recursive: true, force: true }))

async function writeTree(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(dir, ...name.split('/'))
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, text)
  }
}

describe('plugin-bundled reply cards lifecycle', () => {
  it('installs, toggles, disables, re-enables, reloads, and uninstalls cards with their plugin', async () => {
    const settings = { skills: [] as MarketSkill[], servers: [] as MarketServer[] }
    let saved = emptyPluginsFile()
    const cards = new ReplyCardStore(root)

    const plugins = new PluginsService({
      userDataPath: root,
      file: {
        load: async () => {
          const parsed = parsePluginsFile(JSON.parse(JSON.stringify(saved)))
          if (typeof parsed === 'string') throw new Error(parsed)
          return parsed
        },
        save: (value) => {
          saved = structuredClone(value)
        },
        flush: async () => {},
      },
      log,
      appVersion: '0.3.0',
      settings: async () => ({ skills: [...settings.skills], servers: [...settings.servers] }),
      editSettings: async (edit) => {
        if (edit.skills) settings.skills = applyListEdit(settings.skills, edit.skills)
        if (edit.servers) settings.servers = applyListEdit(settings.servers, edit.servers)
      },
      keepSkill: async () => {},
      workflows: {
        install: async () => 'wf-1',
        remove: async () => {},
        changed: () => {},
      },
      kettu: async () => {
        throw new Error('unused')
      },
      listing: async () => {
        throw new Error('unused')
      },
      removed: async (id, options) => {
        if (!options?.keepSecrets) await cards.forgetPlugin(id)
      },
      purged: async (id) => {
        await cards.forgetPlugin(id)
      },
      changed: () => {
        void cards.syncPlugins()
      },
    })
    cards.setPluginCards(() => pluginCardsOf(plugins))

    const sourceDir = path.join(root, 'source-plugin')
    await writeTree(sourceDir, {
      'plugin.json': JSON.stringify({
        $schema: SCHEMA,
        name: 'sprint-kit',
        displayName: 'Sprint Kit',
        version: '1.0.0',
        extensions: { 'sh.kettu': { format: 1 } },
      }),
      'cards/board/card.json': JSON.stringify({
        format: 1,
        id: 'board',
        version: '1.0.0',
        name: 'Sprint board',
        description: 'Shows sprint tasks.',
        use: 'shows sprint tasks by status',
        columns: ['Task', 'Status'],
      }),
      'cards/board/card.html': '<div>board v1</div>',
      'cards/board/sample.md': '```ui board\n| Task | Status |\n|---|---|\n| A | Done |\n```',
      'sh.kettu/cards/metrics/card.json': JSON.stringify({
        format: 1,
        id: 'metrics',
        version: '1.0.0',
        name: 'Metrics',
        description: 'Shows build metrics.',
        use: 'shows build metrics',
        columns: ['Metric', 'Value'],
      }),
      'sh.kettu/cards/metrics/card.html': '<div>metrics v1</div>',
      'sh.kettu/cards/metrics/sample.md':
        '```ui metrics\n| Metric | Value |\n|---|---|\n| Lead | 2h |\n```',
    })

    // Inspect and install plugin.
    const plan = await plugins.inspect({ kind: 'local', path: sourceDir })
    expect(plan.contents.cards?.map((c) => c.name)).toEqual(['board', 'metrics'])
    const installed = await plugins.install(plan.token)
    const author = pluginCardAuthor(installed.id)
    const boardRef = `${author}/board`
    const metricsRef = `${author}/metrics`
    await cards.syncPlugins()

    expect((await cards.list()).map((c) => [c.ref, c.enabled])).toEqual([
      [boardRef, true],
      [metricsRef, true],
    ])
    expect(cards.offers().map((o) => o.name)).toEqual([boardRef, metricsRef])

    // Toggle one card off on the plugin's page.
    await cards.setEnabled(metricsRef, false)
    expect(cards.offers().map((o) => o.name)).toEqual([boardRef])

    // Reloading a dev plugin whose card HTML changed without bumping version advances installedAt.
    const beforeAt = (await cards.list()).find((c) => c.ref === boardRef)?.installedAt
    await new Promise((resolve) => setTimeout(resolve, 5))
    await writeFile(path.join(sourceDir, 'cards/board/card.html'), '<div>board v2</div>')
    let broadcasts = 0
    cards.onChange = () => {
      broadcasts += 1
    }
    await plugins.reload(installed.id)
    await cards.syncPlugins()
    const afterAt = (await cards.list()).find((c) => c.ref === boardRef)?.installedAt
    expect(broadcasts).toBeGreaterThan(0)
    expect(afterAt).toBeGreaterThan(beforeAt ?? 0)
    expect((await cards.page(boardRef))?.page).toContain('board v2')

    // Disabling the plugin removes its cards from active list & offers.
    await plugins.setEnabled(installed.id, false)
    await cards.syncPlugins()
    expect(await cards.list()).toEqual([])
    expect(cards.offers()).toEqual([])

    // Re-enabling brings them back with the per-card switch preserved.
    await plugins.setEnabled(installed.id, true)
    await cards.syncPlugins()
    expect((await cards.list()).map((c) => [c.ref, c.enabled])).toEqual([
      [boardRef, true],
      [metricsRef, false],
    ])

    // Disable the plugin, simulate a host restart, then permanently uninstall: persisted off/used
    // entries are still cleared even though the disabled plugin's cards were not active at startup.
    await cards.page(boardRef)
    const stateBefore = JSON.parse(
      await readFile(path.join(root, 'reply-cards', 'state.json'), 'utf8'),
    ) as { off: string[]; used: Record<string, number> }
    expect(stateBefore.off).toContain(metricsRef)
    expect(stateBefore.used[boardRef]).toEqual(expect.any(Number))

    await plugins.setEnabled(installed.id, false)
    await cards.syncPlugins()
    const restartedCards = new ReplyCardStore(root)
    restartedCards.setPluginCards(() => pluginCardsOf(plugins))
    await restartedCards.list()
    await plugins.uninstall(installed.id)
    await restartedCards.forgetPlugin(installed.id)
    expect(await restartedCards.list()).toEqual([])

    const stateAfter = JSON.parse(
      await readFile(path.join(root, 'reply-cards', 'state.json'), 'utf8'),
    ) as { off: string[]; used: Record<string, number> }
    expect(stateAfter.off.some((ref) => ref.startsWith(`${author}/`))).toBe(false)
    expect(Object.keys(stateAfter.used).some((ref) => ref.startsWith(`${author}/`))).toBe(false)

    // Reinstalling starts fresh with all cards enabled.
    const plan2 = await plugins.inspect({ kind: 'local', path: sourceDir })
    const reinstalled = await plugins.install(plan2.token)
    const author2 = pluginCardAuthor(reinstalled.id)
    await restartedCards.syncPlugins()
    expect((await restartedCards.list()).map((c) => [c.ref, c.enabled])).toEqual([
      [`${author2}/board`, true],
      [`${author2}/metrics`, true],
    ])
  })

  it('excludes cards from plugins held back by an active recall', async () => {
    const cardDir = path.join(root, 'recalled-pkg', 'cards', 'board')
    await writeTree(cardDir, {
      'card.json': JSON.stringify({
        format: 1,
        id: 'board',
        version: '1.0.0',
        name: 'Recalled board',
        description: 'Should not appear while recalled.',
        use: 'shows sprint tasks',
        columns: ['Task'],
      }),
      'card.html': '<div>recalled</div>',
      'sample.md': '```ui board\n| Task |\n|---|\n| A |\n```',
    })
    const fakePlugin = {
      id: 'p0123456789ab',
      enabled: true,
      installedAt: 10,
      updatedAt: 20,
      contents: {
        title: 'Recalled Kit',
        cards: [{ name: 'board', description: 'desc', path: 'cards/board' }],
      },
      recall: {
        id: 'rec-1',
        reason: { en: 'Security issue' },
        recalledAt: 15,
        stopped: true,
        accepted: false,
      },
    }
    const sources = await pluginCardsOf({
      list: async () => [fakePlugin as never],
      packageDirOf: () => path.join(root, 'recalled-pkg'),
    })
    expect(sources).toEqual([])
  })

  it('defers plugin card attachment until HostCards.start() runs after startup recalls', async () => {
    const cardDir = path.join(root, 'pkg', 'cards', 'board')
    await writeTree(cardDir, {
      'card.json': JSON.stringify({
        format: 1,
        id: 'board',
        version: '1.0.0',
        name: 'Board',
        description: 'Sprint board.',
        use: 'shows sprint tasks',
        columns: ['Task'],
      }),
      'card.html': '<div>ok</div>',
      'sample.md': '```ui board\n| Task |\n|---|\n| A |\n```',
    })
    const hostCards = createHostCards(root, () => {}, log)
    const fakePlugin = {
      id: 'p0123456789ab',
      enabled: true,
      installedAt: 10,
      updatedAt: 20,
      contents: {
        title: 'Sprint Kit',
        cards: [{ name: 'board', description: 'desc', path: 'cards/board' }],
      },
      recall: null,
    }
    hostCards.attach(
      {
        list: async () => [fakePlugin as never],
        packageDirOf: () => path.join(root, 'pkg'),
      },
      {
        installed: async () => ({ standings: {}, updatedAt: 0 }),
        download: async () => {
          throw new Error('unused')
        },
        count: async () => {},
      } as unknown as MarketCommunityService,
      () => ({ autoUpdateSafeExtensions: false }),
    )

    // Before start() (while recalls are still loading), neither list() nor syncPlugins() exposes plugin cards.
    hostCards.syncPlugins()
    expect(await hostCards.store.list()).toEqual([])

    // Once start() runs in finishPlugins() after holdRecalled(), plugin cards become active.
    hostCards.start()
    hostCards.stop()
    await hostCards.store.syncPlugins()
    expect((await hostCards.store.list()).map((c) => c.ref)).toEqual(['plugin-p0123456789ab/board'])
  })

  it('returns communityInstalled(true) promptly without blocking on background card update downloads', async () => {
    const hostCards = createHostCards(root, () => {}, log)
    await hostCards.store.install(
      [
        {
          path: 'card.json',
          bytes: Buffer.from(
            JSON.stringify({
              format: 1,
              id: 'board',
              version: '1.0.0',
              name: 'Board',
              description: 'Sprint board.',
              use: 'shows sprint tasks',
              columns: ['Task'],
            }),
          ),
        },
        { path: 'card.html', bytes: Buffer.from('<div>v1</div>') },
        { path: 'sample.md', bytes: Buffer.from('```ui board\n| Task |\n|---|\n| A |\n```') },
      ],
      {
        kind: 'marketplace',
        listingId: 'cardlist23',
        handle: 'kettu-labs',
        slug: 'board',
        version: '1.0.0',
      },
    )

    let notifyDownloadStarted!: () => void
    const downloadStarted = new Promise<void>((resolve) => {
      notifyDownloadStarted = resolve
    })
    let releaseDownload!: () => void
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve
    })
    const expectedInstalled = {
      standings: {
        cardlist23: { state: 'listed' as const, current: '1.0.1', versions: ['1.0.0', '1.0.1'] },
      },
      updatedAt: 123,
    }

    hostCards.attach(
      { list: async () => [], packageDirOf: () => root },
      {
        installed: async () => expectedInstalled,
        download: async () => {
          notifyDownloadStarted()
          await downloadGate
          throw new Error('stopped')
        },
        count: async () => {},
      } as unknown as MarketCommunityService,
      () => ({ autoUpdateSafeExtensions: true }),
    )

    expect(await hostCards.communityInstalled(true)).toEqual(expectedInstalled)
    await downloadStarted
    hostCards.stop()
    releaseDownload()
    await new Promise((resolve) => setTimeout(resolve, 10))
  })

  it('ignores a late HostCards.start() call after stop() has already run', async () => {
    const cardDir = path.join(root, 'pkg', 'cards', 'board')
    await writeTree(cardDir, {
      'card.json': JSON.stringify({
        format: 1,
        id: 'board',
        version: '1.0.0',
        name: 'Board',
        description: 'Sprint board.',
        use: 'shows sprint tasks',
        columns: ['Task'],
      }),
      'card.html': '<div>ok</div>',
      'sample.md': '```ui board\n| Task |\n|---|\n| A |\n```',
    })
    const hostCards = createHostCards(root, () => {}, log)
    const fakePlugin = {
      id: 'p0123456789ab',
      enabled: true,
      installedAt: 10,
      updatedAt: 20,
      contents: {
        title: 'Sprint Kit',
        cards: [{ name: 'board', description: 'desc', path: 'cards/board' }],
      },
      recall: null,
    }
    hostCards.attach(
      {
        list: async () => [fakePlugin as never],
        packageDirOf: () => path.join(root, 'pkg'),
      },
      {
        installed: async () => ({ standings: {}, updatedAt: 0 }),
        download: async () => {
          throw new Error('unused')
        },
        count: async () => {},
      } as unknown as MarketCommunityService,
      () => ({ autoUpdateSafeExtensions: true }),
    )

    hostCards.stop()
    hostCards.start()
    await hostCards.store.syncPlugins()
    expect(await hostCards.store.list()).toEqual([])
  })

  it('preserves card enabled state across undoable uninstall + restore and purges it when awaited forgetPlugin runs', async () => {
    const cardDir = path.join(root, 'pkg', 'cards', 'board')
    await writeTree(cardDir, {
      'card.json': JSON.stringify({
        format: 1,
        id: 'board',
        version: '1.0.0',
        name: 'Board',
        description: 'Sprint board.',
        use: 'shows sprint tasks',
        columns: ['Task'],
      }),
      'card.html': '<div>ok</div>',
      'sample.md': '```ui board\n| Task |\n|---|\n| A |\n```',
    })
    let activePlugins = [
      {
        id: 'p0123456789ab',
        enabled: true,
        installedAt: 10,
        updatedAt: 20,
        contents: {
          title: 'Sprint Kit',
          cards: [{ name: 'board', description: 'desc', path: 'cards/board' }],
        },
        recall: null,
      },
    ]
    const hostCards = createHostCards(root, () => {}, log)
    hostCards.attach(
      {
        list: async () => activePlugins as never,
        packageDirOf: () => path.join(root, 'pkg'),
      },
      {
        installed: async () => ({ standings: {}, updatedAt: 0 }),
        download: async () => {
          throw new Error('unused')
        },
        count: async () => {},
      } as unknown as MarketCommunityService,
      () => ({ autoUpdateSafeExtensions: false }),
    )
    hostCards.start()
    await hostCards.store.syncPlugins()

    await hostCards.store.setEnabled('plugin-p0123456789ab/board', false)
    expect((await hostCards.store.list())[0]?.enabled).toBe(false)

    // Undoable uninstall (`keepSecrets: true`): plugin disappears temporarily without calling forgetPlugin.
    const saved = activePlugins
    activePlugins = []
    await hostCards.store.syncPlugins()
    expect(await hostCards.store.list()).toEqual([])

    // Undo restores the plugin -> card's disabled preference is preserved.
    activePlugins = saved
    await hostCards.store.syncPlugins()
    expect((await hostCards.store.list())[0]?.enabled).toBe(false)

    // Permanent purge awaits forgetPlugin -> persisted off state is flushed and cleared.
    activePlugins = []
    await hostCards.store.syncPlugins()
    await hostCards.forgetPlugin('p0123456789ab')

    activePlugins = saved
    await hostCards.store.syncPlugins()
    expect((await hostCards.store.list())[0]?.enabled).toBe(true)
    hostCards.stop()
  })

  it('skips background card update downloads when marketplaceCatalog is disabled', async () => {
    const hostCards = createHostCards(root, () => {}, log)
    await hostCards.store.install(
      [
        {
          path: 'card.json',
          bytes: Buffer.from(
            JSON.stringify({
              format: 1,
              id: 'board',
              version: '1.0.0',
              name: 'Board',
              description: 'Sprint board.',
              use: 'shows sprint tasks',
              columns: ['Task'],
            }),
          ),
        },
        { path: 'card.html', bytes: Buffer.from('<div>v1</div>') },
        { path: 'sample.md', bytes: Buffer.from('```ui board\n| Task |\n|---|\n| A |\n```') },
      ],
      {
        kind: 'marketplace',
        listingId: 'cardlist23',
        handle: 'kettu-labs',
        slug: 'board',
        version: '1.0.0',
      },
    )
    let downloads = 0
    hostCards.attach(
      { list: async () => [], packageDirOf: () => root },
      {
        installed: async () => ({
          standings: {
            cardlist23: { state: 'listed', current: '1.0.1', versions: ['1.0.0', '1.0.1'] },
          },
          updatedAt: 1,
        }),
        download: async () => {
          downloads++
          throw new Error('should not download while catalog is disabled')
        },
        count: async () => {},
      } as unknown as MarketCommunityService,
      () => ({ autoUpdateSafeExtensions: true, marketplaceCatalog: false }),
    )

    await hostCards.communityInstalled(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(downloads).toBe(0)
    hostCards.stop()
  })
})
