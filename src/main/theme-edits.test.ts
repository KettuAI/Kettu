// How often a theme's files changed, which is what tells every client to read them again.

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MarketCall } from '@shared/market-publish'
import { PLUGIN_THEMES_VERSION } from '@shared/plugin-themes'
import type { ThemePackageFile } from '@shared/theme-package'
import { BUILTIN_THEME_ID } from '@shared/themes'
import {
  readPluginThemes,
  readThemeFolder,
  readThemeSources,
  ThemeStore,
  type ThemeMarketClient,
} from './themes'

const ID = 'part-pack'
const png = (width: number): Buffer =>
  Buffer.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x0d,
    0x49,
    0x48,
    0x44,
    0x52,
    0x00,
    0x00,
    0x00,
    width,
    0x00,
    0x00,
    0x00,
    0x01,
  ])

type Files = Record<string, Buffer>

const FIRST: Files = {
  'theme.json': Buffer.from(
    JSON.stringify({
      kettuTheme: 2,
      name: 'Part Pack',
      version: '1.0.0',
      dark: { colors: { 'bg-app': '#101218', 'text-primary': '#eef2f6' } },
    }),
  ),
  'theme.css': Buffer.from('.surface { opacity: 0.9; }\n'),
  'components/composer.foot.html': Buffer.from('<b>one</b>'),
  'components/composer.foot.css': Buffer.from('b { background: url("assets/a.png"); }\n'),
  'assets/a.png': png(1),
}

/** The version in the manifest stays the same in each. */
const CHANGES: [string, Files][] = [
  ['its style', { ...FIRST, 'theme.css': Buffer.from('.surface { opacity: 0.8; }\n') }],
  ['a template', { ...FIRST, 'components/composer.foot.html': Buffer.from('<b>two</b>') }],
  ['an image', { ...FIRST, 'assets/a.png': png(2) }],
]

const PLUGIN = 'p0123456789ab'

const list = (files: Files): ThemePackageFile[] =>
  Object.entries(files).map(([name, data]) => ({ path: name, data }))

/** Lets the clock files are stamped with move on, which some Linux kernels do every few milliseconds. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

async function writeFiles(dir: string, files: Files): Promise<void> {
  for (const { path: name, data } of list(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await writeFile(path.join(dir, name), data)
  }
}

const roots: string[] = []
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop()!, { recursive: true, force: true })
})

async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-theme-edits-'))
  roots.push(root)
  const offered = { version: '1.0.0', files: FIRST }
  const market: ThemeMarketClient = {
    cloudEnabled: () => true,
    call: async (raw) => {
      const call = raw as MarketCall
      if (call.kind === 'listing') {
        const { version } = offered
        return {
          result: {
            id: 'abcdefghjk',
            handle: 'maker',
            kind: 'theme',
            version,
            versions: [version],
          },
        } as never
      }
      if (call.kind === 'version') {
        const files = list(offered.files).map(({ path: name, data }) => ({
          path: name,
          size: data.byteLength,
          sha256: createHash('sha256').update(data).digest('hex'),
        }))
        return { result: { files } } as never
      }
      if (call.kind === 'file') {
        const data = offered.files[call.path]!
        const sha256 = createHash('sha256').update(data).digest('hex')
        return { result: { data: data.toString('base64'), sha256 } } as never
      }
      return { result: null } as never
    },
  }
  const dir = path.join(root, 'themes')
  const sourcesFile = path.join(root, 'theme-sources.json')
  const pluginFile = path.join(root, 'plugin-themes.json')
  const store = new ThemeStore(
    await readThemeFolder(dir),
    await readThemeSources(sourcesFile),
    await readPluginThemes(pluginFile),
    BUILTIN_THEME_ID,
    { dir, sourcesFile, pluginFile, market, select: (id) => store.choose(id), changed: () => {} },
  )

  let folders = 0
  const sources = {
    folder: async (files: Files): Promise<void> => {
      const from = path.join(root, `from-${++folders}`)
      await writeFiles(from, files)
      const answer = await store.installLocalPath(from)
      if (answer.status === 'conflict') await store.replace(answer.token)
    },
    github: async (files: Files): Promise<void> => {
      const commit = String(++folders).padStart(40, '0')
      const url = 'https://github.com/maker/part-pack'
      const answer = await store.installGithub(list(files), {
        url,
        repo: 'maker/part-pack',
        commit,
      })
      expect(answer.status).toBe('installed')
    },
    marketplace: async (files: Files): Promise<void> => {
      Object.assign(offered, { files, version: `1.0.${++folders}` })
      const answer = await store.installMarketplace('abcdefghjk', { update: folders > 1 })
      expect(answer.status).toBe('installed')
    },
  }
  const edits = (): number => {
    const item = store.state().installed.find(({ id }) => id === ID)
    expect(item).toBeDefined()
    return item!.edits ?? 0
  }
  return { dir, store, sources, edits }
}

describe.each(['folder', 'github', 'marketplace'] as const)('a theme written again: %s', (from) => {
  it.each(CHANGES)('counts one more edit when only %s changed', async (_what, changed) => {
    const { store, sources, edits } = await setup()
    await sources[from](FIRST)
    expect(edits()).toBe(0)
    await sources[from](changed)
    expect(edits()).toBe(1)
    await sources[from](FIRST)
    expect(edits()).toBe(2)
    // What the folder's watcher and the refresh button read later finds nothing new.
    await store.refresh({ rescan: true })
    expect(edits()).toBe(2)
    await store.refresh({ force: true })
    expect(edits()).toBe(2)
  })

  it('counts none when nothing changed', async () => {
    const { store, sources, edits } = await setup()
    await sources[from](FIRST)
    await sources[from]({ ...FIRST })
    await store.refresh({ rescan: true })
    expect(edits()).toBe(0)
  })
})

it('counts an edit made on disk that a forced read or an install finds first', async () => {
  const { dir, store, sources, edits } = await setup()
  await sources.folder(FIRST)
  await tick()
  await writeFile(path.join(dir, ID, 'theme.css'), '.surface { opacity: 0.7; }\n')
  await store.refresh({ force: true })
  expect(edits()).toBe(1)
  await tick()
  await writeFile(path.join(dir, ID, 'theme.css'), FIRST['theme.css']!)
  await sources.folder(FIRST)
  expect(edits()).toBe(2)
})

describe("a plugin's theme", () => {
  const id = `${PLUGIN}--part-pack`

  async function setupPlugin(first: Files) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-plugin-theme-edits-'))
    roots.push(root)
    const pluginFile = path.join(root, 'plugin-themes.json')
    let versions = 0
    let folder = ''
    /** Lists the plugin's theme as the plugin host does, or none while the plugin is off or gone. */
    const index = async (on: boolean): Promise<void> => {
      const file = path.join(folder, 'theme.json')
      const themes = on ? [{ id, pluginId: PLUGIN, plugin: 'Part Kit', file }] : []
      await writeFile(pluginFile, JSON.stringify({ version: PLUGIN_THEMES_VERSION, themes }))
    }
    /** A version of a plugin always gets a folder of its own, and the one before may go. */
    const put = async (files: Files, on = true): Promise<void> => {
      const before = folder
      folder = path.join(root, `v-${++versions}`, 'part-pack')
      await writeFiles(folder, files)
      await index(on)
      if (before) await rm(before, { recursive: true, force: true })
    }
    await put(first)
    const dir = path.join(root, 'themes')
    const sourcesFile = path.join(root, 'theme-sources.json')
    const published: (number | null)[] = []
    const edits = (): number | null => {
      const item = store.state().installed.find((theme) => theme.id === id)
      return item ? (item.edits ?? 0) : null
    }
    const store: ThemeStore = new ThemeStore(
      await readThemeFolder(dir),
      await readThemeSources(sourcesFile),
      await readPluginThemes(pluginFile),
      id,
      {
        dir,
        sourcesFile,
        pluginFile,
        transientFailureRetryMs: 0,
        select: (chosen) => store.choose(chosen),
        changed: () => published.push(edits()),
      },
    )
    const refresh = () => store.refresh({ rescan: true })
    return { put, index, refresh, edits, published, store, folder: () => folder }
  }

  it.each(CHANGES)('is told anew when an update changed only %s', async (_what, changed) => {
    const plugin = await setupPlugin(FIRST)
    await plugin.put(changed)
    await plugin.refresh()
    expect(plugin.published).toEqual([1])
    await plugin.refresh()
    await plugin.store.refresh({ force: true })
    expect(plugin.published).toEqual([1])
    await plugin.put(FIRST)
    await plugin.store.refresh({ force: true })
    expect(plugin.published).toEqual([1, 2])
  })

  it('is told anew when its files changed in place', async () => {
    const plugin = await setupPlugin(FIRST)
    await tick()
    await writeFiles(plugin.folder(), CHANGES[0]![1])
    await plugin.refresh()
    expect(plugin.published).toEqual([1])
  })

  it('says nothing when a new version or a reload brings the same files', async () => {
    const plugin = await setupPlugin(FIRST)
    await plugin.put({ ...FIRST })
    await plugin.refresh()
    await plugin.put({ ...FIRST })
    await plugin.store.refresh({ force: true })
    expect(plugin.published).toEqual([])
  })

  it('keeps the count while the plugin is off, removed or broken', async () => {
    const plugin = await setupPlugin(FIRST)
    await plugin.put(CHANGES[1]![1])
    await plugin.refresh()
    await plugin.index(false)
    await plugin.refresh()
    await plugin.index(true)
    await plugin.refresh()
    expect(plugin.published).toEqual([1, null, 1])

    await plugin.put(CHANGES[2]![1], false)
    await plugin.refresh()
    await plugin.index(true)
    await plugin.refresh()
    expect(plugin.published).toEqual([1, null, 1, null, 2])

    // A version that fails the check does not show, and the next one is still a new one.
    await plugin.put({ ...FIRST, 'theme.css': Buffer.from('@import "https://a.example/x.css";') })
    await plugin.refresh()
    expect(plugin.store.state().failed?.id).toBe(id)
    await plugin.put(FIRST)
    await plugin.refresh()
    expect(plugin.published).toEqual([1, null, 1, null, 2, null, 3])
  })
})
