import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { PLUGIN_THEMES_VERSION } from '@shared/plugin-themes'
import type { MarketCall, MarketListing } from '@shared/market-publish'
import { BUILTIN_THEME_ID, THEME_MAX_BYTES, THEME_PACKAGE_MAX_BYTES } from '@shared/themes'
import {
  checkThemeZipBytes,
  readCapped,
  readCappedHandle,
  readPluginThemes,
  readThemeFile,
  readThemeFolder,
  readThemePackageFolder,
  readThemeSources,
  ThemeStore,
  type CappedReadHandle,
  type ThemeMarketClient,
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

/** A deflated zip written by hand so declared entry CRCs can be corrupted in tests. */
function makeRawZip(entries: { name: string; data: Buffer; crc?: number }[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const packed = deflateRawSync(entry.data)
    const crc = entry.crc ?? crc32(entry.data)
    const size = entry.data.byteLength
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc >>> 0, 14)
    local.writeUInt32LE(packed.byteLength, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(name.byteLength, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(crc >>> 0, 16)
    central.writeUInt32LE(packed.byteLength, 20)
    central.writeUInt32LE(size, 24)
    central.writeUInt16LE(name.byteLength, 28)
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, packed)
    centrals.push(central, name)
    offset += local.byteLength + name.byteLength + packed.byteLength
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.byteLength, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

describe('ThemeStore and theme package installation', () => {
  const roots: string[] = []

  afterEach(async () => {
    while (roots.length > 0) {
      await rm(roots.pop()!, { recursive: true, force: true })
    }
  })

  async function makeEnv(market?: ThemeMarketClient) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-themes-test-'))
    roots.push(root)
    const dir = path.join(root, 'themes')
    const sourcesFile = path.join(root, 'theme-sources.json')
    const pluginFile = path.join(root, 'plugin-themes.json')
    const selected: string[] = []
    const store = new ThemeStore(
      await readThemeFolder(dir),
      await readThemeSources(sourcesFile),
      await readPluginThemes(pluginFile),
      BUILTIN_THEME_ID,
      {
        dir,
        sourcesFile,
        pluginFile,
        ...(market ? { market } : {}),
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

  it('installs and updates Marketplace theme packages with full checks without switching on update', async () => {
    const listingId = 'themeaaa23'
    let activeVersion = '2.0.0'
    let activeFiles: Record<string, Buffer> = {
      'theme.json': Buffer.from(V2_MANIFEST('Nordic Pack'), 'utf8'),
      'theme.css': Buffer.from(V2_CSS, 'utf8'),
      'assets/bg.png': PNG_BYTES,
      'assets/font.woff2': WOFF2_BYTES,
    }
    let cloudEnabled = true
    let corruptSha = false
    const calls: MarketCall[] = []

    const market: ThemeMarketClient = {
      cloudEnabled: () => cloudEnabled,
      call: async (rawCall) => {
        const call = rawCall as MarketCall
        calls.push(call)
        if (call.kind === 'listing') {
          const listing: MarketListing = {
            id: listingId,
            handle: 'kettu-labs',
            slug: 'nordic-pack',
            name: 'Nordic Pack',
            kind: 'theme',
            description: 'Calm dark palette.',
            visibility: 'public',
            official: true,
            version: activeVersion,
            versions: ['2.0.0', '2.1.0'],
            installs: 10,
            updatedAt: '2026-12-12T00:00:00Z',
            mine: false,
          }
          return { result: listing } as never
        }
        if (call.kind === 'version') {
          return {
            result: {
              files: Object.entries(activeFiles).map(([p, buf]) => ({
                path: p,
                size: buf.byteLength,
                sha256: corruptSha && p === 'theme.css' ? '0'.repeat(64) : sha256(buf),
              })),
            },
          } as never
        }
        if (call.kind === 'file') {
          const buf = activeFiles[call.path]!
          return {
            result: { data: buf.toString('base64'), sha256: sha256(buf) },
          } as never
        }
        if (call.kind === 'install') return { result: null } as never
        return { error: { code: 'not_found', status: 404, message: 'not found' } }
      },
    }

    const env = await makeEnv(market)

    // 1. Corrupt hash refuses install and writes nothing.
    corruptSha = true
    expect(await env.store.installMarketplace(listingId, { use: true })).toEqual({
      status: 'failed',
      error: { code: 'mismatch' },
    })
    expect(env.store.state().installed).toEqual([])
    corruptSha = false

    // 2. Cloud off refuses Marketplace install without hitting the network.
    cloudEnabled = false
    const beforeCalls = calls.length
    expect(await env.store.installMarketplace(listingId, { use: true })).toEqual({
      status: 'failed',
      error: { code: 'cloud-off' },
    })
    expect(calls.length).toBe(beforeCalls)
    cloudEnabled = true

    // 3. Valid Marketplace install writes package, persists marketplace metadata, and selects when use=true.
    const installed = await env.store.installMarketplace(listingId, { use: true })
    expect(installed).toEqual({ status: 'installed', id: 'nordic-pack', ignored: [] })
    expect(env.store.state().chosen).toBe('nordic-pack')
    expect(env.store.state().installed[0]?.marketplace).toEqual({
      listingId,
      version: '2.0.0',
      handle: 'kettu-labs',
      official: true,
    })
    const savedSources = JSON.parse(await readFile(env.sourcesFile, 'utf8')) as {
      marketplace: Record<string, { listingId: string; version: string }>
    }
    expect(savedSources.marketplace['nordic-pack']).toMatchObject({
      listingId,
      version: '2.0.0',
    })

    // 4. Updating from Marketplace never switches the chosen theme.
    env.store.choose(BUILTIN_THEME_ID)
    activeVersion = '2.1.0'
    activeFiles = {
      ...activeFiles,
      'theme.json': Buffer.from(V2_MANIFEST('Nordic Pack').replace('"2.0.0"', '"2.1.0"'), 'utf8'),
    }
    const updated = await env.store.installMarketplace(listingId, { update: true, use: true })
    expect(updated).toEqual({ status: 'installed', id: 'nordic-pack', ignored: [] })
    expect(env.store.state().chosen).toBe(BUILTIN_THEME_ID)
    expect(env.store.state().installed[0]?.marketplace?.version).toBe('2.1.0')

    // 5. Signed-out installs of public themes succeed without sending install stats; 401/404 asks to sign in.
    const anonCalls: MarketCall[] = []
    let anonStatus: 'public' | 'unauth' | 'missing' = 'public'
    const anonEnv = await makeEnv({
      cloudEnabled: () => true,
      signedIn: () => false,
      call: async (rawCall) => {
        const call = rawCall as MarketCall
        anonCalls.push(call)
        if (anonStatus === 'unauth') {
          return { error: { code: 'unauthorized', status: 401, message: 'Unauthorized' } }
        }
        if (anonStatus === 'missing') {
          return { error: { code: 'not_found', status: 404, message: 'Not found' } }
        }
        return market.call(rawCall)
      },
    })
    expect(await anonEnv.store.installMarketplace(listingId, { use: true })).toEqual({
      status: 'installed',
      id: 'nordic-pack',
      ignored: [],
    })
    expect(anonCalls.some((call) => call.kind === 'install')).toBe(false)

    anonStatus = 'unauth'
    expect(await anonEnv.store.installMarketplace(listingId)).toEqual({
      status: 'failed',
      error: { code: 'signed-out' },
    })
    anonStatus = 'missing'
    expect(await anonEnv.store.installMarketplace(listingId)).toEqual({
      status: 'failed',
      error: { code: 'signed-out' },
    })

    // 5. Failed chosen Marketplace theme keeps its marketplace metadata so Reinstall can recover it.
    env.store.choose('nordic-pack')
    await writeFile(path.join(env.dir, 'nordic-pack', 'theme.json'), '{not-json', 'utf8')
    const broken = await env.store.refresh()
    expect(broken.failed?.id).toBe('nordic-pack')
    expect(broken.failed?.marketplace?.listingId).toBe(listingId)

    // 6. Conflict against an existing file-installed theme prompts replace.
    await env.store.remove('nordic-pack')
    const filePath = path.join(env.root, 'nordic-pack.json')
    await writeFile(filePath, V1_MANIFEST('Nordic Pack'), 'utf8')
    await env.store.add('nordic-pack.json', await readThemeFile(filePath))
    const conflict = await env.store.installMarketplace(listingId, { use: true })
    expect(conflict.status).toBe('conflict')
    if (conflict.status === 'conflict') {
      const replaced = await env.store.replace(conflict.token)
      expect(replaced).toEqual({ status: 'installed', id: 'nordic-pack', ignored: [] })
      expect(env.store.state().installed[0]?.marketplace?.listingId).toBe(listingId)
    }
  })

  it('installs validated GitHub themes with persisted origin metadata and rejects invalid sources', async () => {
    const env = await makeEnv()
    const github = {
      url: 'https://github.com/acme-dev/nordic-mist/tree/v2.0.0',
      repo: 'acme-dev/nordic-mist',
      ref: 'v2.0.0',
      commit: '2c5958ecac7cee2b583967a2c4981d0f4a75c579',
    }
    const files = [
      { path: 'theme.json', data: Buffer.from(V2_MANIFEST('Nordic Pack'), 'utf8') },
      { path: 'theme.css', data: Buffer.from(V2_CSS, 'utf8') },
      { path: 'assets/font.woff2', data: WOFF2_BYTES },
      { path: 'assets/bg.png', data: PNG_BYTES },
    ]

    // Invalid non-GitHub origin is refused before writing anything.
    const badOrigin = await env.store.installGithub(files, {
      url: 'https://evil.example/nordic-mist',
      repo: 'acme-dev/nordic-mist',
    })
    expect(badOrigin.status).toBe('failed')

    // Valid package installs, activates, and persists GitHub source across refresh.
    const installed = await env.store.installGithub(files, github, { use: true })
    expect(installed).toEqual({ status: 'installed', id: 'nordic-pack', ignored: [] })
    expect(env.store.state().chosen).toBe('nordic-pack')
    expect(env.store.state().installed[0]?.github).toEqual(github)
    expect(env.store.state().installed[0]?.hasCss).toBe(true)

    const refreshed = await env.store.refresh()
    expect(refreshed.installed[0]?.github).toEqual(github)

    // Unsafe CSS in a GitHub theme is rejected.
    const unsafeCss = await env.store.installGithub(
      [
        { path: 'theme.json', data: Buffer.from(V2_MANIFEST('Bad Theme'), 'utf8') },
        {
          path: 'theme.css',
          data: Buffer.from('@import url("https://evil.example/a.css");\n', 'utf8'),
        },
      ],
      github,
    )
    expect(unsafeCss.status).toBe('failed')
  })

  it('accepts 0-byte zip entries during theme import while rejecting corrupted CRCs on non-empty entries', async () => {
    // A valid format 2 package with an empty theme.css must not fail zip inflation as not-package.
    const emptyCssZip = await makeZip([
      { name: 'theme.json', content: V2_MANIFEST('Empty Css Pack') },
      { name: 'theme.css', content: '' },
      { name: 'assets/bg.png', content: PNG_BYTES },
      { name: 'assets/font.woff2', content: WOFF2_BYTES },
    ])
    const okRes = await checkThemeZipBytes(emptyCssZip)
    expect(okRes.ok).toBe(true)
    if (okRes.ok) {
      expect(okRes.hasCss).toBe(true)
      expect(okRes.payload.kind).toBe('package')
      if (okRes.payload.kind === 'package') {
        expect(okRes.payload.files.find((f) => f.path === 'theme.css')?.data).toEqual(
          Buffer.alloc(0),
        )
      }
    }

    // A 0-byte disallowed placeholder inflates cleanly and is reported as disallowed-file, not not-package.
    const gitkeepZip = await makeZip([
      { name: 'theme.json', content: V2_MANIFEST('Gitkeep Pack') },
      { name: '.gitkeep', content: '' },
      { name: 'assets/bg.png', content: PNG_BYTES },
      { name: 'assets/font.woff2', content: WOFF2_BYTES },
    ])
    expect(await checkThemeZipBytes(gitkeepZip)).toEqual({
      ok: false,
      error: { code: 'disallowed-file', file: '.gitkeep', line: 1 },
    })

    // Non-empty entries with a bad CRC are still refused as not-package.
    const badCrcZip = makeRawZip([
      { name: 'theme.json', data: Buffer.from(V2_MANIFEST('Corrupt Pack'), 'utf8') },
      { name: 'theme.css', data: Buffer.from(V2_CSS, 'utf8'), crc: 0xdeadbeef },
      { name: 'assets/bg.png', data: PNG_BYTES },
      { name: 'assets/font.woff2', data: WOFF2_BYTES },
    ])
    expect(await checkThemeZipBytes(badCrcZip)).toEqual({
      ok: false,
      error: { code: 'not-package', file: 'theme.css', line: 1 },
    })
  })

  it('does not retain oversized backing ArrayBuffers when reading small theme package files', async () => {
    const env = await makeEnv()
    const pkgDir = path.join(env.root, 'small-files-pack')
    await mkdir(path.join(pkgDir, 'assets'), { recursive: true })

    const rawManifest = JSON.stringify({
      kettuTheme: 2,
      name: 'Small Files Pack',
      version: '1.0.0',
      dark: { colors: { 'bg-app': '#101218', 'text-primary': '#eef2f6' } },
    })
    const manifest = rawManifest.padEnd(1024, ' ')
    await writeFile(path.join(pkgDir, 'theme.json'), manifest, 'utf8')

    const svgPrefix =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/>'
    const svgSuffix = '</svg>'
    const svg = `${svgPrefix}${' '.repeat(1024 - svgPrefix.length - svgSuffix.length)}${svgSuffix}`
    for (let i = 1; i <= 7; i++) {
      await writeFile(path.join(pkgDir, 'assets', `icon-${i}.svg`), svg, 'utf8')
    }

    const res = await readThemePackageFolder(pkgDir)
    expect(res.ok).toBe(true)
    if (!res.ok || res.payload.kind !== 'package') return

    expect(res.payload.files).toHaveLength(8)
    const stores = new Set(res.payload.files.map((f) => f.data.buffer))
    const logicalBytes = res.payload.files.reduce((sum, f) => sum + f.data.byteLength, 0)
    const backingBytes = [...stores].reduce((sum, buf) => sum + buf.byteLength, 0)

    expect(logicalBytes).toBe(8 * 1024)
    expect(backingBytes).toBe(logicalBytes)
    for (const file of res.payload.files) {
      expect(file.data.buffer.byteLength).toBe(file.data.byteLength)
    }
  })

  it('enforces byte caps, exact backing sizes, and symlink/type guards in readCapped', async () => {
    const env = await makeEnv()
    const payload = Buffer.from('hello-theme-bytes', 'utf8')
    const filePath = path.join(env.root, 'sample.txt')
    await writeFile(filePath, payload)

    // Large cap still allocates only the file's exact size.
    const exact = await readCapped(filePath, THEME_PACKAGE_MAX_BYTES)
    expect(exact).toEqual(payload)
    expect(exact?.buffer.byteLength).toBe(payload.byteLength)

    // Exact cap succeeds; 1 byte over or negative cap returns null.
    expect(await readCapped(filePath, payload.byteLength)).toEqual(payload)
    expect(await readCapped(filePath, payload.byteLength - 1)).toBeNull()
    expect(await readCapped(filePath, -1)).toBeNull()

    // Empty files succeed even when max === 0 and retain 0 backing bytes.
    const emptyPath = path.join(env.root, 'empty.txt')
    await writeFile(emptyPath, Buffer.alloc(0))
    const emptyZero = await readCapped(emptyPath, 0)
    expect(emptyZero?.byteLength).toBe(0)
    expect(emptyZero?.buffer.byteLength).toBe(0)
    const emptyLarge = await readCapped(emptyPath, THEME_PACKAGE_MAX_BYTES)
    expect(emptyLarge?.byteLength).toBe(0)
    expect(emptyLarge?.buffer.byteLength).toBe(0)

    // Directories are refused.
    const dirPath = path.join(env.root, 'not-a-file')
    await mkdir(dirPath)
    await expect(readCapped(dirPath, 1024)).rejects.toThrow()

    // Symlinks are refused without following on POSIX.
    if (process.platform !== 'win32') {
      const linkPath = path.join(env.root, 'link.txt')
      await symlink(filePath, linkPath)
      await expect(readCapped(linkPath, 1024)).rejects.toThrow()
    }
  })

  it('handles files that grow or shrink after stat without retaining excess backing memory', async () => {
    const makeFakeHandle = (
      reportedSize: number,
      actual: Buffer,
      maxReadStep = 64,
      isFile = true,
    ): CappedReadHandle => ({
      stat: async () => ({ isFile: () => isFile, size: reportedSize }),
      read: async (buffer, offset, length, position) => {
        if (position >= actual.byteLength) return { bytesRead: 0 }
        const count = Math.min(length, maxReadStep, actual.byteLength - position)
        actual.copy(buffer, offset, position, position + count)
        return { bytesRead: count }
      },
    })

    // File grows after stat() while staying within `max` (read across multiple chunks).
    const grown = Buffer.alloc(300, 0x61)
    for (let i = 0; i < grown.byteLength; i++) grown[i] = i % 251
    const grownResult = await readCappedHandle(makeFakeHandle(100, grown, 37), 500)
    expect(grownResult).toEqual(grown)
    expect(grownResult?.buffer.byteLength).toBe(grown.byteLength)

    // File grows after stat() past `max` -> rejected with null.
    expect(await readCappedHandle(makeFakeHandle(100, Buffer.alloc(501, 0x62), 64), 500)).toBeNull()

    // File grows from 0 bytes to 1 byte when `max === 0` -> rejected with null.
    expect(await readCappedHandle(makeFakeHandle(0, Buffer.from([0x41]), 64), 0)).toBeNull()

    // File shrinks dramatically after stat() -> compacted to actual length.
    const shrunk = Buffer.from('tiny-after-truncate', 'utf8')
    const shrunkResult = await readCappedHandle(makeFakeHandle(256 * 1024, shrunk, 64), 1024 * 1024)
    expect(shrunkResult).toEqual(shrunk)
    expect(shrunkResult?.buffer.byteLength).toBe(shrunk.byteLength)

    // File truncated to 0 bytes after stat() -> 0 backing bytes.
    const truncated = await readCappedHandle(makeFakeHandle(4096, Buffer.alloc(0), 64), 1024 * 1024)
    expect(truncated?.byteLength).toBe(0)
    expect(truncated?.buffer.byteLength).toBe(0)

    // Non-regular file handle is rejected.
    await expect(
      readCappedHandle(makeFakeHandle(10, Buffer.alloc(10), 64, false), 1024),
    ).rejects.toThrow()
  })

  it('scans many installed theme packages cleanly under bounded concurrency and still rejects oversized themes', async () => {
    const env = await makeEnv()
    await mkdir(env.dir, { recursive: true })

    // Create 10 multi-file theme packages (exceeding the scan concurrency cap of 4).
    const expectedIds: string[] = []
    for (let i = 1; i <= 10; i++) {
      const id = `pack-${String(i).padStart(2, '0')}`
      expectedIds.push(id)
      const pkgDir = path.join(env.dir, id)
      await mkdir(path.join(pkgDir, 'assets'), { recursive: true })
      await writeFile(
        path.join(pkgDir, 'theme.json'),
        V2_MANIFEST(`Pack ${String(i).padStart(2, '0')}`),
        'utf8',
      )
      await writeFile(path.join(pkgDir, 'theme.css'), V2_CSS, 'utf8')
      await writeFile(path.join(pkgDir, 'assets', 'bg.png'), PNG_BYTES)
      await writeFile(path.join(pkgDir, 'assets', 'font.woff2'), WOFF2_BYTES)
    }

    // Also include one oversized single-file theme to verify cap enforcement during folder scan.
    await writeFile(path.join(env.dir, 'too-big.json'), Buffer.alloc(THEME_MAX_BYTES + 1, 0x20))

    const scanned = await readThemeFolder(env.dir)
    expect(scanned.installed.map((t) => t.id)).toEqual(expectedIds)
    expect(scanned.failed.get('too-big')).toEqual({
      code: 'invalid',
      error: { code: 'too-large', file: 'too-big.json', line: 1 },
    })
  })

  it('installs, re-validates, exports, and rejects tampered SVG filter fragments in ThemeStore', async () => {
    const env = await makeEnv()
    const pkgDir = path.join(env.dir, 'liquid-glass')
    await mkdir(path.join(pkgDir, 'assets'), { recursive: true })
    const manifest = JSON.stringify({
      kettuTheme: 2,
      name: 'Liquid Glass',
      version: '1.0.0',
      dark: { colors: { 'bg-app': '#101218', 'text-primary': '#eef2f6' } },
    })
    const filterSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><defs><filter id="refract"><feImage href="disp.png" result="m"/><feDisplacementMap in="SourceGraphic" in2="m" scale="12" xChannelSelector="R" yChannelSelector="G"/></filter></defs></svg>'
    const css =
      '[data-kettu-slot="composer"] { backdrop-filter: url("assets/lens.svg#refract") blur(8px); }\n'

    await writeFile(path.join(pkgDir, 'theme.json'), manifest, 'utf8')
    await writeFile(path.join(pkgDir, 'theme.css'), css, 'utf8')
    await writeFile(path.join(pkgDir, 'assets', 'lens.svg'), filterSvg, 'utf8')
    await writeFile(path.join(pkgDir, 'assets', 'disp.png'), PNG_BYTES)

    const [folder, sources, plugin] = await Promise.all([
      readThemeFolder(env.dir),
      readThemeSources(env.sourcesFile),
      readPluginThemes(env.pluginFile),
    ])
    const store = new ThemeStore(folder, sources, plugin, 'liquid-glass', {
      dir: env.dir,
      sourcesFile: env.sourcesFile,
      pluginFile: env.pluginFile,
      select: () => {},
      changed: () => {},
    })

    // Valid SVG filter reference is served by readPackageCss.
    expect(await store.readPackageCss('liquid-glass')).toBe(css.trim())

    // Exporting a merged package preserves both the filter SVG and its <feImage> raster dependency.
    const merged = await store.buildMergedPackage('liquid-glass', {
      name: 'Liquid Glass Export',
      version: '1.0.1',
    })
    expect(merged.ok).toBe(true)
    if (merged.ok) {
      expect(merged.pkg.files.map((f) => f.path)).toEqual([
        'assets/disp.png',
        'assets/lens.svg',
        'theme.css',
        'theme.json',
      ])
    }

    // Tweak CSS referencing an undeclared filter id is rejected by ThemeStore.setTweak.
    const badTweak = await store.setTweak('liquid-glass', {
      tweak: { version: 1 },
      cssText: '.x { backdrop-filter: url("assets/lens.svg#missing"); }\n',
    })
    expect(badTweak).toEqual({
      ok: false,
      error: { code: 'css-url', file: 'theme.css', line: 1 },
    })

    // If the SVG on disk is tampered to inject <script>, readPackageCss rejects it.
    await writeFile(
      path.join(pkgDir, 'assets', 'lens.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><filter id="refract"/></svg>',
      'utf8',
    )
    expect(await store.readPackageCss('liquid-glass')).toBeNull()

    // If the SVG on disk is swapped for a symlink escaping the package, readPackageCss rejects it.
    const outsideSvg = path.join(env.root, 'outside.svg')
    await writeFile(outsideSvg, filterSvg, 'utf8')
    await rm(path.join(pkgDir, 'assets', 'lens.svg'))
    await symlink(outsideSvg, path.join(pkgDir, 'assets', 'lens.svg'))
    expect(await store.readPackageCss('liquid-glass')).toBeNull()
  })
})
