import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { PLUGIN_THEMES_VERSION } from '@shared/plugin-themes'
import { BUILTIN_THEME_ID } from '@shared/themes'
import { ThemeCatalog } from './theme-catalog'
import {
  checkThemeZipBytes,
  readPluginThemes,
  readThemeFile,
  readThemeFolder,
  readThemePackageFolder,
  readThemeSources,
  ThemeStore,
} from './themes'

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
])
const WOFF2_BYTES = Buffer.concat([
  Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00]),
  Buffer.alloc(40),
])

const V1_MANIFEST = (name: string) =>
  `${JSON.stringify(
    {
      kettuTheme: 1,
      name,
      version: '1.0.0',
      light: { colors: { 'bg-app': '#ffffff', 'text-primary': '#111111' } },
      dark: { colors: { 'bg-app': '#111111', 'text-primary': '#f4f4f4' } },
    },
    null,
    2,
  )}\n`

const V2_MANIFEST = (name: string) =>
  `${JSON.stringify(
    {
      kettuTheme: 2,
      name,
      version: '2.0.0',
      fonts: {
        ui: 'Pack Font',
        faces: [{ family: 'Pack Font', src: 'assets/font.woff2' }],
      },
      backgrounds: {
        window: { src: 'assets/bg.png', fit: 'cover' },
      },
      dark: { colors: { 'bg-app': '#101218', 'text-primary': '#eef2f6' } },
    },
    null,
    2,
  )}\n`

const V2_CSS = '.surface { background-image: url("assets/bg.png"); }\n'

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

async function makeZip(
  entries: { name: string; content: string | Buffer; unixPermissions?: number }[],
): Promise<Buffer> {
  const zip = new JSZip()
  for (const entry of entries) {
    zip.file(entry.name, entry.content, {
      ...(entry.unixPermissions !== undefined ? { unixPermissions: entry.unixPermissions } : {}),
    })
  }
  return zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' })
}

describe('ThemeStore and theme package installation', () => {
  const roots: string[] = []

  afterEach(async () => {
    while (roots.length > 0) {
      await rm(roots.pop()!, { recursive: true, force: true })
    }
  })

  async function makeEnv(catalogFetch?: (url: string) => Promise<Response>) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-themes-test-'))
    roots.push(root)
    const dir = path.join(root, 'themes')
    const sourcesFile = path.join(root, 'theme-sources.json')
    const pluginFile = path.join(root, 'plugin-themes.json')
    const selected: string[] = []
    const catalog = new ThemeCatalog(
      catalogFetch ?? (async () => new Response('', { status: 404 })),
    )
    const store = new ThemeStore(
      await readThemeFolder(dir),
      await readThemeSources(sourcesFile),
      await readPluginThemes(pluginFile),
      BUILTIN_THEME_ID,
      {
        dir,
        sourcesFile,
        pluginFile,
        catalog,
        select: (id) => {
          selected.push(id)
          store.choose(id)
        },
        changed: () => {},
      },
    )
    return { root, dir, sourcesFile, pluginFile, store, selected }
  }

  it('installs format 1 json, format 2 folder, and wrapped format 2 zip, and switches cleanly on replace and remove', async () => {
    const env = await makeEnv()

    // 1. Format 1 single .json install
    const v1Path = path.join(env.root, 'aurora.json')
    await writeFile(v1Path, V1_MANIFEST('Aurora'), 'utf8')
    const res1 = await env.store.add('aurora.json', await readThemeFile(v1Path))
    expect(res1).toEqual({ status: 'installed', id: 'aurora', ignored: [] })
    expect(env.store.state().chosen).toBe('aurora')
    expect(env.store.fileOf('aurora')).toBe(path.join(env.dir, 'aurora.json'))

    // 2. Replace format 1 .json with format 2 folder of the same name
    const pkgDir = path.join(env.root, 'aurora-v2')
    await mkdir(path.join(pkgDir, 'assets'), { recursive: true })
    await writeFile(path.join(pkgDir, 'theme.json'), V2_MANIFEST('Aurora'), 'utf8')
    await writeFile(path.join(pkgDir, 'theme.css'), V2_CSS, 'utf8')
    await writeFile(path.join(pkgDir, 'assets', 'bg.png'), PNG_BYTES)
    await writeFile(path.join(pkgDir, 'assets', 'font.woff2'), WOFF2_BYTES)

    const conflict = await env.store.add('aurora-v2', await readThemePackageFolder(pkgDir))
    expect(conflict.status).toBe('conflict')
    if (conflict.status !== 'conflict') return
    const replaced = await env.store.replace(conflict.token)
    expect(replaced).toEqual({ status: 'installed', id: 'aurora', ignored: [] })
    expect(env.store.fileOf('aurora')).toBe(path.join(env.dir, 'aurora'))
    const entriesAfterReplace = await readdir(env.dir)
    expect(entriesAfterReplace).toEqual(['aurora'])
    const installedAurora = env.store.state().installed.find((t) => t.id === 'aurora')
    expect(installedAurora?.hasCss).toBe(true)
    expect(installedAurora?.assets).toEqual(['assets/bg.png', 'assets/font.woff2'])

    // 3. Install wrapped format 2 .zip
    const zipBytes = await makeZip([
      { name: 'obsidian-pack/theme.json', content: V2_MANIFEST('Obsidian Pack') },
      { name: 'obsidian-pack/theme.css', content: V2_CSS },
      { name: 'obsidian-pack/assets/bg.png', content: PNG_BYTES },
      { name: 'obsidian-pack/assets/font.woff2', content: WOFF2_BYTES },
    ])
    const zipPath = path.join(env.root, 'obsidian-pack.zip')
    await writeFile(zipPath, zipBytes)
    const zipRes = await env.store.add('obsidian-pack.zip', await readThemeFile(zipPath))
    expect(zipRes).toEqual({ status: 'installed', id: 'obsidian-pack', ignored: [] })
    expect(env.store.state().chosen).toBe('obsidian-pack')

    // 4. Removing the chosen theme falls back to built-in Kettu and removes its package folder
    await env.store.remove('obsidian-pack')
    expect(env.store.state().chosen).toBe(BUILTIN_THEME_ID)
    expect(env.store.state().failed).toBeNull()
    expect(await readdir(env.dir)).toEqual(['aurora'])
  })

  it('checks whole packages before writing anything and rejects symlinks or bad CSS in zips and folders', async () => {
    const env = await makeEnv()

    // Zip with external URL in theme.css writes nothing to themes/.
    const badCssZip = await makeZip([
      { name: 'theme.json', content: V2_MANIFEST('Bad Zip') },
      { name: 'theme.css', content: '.x { background: url("https://evil.test/x.png"); }\n' },
      { name: 'assets/bg.png', content: PNG_BYTES },
      { name: 'assets/font.woff2', content: WOFF2_BYTES },
    ])
    const badRes = await env.store.add('bad.zip', await checkThemeZipBytes(badCssZip))
    expect(badRes).toEqual({
      status: 'failed',
      file: 'bad.zip',
      error: { code: 'css-url', file: 'theme.css', line: 1 },
    })
    expect(env.store.state().installed).toEqual([])

    // Zip with Unix symlink mode is rejected.
    const symlinkZip = await makeZip([
      { name: 'theme.json', content: V2_MANIFEST('Link Zip') },
      { name: 'assets/bg.png', content: '/etc/passwd', unixPermissions: 0o120777 },
      { name: 'assets/font.woff2', content: WOFF2_BYTES },
    ])
    const linkRes = await checkThemeZipBytes(symlinkZip)
    expect(linkRes).toEqual({
      ok: false,
      error: { code: 'unsafe-path', file: 'assets/bg.png', line: 1 },
    })

    // Folder with a symlink inside assets/ is rejected without writing.
    const outside = path.join(env.root, 'outside.png')
    await writeFile(outside, PNG_BYTES)
    const linkFolder = path.join(env.root, 'link-folder')
    await mkdir(path.join(linkFolder, 'assets'), { recursive: true })
    await writeFile(path.join(linkFolder, 'theme.json'), V2_MANIFEST('Link Folder'), 'utf8')
    await writeFile(path.join(linkFolder, 'assets', 'font.woff2'), WOFF2_BYTES)
    await symlink(outside, path.join(linkFolder, 'assets', 'bg.png'))

    const folderRes = await readThemePackageFolder(linkFolder)
    expect(folderRes).toEqual({
      ok: false,
      error: { code: 'unsafe-path', file: 'assets/bg.png', line: 1 },
    })
  })

  it('validates plugin themes with the same checks and exposes broken plugin themes visibly', async () => {
    const env = await makeEnv()

    const pluginRoot = path.join(env.root, 'plugins', 'studio-pack', 'sh.kettu', 'themes')
    const goodDir = path.join(pluginRoot, 'nebula')
    const badDir = path.join(pluginRoot, 'broken-css')
    await mkdir(path.join(goodDir, 'assets'), { recursive: true })
    await mkdir(path.join(badDir, 'assets'), { recursive: true })

    await writeFile(path.join(goodDir, 'theme.json'), V2_MANIFEST('Nebula'), 'utf8')
    await writeFile(path.join(goodDir, 'theme.css'), V2_CSS, 'utf8')
    await writeFile(path.join(goodDir, 'assets', 'bg.png'), PNG_BYTES)
    await writeFile(path.join(goodDir, 'assets', 'font.woff2'), WOFF2_BYTES)

    await writeFile(path.join(badDir, 'theme.json'), V2_MANIFEST('Broken Css'), 'utf8')
    await writeFile(path.join(badDir, 'theme.css'), '@import "https://evil.test/x.css";\n', 'utf8')
    await writeFile(path.join(badDir, 'assets', 'bg.png'), PNG_BYTES)
    await writeFile(path.join(badDir, 'assets', 'font.woff2'), WOFF2_BYTES)

    const pluginId = 'p0123456789ab'
    await writeFile(
      env.pluginFile,
      JSON.stringify({
        version: PLUGIN_THEMES_VERSION,
        themes: [
          {
            id: `${pluginId}--nebula`,
            pluginId,
            plugin: 'Studio Pack',
            file: path.join(goodDir, 'theme.json'),
          },
          {
            id: `${pluginId}--broken-css`,
            pluginId,
            plugin: 'Studio Pack',
            file: path.join(badDir, 'theme.json'),
          },
        ],
      }),
      'utf8',
    )

    const state = await env.store.refresh()
    expect(state.installed.map((t) => t.id)).toEqual([`${pluginId}--nebula`])
    expect(state.installed[0]?.plugin).toEqual({ id: pluginId, title: 'Studio Pack' })
    expect(state.installed[0]?.hasCss).toBe(true)

    expect(state.failedPlugins).toEqual([
      {
        id: `${pluginId}--broken-css`,
        plugin: { id: pluginId, title: 'Studio Pack' },
        failure: {
          code: 'invalid',
          error: { code: 'css-import', file: 'theme.css', line: 1 },
        },
      },
    ])
    expect(env.store.hostThemes().failedPlugins).toEqual(state.failedPlugins)
  })

  it('tracks catalog source versions across zip installs and updates without disturbing file themes', async () => {
    const zipV1 = await makeZip([
      { name: 'theme.json', content: V2_MANIFEST('Nordic Pack') },
      { name: 'theme.css', content: V2_CSS },
      { name: 'assets/bg.png', content: PNG_BYTES },
      { name: 'assets/font.woff2', content: WOFF2_BYTES },
    ])
    const zipV2 = await makeZip([
      {
        name: 'theme.json',
        content: V2_MANIFEST('Nordic Pack').replace('"2.0.0"', '"2.1.0"'),
      },
      { name: 'theme.css', content: V2_CSS },
      { name: 'assets/bg.png', content: PNG_BYTES },
      { name: 'assets/font.woff2', content: WOFF2_BYTES },
    ])
    let activeZip = zipV1
    let activeVersion = '2.0.0'

    const env = await makeEnv(async (url) => {
      if (url.endsWith('/index.json')) {
        return new Response(
          JSON.stringify({
            kettuCatalog: 1,
            themes: [
              {
                id: 'nordic-pack',
                name: 'Nordic Pack',
                author: 'Kettu',
                version: activeVersion,
                license: 'MIT',
                file: 'themes/nordic-pack.zip',
                sha256: sha256(activeZip),
                preview: {
                  light: { 'bg-app': '#ffffff', 'bg-sidebar': '#f6f6f6', 'primary-to': '#111111' },
                  dark: { 'bg-app': '#101218', 'bg-sidebar': '#0c0e12', 'primary-to': '#eef2f6' },
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/themes/nordic-pack.zip')) {
        return new Response(new Uint8Array(activeZip), { status: 200 })
      }
      return new Response('', { status: 404 })
    })

    const cat1 = await env.store.catalog(true)
    expect(cat1.status).toBe('ok')
    if (cat1.status !== 'ok') return
    expect(cat1.themes[0]?.action).toBe('install')

    const installed = await env.store.installCatalog('nordic-pack')
    expect(installed).toEqual({ status: 'installed', id: 'nordic-pack', ignored: [] })
    expect(env.store.state().installed[0]?.catalog).toBe('2.0.0')
    const savedSources = JSON.parse(await readFile(env.sourcesFile, 'utf8')) as {
      catalog: Record<string, string>
    }
    expect(savedSources.catalog).toEqual({ 'nordic-pack': '2.0.0' })

    // Newer version in catalog offers update and updates without conflict or changing active theme.
    env.store.choose(BUILTIN_THEME_ID)
    activeZip = zipV2
    activeVersion = '2.1.0'
    const cat2 = await env.store.catalog(true)
    expect(cat2.status).toBe('ok')
    if (cat2.status !== 'ok') return
    expect(cat2.themes[0]?.action).toBe('update')

    const updated = await env.store.installCatalog('nordic-pack')
    expect(updated).toEqual({ status: 'installed', id: 'nordic-pack', ignored: [] })
    expect(env.store.state().chosen).toBe(BUILTIN_THEME_ID)
    expect(env.store.state().installed[0]?.catalog).toBe('2.1.0')
  })
})
