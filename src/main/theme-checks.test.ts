// A start reads the theme in use and takes the others from the last run's checks: what that must
// never lead to is an old answer for a changed theme, or a list without the themes not read yet.

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PLUGIN_THEMES_VERSION } from '@shared/plugin-themes'
import { BUILTIN_THEME_ID, type ThemesState } from '@shared/themes'
import { readStartThemes, ThemeChecks } from './theme-checks'
import { readThemeSources, ThemeStore, type ThemeRefreshStats } from './themes'

const PLUGIN = 'p0123456789ab'
const BROUGHT = `${PLUGIN}--nebula`
const ALL = ['alpha', 'beta', BROUGHT]

const manifest = (name: string, color = '#101218'): string =>
  JSON.stringify({
    kettuTheme: 2,
    name,
    version: '1.0.0',
    dark: { colors: { 'bg-app': color, 'text-primary': '#eef2f6' } },
  })

/** The same whenever a theme is written, as for one that was unpacked again. */
const WRITTEN = new Date('2026-01-01T00:00:00Z')

async function writeTheme(dir: string, name: string, color?: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  for (const [file, text] of [
    ['theme.json', manifest(name, color)],
    ['theme.css', '.surface { opacity: 0.9; }\n'],
  ] as const) {
    await writeFile(path.join(dir, file), text)
    await utimes(path.join(dir, file), WRITTEN, WRITTEN)
  }
}

const roots: string[] = []
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop()!, { recursive: true, force: true })
})

/** A data folder with two themes, one of them changed by the user, and one a plugin brings. */
async function dataFolder() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-theme-checks-'))
  roots.push(root)
  const files = {
    dir: path.join(root, 'themes'),
    tweaksDir: path.join(root, 'theme-tweaks'),
    pluginFile: path.join(root, 'plugin-themes.json'),
  }
  await writeTheme(path.join(files.dir, 'alpha'), 'Alpha')
  await writeTheme(path.join(files.dir, 'beta'), 'Beta')
  await mkdir(path.join(files.tweaksDir, 'beta'), { recursive: true })
  await writeFile(
    path.join(files.tweaksDir, 'beta', 'tweak.json'),
    JSON.stringify({ version: 1, dark: { colors: { 'bg-app': '#151820' } } }),
  )
  await writeTheme(path.join(root, 'plugin'), 'Nebula')
  const file = path.join(root, 'plugin', 'theme.json')
  await writeFile(
    files.pluginFile,
    JSON.stringify({
      version: PLUGIN_THEMES_VERSION,
      themes: [{ id: BROUGHT, pluginId: PLUGIN, plugin: 'Studio', file }],
    }),
  )
  const program = path.join(root, 'program')
  await writeFile(program, '')
  return { root, files, program, checks: path.join(root, 'state', 'theme-checks.json') }
}

/** Starts Kettu on it, a minute after its files were written unless told otherwise. */
async function start(
  { root, files, program }: Awaited<ReturnType<typeof dataFolder>>,
  options: { chosen?: string; version?: string; startedAt?: number } = {},
) {
  const { chosen = 'alpha', version = '1.0.0', startedAt = Date.now() + 60_000 } = options
  const loading = ThemeChecks.load(root, version, program, startedAt)
  const read = await readStartThemes(files, Promise.resolve(chosen), loading)
  const sourcesFile = path.join(root, 'theme-sources.json')
  const published: ThemesState[] = []
  const scans: ThemeRefreshStats[] = []
  const store = new ThemeStore(
    read.folder,
    await readThemeSources(sourcesFile),
    read.plugin,
    chosen,
    {
      ...files,
      sourcesFile,
      initialTweaks: read.tweaks,
      inUse: read.inUse,
      checked: (folder, plugin) => read.checks.save(folder, plugin),
      select: (id) => store.choose(id),
      changed: (state) => published.push(state),
      onRefreshScan: (event) => void (event.phase === 'end' && scans.push(event.stats)),
    },
  )
  return { store, read, published, scans, end: () => read.checks.flush() }
}

const ids = (state: ThemesState): string[] => state.installed.map(({ id }) => id)
const background = (store: ThemeStore, id: string): string | undefined =>
  store.themeById(id)?.theme.dark?.colors['bg-app']

describe('what the last run found of the themes', () => {
  it('stands in for a check while the files are the same', async () => {
    const data = await dataFolder()
    const first = await start(data)
    const checked = await first.store.refresh()
    await first.end()

    for (const chosen of ['alpha', BROUGHT]) {
      const next = await start(data, { chosen })
      expect(ids(next.store.state())).toEqual([chosen])
      expect((await next.store.refresh()).installed).toEqual(checked.installed)
      // The plugins' index and the user's changes to a theme are read all the same.
      expect(next.scans).toMatchObject([{ userThemesRead: 0, pluginThemesRead: 0, filesOpened: 2 }])
      expect(next.published).toEqual([])
    }
  })

  it('is no answer for a theme whose files changed', async () => {
    const data = await dataFolder()
    const first = await start(data)
    await first.store.refresh()
    await first.end()

    // As long as before, and with the same time.
    await writeTheme(path.join(data.files.dir, 'alpha'), 'Alpha', '#202228')
    await writeTheme(path.join(data.root, 'plugin'), 'Nebula', '#202228')

    const next = await start(data)
    expect(background(next.store, 'alpha')).toBe('#202228')
    await next.store.refresh()
    expect(background(next.store, BROUGHT)).toBe('#202228')
    // They changed before this run, so no client has to read them anew.
    expect(next.store.state().installed.map(({ edits }) => edits)).toEqual([
      undefined,
      undefined,
      undefined,
    ])
  })

  it('is no answer for another build, which only makes the window with it', async () => {
    const data = await dataFolder()
    const first = await start(data)
    await first.store.refresh()
    await first.end()
    // As if that build had read the themes in another way.
    const { themes, ...rest } = JSON.parse(
      (await readFile(data.checks, 'utf8')).replaceAll('#101218', '#303238'),
    ) as { themes: unknown }
    const sum = createHash('sha256').update(JSON.stringify(themes)).digest('hex')
    const found = JSON.stringify({ ...rest, sum, themes })
    await writeFile(data.checks, found)
    expect(background((await start(data)).store, 'alpha')).toBe('#303238')

    const updated = async () => start(data, { version: '1.0.1' })
    const rebuilt = async () => {
      await utimes(data.program, new Date(), new Date(Date.now() + 5_000))
      return start(data)
    }
    for (const another of [updated, rebuilt]) {
      const next = await another()
      expect(background(next.store, 'alpha')).toBe('#303238')
      await next.store.refresh()
      expect(next.scans).toMatchObject([{ userThemesRead: 2, pluginThemesRead: 1 }])
      for (const id of ALL) expect(background(next.store, id)).toBe('#101218')
      expect(next.published.map(ids)).toEqual([ALL])
    }
  })

  it('is not taken from a damaged file', async () => {
    const data = await dataFolder()
    const first = await start(data)
    await first.store.refresh()
    await first.end()
    const text = await readFile(data.checks, 'utf8')
    for (const damaged of [text.replace('#101218', '#303238'), text.slice(0, -100), '', '[]']) {
      await writeFile(data.checks, damaged)
      const next = await start(data)
      await next.store.refresh()
      for (const id of ALL) expect(background(next.store, id)).toBe('#101218')
      expect(next.scans).toMatchObject([{ userThemesRead: 1, pluginThemesRead: 1 }])
    }
  })

  it('is not kept of a theme that changed right before Kettu read it', async () => {
    const data = await dataFolder()
    const first = await start(data, { startedAt: Date.now() })
    await first.store.refresh()
    await first.end()
    const next = await start(data)
    await next.store.refresh()
    expect(next.scans).toMatchObject([{ userThemesRead: 1, pluginThemesRead: 1 }])
  })
})

describe('a theme store that knows only the themes in use', () => {
  it('announces nothing before it has read the others', async () => {
    const { store, published } = await start(await dataFolder())
    store.setSafeMode({ active: true, reason: 'flag' })
    store.choose('beta')
    expect(published).toEqual([])
    await store.whole()
    expect(published.map(ids)).toEqual([ALL])
    expect(published[0]).toMatchObject({ chosen: 'beta', failed: null })
  })

  it('gives sync and every change the whole list', async () => {
    const data = await dataFolder()
    const others = ['alpha', 'beta']
    expect((await (await start(data)).store.syncInputs()).map(({ id }) => id)).toEqual(others)
    const tweaks = await (await start(data)).store.syncTweakInputs()
    expect(tweaks.map(({ themeId }) => themeId)).toEqual(['beta'])

    const { store: reading } = await start(data)
    expect(await reading.readPackageCss('beta')).toContain('opacity')

    const tweaked = await start(data)
    const saved = await tweaked.store.setTweak('beta', {
      tweak: { version: 1, dark: { colors: { 'bg-app': '#181b22' } } },
    })
    expect(saved.ok).toBe(true)
    expect(tweaked.published.map(ids)).toEqual([ALL])

    const removing = await start(data)
    await removing.store.removeSyncedTheme('beta')
    expect(removing.published.map(ids)).toEqual([['alpha', BROUGHT]])
  })

  it('has sync wait rather than take the themes for removed when the folder cannot be read', async () => {
    const data = await dataFolder()
    const { store, published } = await start(data)
    await rm(data.files.dir, { recursive: true })
    await writeFile(data.files.dir, '')
    await expect(store.syncInputs()).rejects.toThrow('Could not read the themes folder')
    expect(ids(await store.refresh())).toContain('alpha')

    await rm(data.files.dir)
    await writeTheme(path.join(data.files.dir, 'alpha'), 'Alpha')
    await writeTheme(path.join(data.files.dir, 'beta'), 'Beta')
    expect((await store.syncInputs()).map(({ id }) => id)).toEqual(['alpha', 'beta'])
    expect(published.map(ids)).toEqual([ALL])
  })

  it('needs no other theme for the built-in one', async () => {
    const { store } = await start(await dataFolder(), { chosen: BUILTIN_THEME_ID })
    expect(store.state()).toEqual({ installed: [], chosen: BUILTIN_THEME_ID, failed: null })
    expect(ids(await store.refresh())).toEqual(ALL)
  })
})
