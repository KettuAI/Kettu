import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { applyListEdit } from '@shared/settings'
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
    await cards.syncPlugins()

    expect((await cards.list()).map((c) => [c.ref, c.enabled])).toEqual([
      ['sprint-kit/board', true],
      ['sprint-kit/metrics', true],
    ])
    expect(cards.offers().map((o) => o.name)).toEqual(['sprint-kit/board', 'sprint-kit/metrics'])

    // Toggle one card off on the plugin's page.
    await cards.setEnabled('sprint-kit/metrics', false)
    expect(cards.offers().map((o) => o.name)).toEqual(['sprint-kit/board'])

    // Reloading a dev plugin whose card HTML changed without bumping version advances installedAt.
    const beforeAt = (await cards.list()).find((c) => c.ref === 'sprint-kit/board')?.installedAt
    await new Promise((resolve) => setTimeout(resolve, 5))
    await writeFile(path.join(sourceDir, 'cards/board/card.html'), '<div>board v2</div>')
    let broadcasts = 0
    cards.onChange = () => {
      broadcasts += 1
    }
    await plugins.reload(installed.id)
    await cards.syncPlugins()
    const afterAt = (await cards.list()).find((c) => c.ref === 'sprint-kit/board')?.installedAt
    expect(broadcasts).toBeGreaterThan(0)
    expect(afterAt).toBeGreaterThan(beforeAt ?? 0)
    expect((await cards.page('sprint-kit/board'))?.page).toContain('board v2')

    // Disabling the plugin removes its cards from active list & offers.
    await plugins.setEnabled(installed.id, false)
    await cards.syncPlugins()
    expect(await cards.list()).toEqual([])
    expect(cards.offers()).toEqual([])

    // Re-enabling brings them back with the per-card switch preserved.
    await plugins.setEnabled(installed.id, true)
    await cards.syncPlugins()
    expect((await cards.list()).map((c) => [c.ref, c.enabled])).toEqual([
      ['sprint-kit/board', true],
      ['sprint-kit/metrics', false],
    ])

    // Uninstalling removes them and clears persisted switch state on non-undoable uninstall.
    await plugins.uninstall(installed.id)
    await cards.syncPlugins()
    expect(await cards.list()).toEqual([])

    // Reinstalling starts fresh with all cards enabled.
    const plan2 = await plugins.inspect({ kind: 'local', path: sourceDir })
    await plugins.install(plan2.token)
    await cards.syncPlugins()
    expect((await cards.list()).map((c) => [c.ref, c.enabled])).toEqual([
      ['sprint-kit/board', true],
      ['sprint-kit/metrics', true],
    ])
  })
})
