// How often a theme's files changed, which is what tells every client to read them again.

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MarketCall } from '@shared/market-publish'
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

const list = (files: Files): ThemePackageFile[] =>
  Object.entries(files).map(([name, data]) => ({ path: name, data }))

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
      for (const { path: name, data } of list(files)) {
        await mkdir(path.dirname(path.join(from, name)), { recursive: true })
        await writeFile(path.join(from, name), data)
      }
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
  await writeFile(path.join(dir, ID, 'theme.css'), '.surface { opacity: 0.7; }\n')
  await store.refresh({ force: true })
  expect(edits()).toBe(1)
  await writeFile(path.join(dir, ID, 'theme.css'), FIRST['theme.css']!)
  await sources.folder(FIRST)
  expect(edits()).toBe(2)
})
