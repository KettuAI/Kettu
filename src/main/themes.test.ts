import { createHash } from 'node:crypto'
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { PLUGIN_THEMES_VERSION } from '@shared/plugin-themes'
import type { MarketCall, MarketListing } from '@shared/market-publish'
import {
  BUILTIN_THEME_ID,
  serializeThemeManifest,
  THEME_MAX_BYTES,
  THEME_PACKAGE_MAX_BYTES,
} from '@shared/themes'
import { answerThemeCall } from './theme-call'
import {
  checkThemeText,
  checkThemeZipBytes,
  readCapped,
  readCappedHandle,
  readPluginThemes,
  readThemeFile,
  readThemeFolder,
  readThemePackageFolder,
  readThemeSources,
  readThemeTweaksFolder,
  ThemeStore,
  zipThemePackageFiles,
  type CappedReadHandle,
  type ThemeMarketClient,
  type ThemeRefreshStats,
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

    // A 0-byte file Kettu does not know inflates cleanly and is left out, not refused.
    const gitkeepZip = await makeZip([
      { name: 'theme.json', content: V2_MANIFEST('Gitkeep Pack') },
      { name: '.gitkeep', content: '' },
      { name: 'assets/bg.png', content: PNG_BYTES },
      { name: 'assets/font.woff2', content: WOFF2_BYTES },
    ])
    const gitkeep = await checkThemeZipBytes(gitkeepZip)
    expect(gitkeep.ok && gitkeep.ignored).toEqual(['.gitkeep'])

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

describe('ThemeStore refresh caching, single-flight coalescing, and invalidation (#7278)', () => {
  const roots: string[] = []

  afterEach(async () => {
    while (roots.length > 0) {
      await rm(roots.pop()!, { recursive: true, force: true })
    }
  })

  async function writePackage(
    dir: string,
    id: string,
    name: string,
    version = '2.0.0',
  ): Promise<string> {
    const pkgDir = path.join(dir, id)
    await mkdir(path.join(pkgDir, 'assets'), { recursive: true })
    const manifest = `${JSON.stringify(
      {
        kettuTheme: 2,
        name,
        version,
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
    await writeFile(path.join(pkgDir, 'theme.json'), manifest, 'utf8')
    await writeFile(path.join(pkgDir, 'theme.css'), V2_CSS, 'utf8')
    await writeFile(path.join(pkgDir, 'assets', 'bg.png'), PNG_BYTES)
    await writeFile(path.join(pkgDir, 'assets', 'font.woff2'), WOFF2_BYTES)
    return pkgDir
  }

  async function setupPackFixture(options?: {
    onStart?: (forced: boolean) => void | Promise<void>
    withPlugin?: boolean
    withTweak?: boolean
  }) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-themes-cache-'))
    roots.push(root)
    const dir = path.join(root, 'themes')
    const tweaksDir = path.join(root, 'theme-tweaks')
    const sourcesFile = path.join(root, 'theme-sources.json')
    const pluginFile = path.join(root, 'plugin-themes.json')

    await writePackage(dir, 'alpha-pack', 'Alpha Pack')
    await writePackage(dir, 'beta-pack', 'Beta Pack')
    await writePackage(dir, 'gamma-pack', 'Gamma Pack')

    const pluginId = 'p0123456789ab'
    let pluginThemeDir: string | null = null
    if (options?.withPlugin) {
      pluginThemeDir = await writePackage(path.join(root, 'plugin-src'), 'nebula', 'Nebula Pack')
      await writeFile(
        pluginFile,
        JSON.stringify({
          version: PLUGIN_THEMES_VERSION,
          themes: [
            {
              id: `${pluginId}--nebula`,
              pluginId,
              plugin: 'Studio Pack',
              file: path.join(pluginThemeDir, 'theme.json'),
            },
          ],
        }),
        'utf8',
      )
    }

    if (options?.withTweak) {
      const alphaTweakDir = path.join(tweaksDir, 'alpha-pack')
      await mkdir(alphaTweakDir, { recursive: true })
      await writeFile(
        path.join(alphaTweakDir, 'tweak.json'),
        JSON.stringify({ version: 1, dark: { colors: { 'bg-app': '#151820' } } }),
        'utf8',
      )
      await writeFile(path.join(alphaTweakDir, 'theme.css'), V2_CSS, 'utf8')
    }

    const [folder, sources, plugin] = await Promise.all([
      readThemeFolder(dir),
      readThemeSources(sourcesFile),
      readPluginThemes(pluginFile),
    ])
    const initialTweaks = await readThemeTweaksFolder(
      tweaksDir,
      (id) =>
        folder.installed.find((item) => item.id === id) ??
        plugin.installed.find((item) => item.id === id) ??
        null,
      (id) => folder.packageRoots?.get(id) ?? plugin.packageRoots?.get(id) ?? null,
    )

    const statsLog: ThemeRefreshStats[] = []
    let publishCount = 0
    const store = new ThemeStore(folder, sources, plugin, BUILTIN_THEME_ID, {
      dir,
      tweaksDir,
      initialTweaks,
      sourcesFile,
      pluginFile,
      select: (id) => store.choose(id),
      changed: () => {
        publishCount += 1
      },
      onRefreshScan: async (event) => {
        if (event.phase === 'start') {
          await options?.onStart?.(event.forced)
        } else {
          statsLog.push(event.stats)
        }
      },
    })

    return {
      root,
      dir,
      tweaksDir,
      sourcesFile,
      pluginFile,
      pluginId,
      pluginThemeDir,
      store,
      statsLog,
      getPublishCount: () => publishCount,
    }
  }

  it('reuses validated fingerprints with zero file reads across repeated refresh and theme-call list/path reads', async () => {
    const fx = await setupPackFixture({ withPlugin: true, withTweak: true })

    await fx.store.refresh()
    const list1 = await answerThemeCall({ kind: 'list' }, { themes: fx.store })
    const list2 = await answerThemeCall({ kind: 'list' }, { themes: fx.store })
    const pathRes = await answerThemeCall({ kind: 'path', id: 'alpha-pack' }, { themes: fx.store })

    expect('result' in list1 && list1.result.kind === 'list').toBe(true)
    expect('result' in list2 && list2.result.kind === 'list').toBe(true)
    if ('result' in list1 && list1.result.kind === 'list') {
      expect(list1.result.themes.map((t) => t.id)).toEqual([
        BUILTIN_THEME_ID,
        'alpha-pack',
        'beta-pack',
        'gamma-pack',
        `${fx.pluginId}--nebula`,
      ])
    }
    expect(pathRes).toEqual({
      result: { kind: 'path', path: path.join(fx.dir, 'alpha-pack') },
    })

    expect(fx.statsLog).toHaveLength(4)
    for (const stats of fx.statsLog) {
      expect(stats).toEqual({
        forced: false,
        filesOpened: 0,
        userThemesRead: 0,
        userThemesCached: 3,
        pluginThemesRead: 0,
        pluginThemesCached: 1,
        tweaksRead: 0,
        tweaksCached: 1,
      })
    }
    expect(fx.getPublishCount()).toBe(0)
  })

  it('coalesces concurrent refresh and theme-call requests into a single in-flight scan', async () => {
    let starts = 0
    let releaseScan!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseScan = resolve
    })
    const fx = await setupPackFixture({
      onStart: async () => {
        starts += 1
        await gate
      },
    })

    const calls = [
      fx.store.refresh(),
      fx.store.refresh(),
      fx.store.refresh(),
      answerThemeCall({ kind: 'list' }, { themes: fx.store }),
      answerThemeCall({ kind: 'list' }, { themes: fx.store }),
      answerThemeCall({ kind: 'path', id: 'beta-pack' }, { themes: fx.store }),
    ] as const

    // Wait a tick to ensure all concurrent callers entered refresh().
    await Promise.resolve()
    expect(starts).toBe(1)

    releaseScan()
    const [r1, r2, r3, list1, list2, pathRes] = await Promise.all(calls)

    expect(starts).toBe(1)
    expect(fx.statsLog).toHaveLength(1)
    expect(fx.statsLog[0]?.filesOpened).toBe(0)
    expect(r1.installed.map((t) => t.id)).toEqual(['alpha-pack', 'beta-pack', 'gamma-pack'])
    expect(r2.installed.map((t) => t.id)).toEqual(r1.installed.map((t) => t.id))
    expect(r3.installed.map((t) => t.id)).toEqual(r1.installed.map((t) => t.id))
    expect('result' in list1 && list1.result.kind === 'list').toBe(true)
    expect('result' in list2 && list2.result.kind === 'list').toBe(true)
    expect(pathRes).toEqual({
      result: { kind: 'path', path: path.join(fx.dir, 'beta-pack') },
    })
  })

  it('reads an unchanged file that is no theme once, and again when it changed', async () => {
    const fx = await setupPackFixture()
    const file = path.join(fx.dir, 'nord.json')
    await writeFile(file, JSON.stringify({ name: 'Nord', colors: {} }), 'utf8')
    await fx.store.refresh()
    expect(fx.store.failedThemeIds()).toEqual(['nord'])
    expect(fx.statsLog.at(-1)).toMatchObject({ filesOpened: 1 })
    for (let time = 0; time < 2; time++) {
      await fx.store.refresh()
      expect(fx.store.failedThemeIds()).toEqual(['nord'])
      expect(fx.statsLog.at(-1)).toMatchObject({ filesOpened: 0 })
    }
    await fx.store.refresh({ force: true })
    expect(fx.statsLog.at(-1)?.filesOpened).toBeGreaterThan(0)

    await writeFile(file, V1_MANIFEST('Nord'), 'utf8')
    expect((await fx.store.refresh()).installed.map((t) => t.id)).toContain('nord')
    expect(fx.store.failedThemeIds()).toEqual([])
  })

  it('re-validates only the single modified or broken package while keeping untouched packages cached and retrying failures', async () => {
    const fx = await setupPackFixture()

    // 1. Modify only beta-pack/theme.json -> only beta-pack is re-read.
    await writeFile(
      path.join(fx.dir, 'beta-pack', 'theme.json'),
      `${JSON.stringify(
        {
          kettuTheme: 2,
          name: 'Beta Pack Updated',
          version: '2.1.0',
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
      )}\n`,
      'utf8',
    )
    const updated = await fx.store.refresh()
    expect(updated.installed.find((t) => t.id === 'beta-pack')?.theme.name).toBe(
      'Beta Pack Updated',
    )
    expect(fx.statsLog.at(-1)).toMatchObject({
      forced: false,
      userThemesRead: 1,
      userThemesCached: 2,
    })
    expect(fx.getPublishCount()).toBe(1)
    const edits = (): (number | undefined)[] => fx.store.state().installed.map((t) => t.edits)
    expect(edits()).toEqual([undefined, 1, undefined])

    // Subsequent passive read is fully cached again.
    await fx.store.refresh()
    expect(edits()).toEqual([undefined, 1, undefined])
    expect(fx.statsLog.at(-1)).toMatchObject({
      filesOpened: 0,
      userThemesRead: 0,
      userThemesCached: 3,
    })

    // 2. Corrupt only gamma-pack/assets/bg.png -> detected immediately without re-reading alpha/beta.
    await writeFile(path.join(fx.dir, 'gamma-pack', 'assets', 'bg.png'), Buffer.from('not-a-png'))
    const listAfterCorrupt = await answerThemeCall({ kind: 'list' }, { themes: fx.store })
    expect('result' in listAfterCorrupt && listAfterCorrupt.result.kind === 'list').toBe(true)
    if ('result' in listAfterCorrupt && listAfterCorrupt.result.kind === 'list') {
      expect(listAfterCorrupt.result.themes.map((t) => t.id)).toEqual([
        BUILTIN_THEME_ID,
        'alpha-pack',
        'beta-pack',
      ])
    }
    expect(fx.store.failedThemeIds()).toEqual(['gamma-pack'])
    expect(fx.statsLog.at(-1)).toMatchObject({
      userThemesRead: 1,
      userThemesCached: 2,
    })

    // 3. Failed packages are never cached as valid -> retried automatically, and recover once fixed.
    await fx.store.refresh()
    expect(fx.statsLog.at(-1)).toMatchObject({
      userThemesRead: 1,
      userThemesCached: 2,
    })
    await writeFile(path.join(fx.dir, 'gamma-pack', 'assets', 'bg.png'), PNG_BYTES)
    const recovered = await fx.store.refresh()
    expect(recovered.installed.map((t) => t.id)).toContain('gamma-pack')
    expect(fx.store.failedThemeIds()).toEqual([])
    expect(fx.statsLog.at(-1)).toMatchObject({
      userThemesRead: 1,
      userThemesCached: 2,
    })

    // 4. External file add & delete only read what changed.
    const deltaPath = path.join(fx.dir, 'delta.json')
    await writeFile(deltaPath, V1_MANIFEST('Delta'), 'utf8')
    const withDelta = await fx.store.refresh()
    expect(withDelta.installed.map((t) => t.id)).toContain('delta')
    expect(fx.statsLog.at(-1)).toMatchObject({
      userThemesRead: 1,
      userThemesCached: 3,
    })

    await rm(deltaPath)
    const withoutDelta = await fx.store.refresh()
    expect(withoutDelta.installed.map((t) => t.id)).not.toContain('delta')
    expect(fx.statsLog.at(-1)).toMatchObject({
      filesOpened: 0,
      userThemesRead: 0,
      userThemesCached: 3,
    })
  })

  it('immediately reflects mutations and invalidates dependent tweaks when base themes change', async () => {
    const fx = await setupPackFixture({ withTweak: true })

    // Installing a new theme immediately reflects in state and keeps subsequent reads at 0 file reads.
    const filePath = path.join(fx.root, 'solar.json')
    await writeFile(filePath, V1_MANIFEST('Solar'), 'utf8')
    const addRes = await fx.store.add('solar.json', await readThemeFile(filePath))
    expect(addRes.status).toBe('installed')
    expect(fx.store.state().installed.map((t) => t.id)).toContain('solar')

    await fx.store.refresh()
    expect(fx.statsLog.at(-1)).toMatchObject({
      filesOpened: 0,
      userThemesRead: 0,
      userThemesCached: 4,
      tweaksRead: 0,
      tweaksCached: 1,
    })

    // Saving a tweak keeps subsequent passive refreshes cached.
    const tweakRes = await fx.store.setTweak('alpha-pack', {
      tweak: { version: 1, dark: { colors: { 'bg-app': '#1b1f29' } } },
    })
    expect(tweakRes.ok).toBe(true)
    await fx.store.refresh()
    expect(fx.statsLog.at(-1)).toMatchObject({
      filesOpened: 0,
      userThemesRead: 0,
      userThemesCached: 4,
      tweaksRead: 0,
      tweaksCached: 1,
    })

    // Modifying alpha-pack on disk invalidates alpha-pack's tweak cache so tweaks re-validate against the new base.
    await writeFile(
      path.join(fx.dir, 'alpha-pack', 'theme.json'),
      `${JSON.stringify(
        {
          kettuTheme: 2,
          name: 'Alpha Pack v2',
          version: '2.2.0',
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
      )}\n`,
      'utf8',
    )
    await fx.store.refresh()
    expect(fx.statsLog.at(-1)).toMatchObject({
      userThemesRead: 1,
      userThemesCached: 3,
      tweaksRead: 1,
      tweaksCached: 0,
    })

    // Removing a theme immediately drops it without re-reading surviving themes on next refresh.
    await fx.store.remove('solar')
    expect(fx.store.state().installed.map((t) => t.id)).not.toContain('solar')
    await fx.store.refresh()
    expect(fx.statsLog.at(-1)).toMatchObject({
      filesOpened: 0,
      userThemesRead: 0,
      userThemesCached: 3,
      tweaksRead: 0,
      tweaksCached: 1,
    })
  })

  it('queues a single non-overlapping forced refresh when force: true arrives mid-scan', async () => {
    const startLog: boolean[] = []
    let activeScans = 0
    let maxConcurrentScans = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const fx = await setupPackFixture({
      onStart: async (forced) => {
        startLog.push(forced)
        activeScans += 1
        maxConcurrentScans = Math.max(maxConcurrentScans, activeScans)
        if (startLog.length === 1) {
          await firstGate
        }
        activeScans -= 1
      },
    })

    const passive = fx.store.refresh()
    await Promise.resolve()
    expect(startLog).toEqual([false])

    // Multiple forced callers arriving mid-scan coalesce into one follow-up forced scan.
    const forced1 = fx.store.refresh({ force: true })
    const forced2 = fx.store.refresh({ force: true })
    const forcedList = answerThemeCall({ kind: 'list', force: true }, { themes: fx.store })

    await Promise.resolve()
    expect(startLog).toEqual([false])

    releaseFirst()
    await Promise.all([passive, forced1, forced2, forcedList])

    expect(maxConcurrentScans).toBe(1)
    expect(startLog).toEqual([false, true])
    expect(fx.statsLog).toHaveLength(2)
    expect(fx.statsLog[0]).toMatchObject({
      forced: false,
      filesOpened: 0,
      userThemesRead: 0,
      userThemesCached: 3,
    })
    expect(fx.statsLog[1]).toMatchObject({
      forced: true,
      userThemesRead: 3,
      userThemesCached: 0,
    })
    expect(fx.statsLog[1]!.filesOpened).toBeGreaterThan(0)
  })

  it('never lets an older in-flight refresh clobber a concurrent mutation', async () => {
    let releaseScan!: () => void
    let paused = false
    const gate = new Promise<void>((resolve) => {
      releaseScan = resolve
    })

    const fx = await setupPackFixture({
      onStart: async () => {
        if (!paused) {
          paused = true
          await gate
        }
      },
    })

    const scanPromise = fx.store.refresh()
    await Promise.resolve()

    const lateFile = path.join(fx.root, 'late-comer.json')
    await writeFile(lateFile, V1_MANIFEST('Late Comer'), 'utf8')
    const added = await fx.store.add('late-comer.json', await readThemeFile(lateFile))
    expect(added.status).toBe('installed')
    expect(fx.store.state().installed.map((t) => t.id)).toContain('late-comer')

    releaseScan()
    const refreshed = await scanPromise
    expect(refreshed.installed.map((t) => t.id)).toContain('late-comer')
    expect(fx.store.state().installed.map((t) => t.id)).toContain('late-comer')
  })

  it('queues an incremental follow-up scan when rescan: true arrives mid-scan without re-reading user themes', async () => {
    let starts = 0
    let firstScanReadDone!: () => void
    const readDoneGate = new Promise<void>((resolve) => {
      firstScanReadDone = resolve
    })
    let releaseFirstEnd!: () => void
    const firstEndGate = new Promise<void>((resolve) => {
      releaseFirstEnd = resolve
    })

    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-themes-rescan-'))
    roots.push(root)
    const dir = path.join(root, 'themes')
    const tweaksDir = path.join(root, 'theme-tweaks')
    const sourcesFile = path.join(root, 'theme-sources.json')
    const pluginFile = path.join(root, 'plugin-themes.json')
    const pluginId = 'p0123456789ab'

    await writePackage(dir, 'alpha-pack', 'Alpha Pack')
    await writePackage(dir, 'beta-pack', 'Beta Pack')
    await writePackage(dir, 'gamma-pack', 'Gamma Pack')

    const [folder, sources, plugin] = await Promise.all([
      readThemeFolder(dir),
      readThemeSources(sourcesFile),
      readPluginThemes(pluginFile),
    ])
    const statsLog: ThemeRefreshStats[] = []
    const store = new ThemeStore(folder, sources, plugin, BUILTIN_THEME_ID, {
      dir,
      tweaksDir,
      sourcesFile,
      pluginFile,
      select: (id) => store.choose(id),
      changed: () => {},
      onRefreshScan: async (event) => {
        if (event.phase === 'start') {
          starts += 1
          return
        }
        statsLog.push(event.stats)
        if (statsLog.length === 1) {
          firstScanReadDone()
          await firstEndGate
        }
      },
    })

    const first = store.refresh()
    await readDoneGate
    expect(starts).toBe(1)

    // Plugin writes plugin-themes.json AFTER scan #1 already read the old (empty) plugin index.
    const pluginThemeDir = await writePackage(path.join(root, 'plugin-new'), 'prism', 'Prism Pack')
    await writeFile(
      pluginFile,
      JSON.stringify({
        version: PLUGIN_THEMES_VERSION,
        themes: [
          {
            id: `${pluginId}--prism`,
            pluginId,
            plugin: 'Prism Plugin',
            file: path.join(pluginThemeDir, 'theme.json'),
          },
        ],
      }),
      'utf8',
    )

    const followUp = store.refresh({ rescan: true })
    releaseFirstEnd()
    const firstState = await first
    const finalState = await followUp

    expect(starts).toBe(2)
    expect(firstState.installed.map((t) => t.id)).not.toContain(`${pluginId}--prism`)
    expect(finalState.installed.map((t) => t.id)).toContain(`${pluginId}--prism`)
    expect(statsLog[0]).toMatchObject({
      forced: false,
      userThemesRead: 0,
      userThemesCached: 3,
      pluginThemesRead: 0,
      pluginThemesCached: 0,
    })
    expect(statsLog[1]).toMatchObject({
      forced: false,
      userThemesRead: 0,
      userThemesCached: 3,
      pluginThemesRead: 1,
      pluginThemesCached: 0,
    })
  })
})

describe('ThemeStore export validation and round-trip import (#8069)', () => {
  const roots: string[] = []

  afterEach(async () => {
    while (roots.length > 0) {
      await rm(roots.pop()!, { recursive: true, force: true })
    }
  })

  async function createStoreEnv() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-theme-export-'))
    roots.push(root)
    const dir = path.join(root, 'themes')
    const tweaksDir = path.join(root, 'theme-tweaks')
    const sourcesFile = path.join(root, 'theme-sources.json')
    const pluginFile = path.join(root, 'plugin-themes.json')
    await mkdir(dir, { recursive: true })
    const [folder, sources, plugin] = await Promise.all([
      readThemeFolder(dir),
      readThemeSources(sourcesFile),
      readPluginThemes(pluginFile),
    ])
    const store = new ThemeStore(folder, sources, plugin, BUILTIN_THEME_ID, {
      dir,
      tweaksDir,
      sourcesFile,
      pluginFile,
      select: (id) => store.choose(id),
      changed: () => {},
    })
    return { root, dir, store }
  }

  it('round-trips a plain single-file JSON theme with built-in code schemes', async () => {
    const env = await createStoreEnv()
    const exportedJson = `${JSON.stringify(
      {
        kettuTheme: 2,
        name: 'Plain Editorial',
        author: 'Kettu',
        version: '1.0.0',
        fonts: { ui: 'inter', prose: 'source-serif-4', code: 'jetbrains-mono' },
        light: {
          code: 'github-light',
          colors: { 'bg-app': '#ffffff', 'text-primary': '#111111' },
        },
        dark: {
          code: 'github-dark',
          colors: { 'bg-app': '#111111', 'text-primary': '#f4f4f4' },
        },
      },
      null,
      2,
    )}\n`

    expect(env.store.exportName(exportedJson)).toBe('Plain Editorial')

    const filePath = path.join(env.root, 'Plain Editorial.json')
    await writeFile(filePath, exportedJson, 'utf8')
    const reread = await readThemeFile(filePath)
    expect(reread.ok).toBe(true)
    if (!reread.ok) return
    expect(reread.theme.light?.code).toBe('github-light')
    expect(reread.theme.dark?.code).toBe('github-dark')

    const installed = await env.store.add('Plain Editorial.json', reread)
    expect(installed.status).toBe('installed')
    expect(env.store.state().installed.map((entry) => entry.id)).toContain('plain-editorial')
  })

  it('rejects single-file export when a manifest references external package assets', async () => {
    const env = await createStoreEnv()
    const paperSerifPath = path.join(process.cwd(), 'src/shared/theme-fixtures/paper-serif')
    const paperSerifJson = await readFile(path.join(paperSerifPath, 'theme.json'), 'utf8')

    // Reproduces the #8069 standalone JSON payload emitted for paper-serif (keeping assets/code-*.json).
    const paperSerifParsed = await readThemePackageFolder(paperSerifPath)
    expect(paperSerifParsed.ok).toBe(true)
    if (!paperSerifParsed.ok) return
    const standalonePaperJson = `${JSON.stringify(
      {
        kettuTheme: 2,
        name: paperSerifParsed.theme.name,
        author: paperSerifParsed.theme.author,
        version: paperSerifParsed.theme.version,
        fonts: paperSerifParsed.theme.fonts,
        light: {
          code: paperSerifParsed.theme.light?.code,
          colors: paperSerifParsed.theme.light?.colors ?? {},
        },
        dark: {
          code: paperSerifParsed.theme.dark?.code,
          colors: paperSerifParsed.theme.dark?.colors ?? {},
        },
      },
      null,
      2,
    )}\n`

    const cases = [
      paperSerifJson,
      standalonePaperJson,
      JSON.stringify({
        kettuTheme: 2,
        name: 'Code Asset Only',
        light: { code: 'assets/code-custom.json', colors: { 'bg-app': '#faf4e8' } },
      }),
      JSON.stringify({
        kettuTheme: 2,
        name: 'Font Face Asset',
        fonts: { ui: 'Pack Font', faces: [{ family: 'Pack Font', src: 'assets/font.woff2' }] },
        dark: { colors: { 'bg-app': '#101218' } },
      }),
      JSON.stringify({
        kettuTheme: 2,
        name: 'Background Asset',
        backgrounds: { window: { src: 'assets/bg.png', fit: 'cover' } },
        dark: { colors: { 'bg-app': '#101218' } },
      }),
    ]

    for (const text of cases) {
      expect(() => env.store.exportName(text)).toThrow('Not a theme file: missing-asset')
      const checked = checkThemeText(text)
      expect(checked.ok).toBe(false)
      if (!checked.ok) expect(checked.error.code).toBe('missing-asset')
    }
  })

  it('round-trips paper-serif and code-asset themes cleanly via package export (.zip and folder)', async () => {
    const env = await createStoreEnv()
    const fixtureRoot = path.join(process.cwd(), 'src/shared/theme-fixtures/paper-serif')
    const installedPaperDir = path.join(env.root, 'paper-serif-src')
    await cp(fixtureRoot, installedPaperDir, { recursive: true })

    // 1. Install paper-serif fixture, export as package, and round-trip via .zip and folder.
    const paperAdd = await env.store.add('paper-serif', await readThemeFile(installedPaperDir))
    expect(paperAdd.status).toBe('installed')
    if (paperAdd.status !== 'installed') return

    const paperBuilt = await env.store.buildMergedPackage(paperAdd.id, {
      name: 'Paper Serif Exported',
      author: 'Kettu',
      version: '1.0.0',
    })
    expect(paperBuilt.ok).toBe(true)
    if (!paperBuilt.ok) return
    expect(paperBuilt.pkg.files.map((f) => f.path).sort()).toEqual([
      'assets/code-paper-dark.json',
      'assets/code-paper-light.json',
      'assets/paper-grain-dark.svg',
      'assets/paper-grain-light.svg',
      'theme.css',
      'theme.json',
    ])

    const zipBytes = await zipThemePackageFiles(paperBuilt.pkg.files)
    const zipPath = path.join(env.root, 'paper-serif-exported.zip')
    await writeFile(zipPath, zipBytes)
    const rereadZip = await readThemeFile(zipPath)
    expect(rereadZip.ok).toBe(true)
    if (!rereadZip.ok) return
    expect(rereadZip.hasCss).toBe(true)
    expect(rereadZip.assets).toEqual([
      'assets/code-paper-dark.json',
      'assets/code-paper-light.json',
      'assets/paper-grain-dark.svg',
      'assets/paper-grain-light.svg',
    ])
    expect(rereadZip.theme.light?.code).toBe('assets/code-paper-light.json')
    expect(rereadZip.theme.dark?.code).toBe('assets/code-paper-dark.json')
    const reinstallZip = await env.store.add('paper-serif-exported.zip', rereadZip)
    expect(reinstallZip.status).toBe('installed')

    const exportFolder = path.join(env.root, 'paper-serif-exported-folder')
    for (const f of paperBuilt.pkg.files) {
      const dest = path.join(exportFolder, ...f.path.split('/'))
      await mkdir(path.dirname(dest), { recursive: true })
      await writeFile(dest, f.data)
    }
    const rereadFolder = await readThemeFile(exportFolder)
    expect(rereadFolder.ok).toBe(true)
    if (!rereadFolder.ok) return
    expect(rereadFolder.theme.light?.code).toBe('assets/code-paper-light.json')
    expect(rereadFolder.assets).toEqual(rereadZip.assets)

    // 2. Synthetic package with ONLY an external code theme asset (no theme.css, no backgrounds).
    const codeOnlySrc = path.join(env.root, 'code-only-src')
    await mkdir(path.join(codeOnlySrc, 'assets'), { recursive: true })
    const codeSchemeJson = await readFile(
      path.join(fixtureRoot, 'assets/code-paper-light.json'),
      'utf8',
    )
    await writeFile(
      path.join(codeOnlySrc, 'theme.json'),
      serializeThemeManifest({
        format: 2,
        name: 'Code Scheme Only',
        light: {
          code: 'assets/code-custom.json',
          colors: { 'bg-app': '#faf4e8', 'text-primary': '#261c14' },
        },
      }),
      'utf8',
    )
    await writeFile(path.join(codeOnlySrc, 'assets/code-custom.json'), codeSchemeJson, 'utf8')

    const codeOnlyAdd = await env.store.add('code-only', await readThemeFile(codeOnlySrc))
    expect(codeOnlyAdd.status).toBe('installed')
    if (codeOnlyAdd.status !== 'installed') return

    const codeOnlyBuilt = await env.store.buildMergedPackage(codeOnlyAdd.id, {
      name: 'Code Scheme Only Export',
      version: '1.0.0',
    })
    expect(codeOnlyBuilt.ok).toBe(true)
    if (!codeOnlyBuilt.ok) return
    expect(codeOnlyBuilt.pkg.files.map((f) => f.path).sort()).toEqual([
      'assets/code-custom.json',
      'theme.json',
    ])

    const codeOnlyZipPath = path.join(env.root, 'code-only-export.zip')
    await writeFile(codeOnlyZipPath, await zipThemePackageFiles(codeOnlyBuilt.pkg.files))
    const codeOnlyReread = await readThemeFile(codeOnlyZipPath)
    expect(codeOnlyReread.ok).toBe(true)
    if (!codeOnlyReread.ok) return
    expect(codeOnlyReread.theme.light?.code).toBe('assets/code-custom.json')
    expect(codeOnlyReread.assets).toEqual(['assets/code-custom.json'])
    const codeOnlyReinstall = await env.store.add('code-only-export.zip', codeOnlyReread)
    expect(codeOnlyReinstall.status).toBe('installed')
  })
})

describe('ThemeStore active theme stability during updates and refreshes (#6958)', () => {
  const roots: string[] = []

  afterEach(async () => {
    while (roots.length > 0) {
      await rm(roots.pop()!, { recursive: true, force: true })
    }
  })

  function marketWithPackage(
    listingId: string,
    getVersion: () => { version: string; files: { path: string; data: Buffer }[] },
  ): ThemeMarketClient {
    return {
      cloudEnabled: () => true,
      call: async (call: MarketCall) => {
        const current = getVersion()
        if (call.kind === 'listing') {
          const listing: MarketListing = {
            id: listingId,
            handle: 'community-maker',
            slug: 'aurora-pack',
            name: 'Aurora Pack',
            kind: 'theme',
            description: 'Community package theme',
            visibility: 'public',
            official: false,
            mine: false,
            version: current.version,
            versions: [current.version],
            installs: 12,
            updatedAt: '2026-12-20T00:00:00Z',
          }
          return { result: listing }
        }
        if (call.kind === 'version') {
          return {
            result: {
              files: current.files.map((f) => ({
                path: f.path,
                size: f.data.byteLength,
                sha256: sha256(f.data),
              })),
            },
          }
        }
        if (call.kind === 'file') {
          const match = current.files.find((f) => f.path === call.path)
          if (!match) return { error: { code: 'not_found', message: 'missing', status: 404 } }
          return { result: { data: match.data.toString('base64'), sha256: sha256(match.data) } }
        }
        if (call.kind === 'install') return { result: { ok: true } }
        return { error: { code: 'not_found', message: 'unsupported', status: 404 } }
      },
    }
  }

  it('never emits failed or drops CSS/assets when refresh, readCss, asset lookup, or syncInputs run mid-swap', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-themes-swap-'))
    roots.push(root)
    const dir = path.join(root, 'themes')
    const tweaksDir = path.join(root, 'theme-tweaks')
    const sourcesFile = path.join(root, 'theme-sources.json')
    const pluginFile = path.join(root, 'plugin-themes.json')
    const listingId = 'aurora2345'

    const v1Css = '.surface { background-image: url("assets/bg.png"); color: #111; }\n'
    const v2Css = '.surface { background-image: url("assets/bg.png"); color: #222; }\n'
    let activeRelease = {
      version: '1.0.0',
      files: [
        { path: 'theme.json', data: Buffer.from(V2_MANIFEST('Aurora Pack'), 'utf8') },
        { path: 'theme.css', data: Buffer.from(v1Css, 'utf8') },
        { path: 'assets/bg.png', data: PNG_BYTES },
        { path: 'assets/font.woff2', data: WOFF2_BYTES },
      ],
    }

    let pauseOnSwap = false
    let swapPaused!: () => void
    const swapPausedGate = new Promise<void>((resolve) => {
      swapPaused = resolve
    })
    let releaseSwap!: () => void
    const releaseSwapGate = new Promise<void>((resolve) => {
      releaseSwap = resolve
    })

    const changedStates: import('@shared/themes').ThemesState[] = []
    const store = new ThemeStore(
      await readThemeFolder(dir),
      await readThemeSources(sourcesFile),
      await readPluginThemes(pluginFile),
      BUILTIN_THEME_ID,
      {
        dir,
        tweaksDir,
        sourcesFile,
        pluginFile,
        market: marketWithPackage(listingId, () => activeRelease),
        select: (id) => store.choose(id),
        changed: (state) => {
          changedStates.push(structuredClone(state))
        },
        onWritePhase: async (event) => {
          if (pauseOnSwap && event.phase === 'backup-moved') {
            swapPaused()
            await releaseSwapGate
          }
        },
      },
    )

    const initial = await store.installMarketplace(listingId, { use: true })
    expect(initial).toEqual({ status: 'installed', id: 'aurora-pack', ignored: [] })
    expect(store.state().chosen).toBe('aurora-pack')
    expect(store.state().failed).toBeNull()
    changedStates.length = 0

    // Prepare v2.0.0 update and pause right after rename(pkgPath, backup) while themes/aurora-pack is absent.
    activeRelease = {
      version: '2.0.0',
      files: [
        {
          path: 'theme.json',
          data: Buffer.from(V2_MANIFEST('Aurora Pack').replace('2.0.0', '2.1.0'), 'utf8'),
        },
        { path: 'theme.css', data: Buffer.from(v2Css, 'utf8') },
        { path: 'assets/bg.png', data: PNG_BYTES },
        { path: 'assets/font.woff2', data: WOFF2_BYTES },
      ],
    }
    pauseOnSwap = true
    const updatePromise = store.installMarketplace(listingId, { update: true })
    await swapPausedGate

    // Confirm the active package folder is truly absent on disk right now.
    const midSwapEntries = await readdir(dir)
    expect(midSwapEntries).not.toContain('aurora-pack')

    // Concurrently trigger every read path while the directory swap is mid-flight.
    const passiveRefresh = store.refresh()
    const forcedRefresh = store.refresh({ force: true })
    const cssRead = store.readPackageCss('aurora-pack')
    const assetRead = store.resolvePackageAssetPath('aurora-pack', 'assets/bg.png')
    const syncRead = store.syncInputs()

    // No failure state may be published while the swap is paused.
    await Promise.resolve()
    expect(store.state().failed).toBeNull()
    expect(changedStates.every((s) => s.failed === null)).toBe(true)

    releaseSwap()
    const [updateRes, passiveRes, forcedRes, cssRes, assetRes, syncRes] = await Promise.all([
      updatePromise,
      passiveRefresh,
      forcedRefresh,
      cssRead,
      assetRead,
      syncRead,
    ])

    expect(updateRes).toEqual({ status: 'installed', id: 'aurora-pack', ignored: [] })
    expect(changedStates.length).toBeGreaterThan(0)
    expect(changedStates.every((s) => s.failed === null)).toBe(true)
    expect(passiveRes.failed).toBeNull()
    expect(forcedRes.failed).toBeNull()
    expect(forcedRes.installed.find((t) => t.id === 'aurora-pack')?.marketplace?.version).toBe(
      '2.0.0',
    )
    expect(cssRes).toContain('color: #222')
    expect(assetRes).toBe(await realpath(path.join(dir, 'aurora-pack', 'assets', 'bg.png')))
    expect(syncRes.find((t) => t.id === 'aurora-pack')?.marketplace?.version).toBe('2.0.0')
  })

  it('discards an in-flight refresh that scanned disk during a concurrent package swap without publishing failed', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-themes-torn-scan-'))
    roots.push(root)
    const dir = path.join(root, 'themes')
    const tweaksDir = path.join(root, 'theme-tweaks')
    const sourcesFile = path.join(root, 'theme-sources.json')
    const pluginFile = path.join(root, 'plugin-themes.json')

    await mkdir(path.join(dir, 'aurora-pack', 'assets'), { recursive: true })
    await writeFile(path.join(dir, 'aurora-pack', 'theme.json'), V2_MANIFEST('Aurora Pack'), 'utf8')
    await writeFile(path.join(dir, 'aurora-pack', 'theme.css'), V2_CSS, 'utf8')
    await writeFile(path.join(dir, 'aurora-pack', 'assets', 'bg.png'), PNG_BYTES)
    await writeFile(path.join(dir, 'aurora-pack', 'assets', 'font.woff2'), WOFF2_BYTES)

    let scanCount = 0
    let scan1Paused!: () => void
    const scan1PausedGate = new Promise<void>((resolve) => {
      scan1Paused = resolve
    })
    let releaseScan1!: () => void
    const releaseScan1Gate = new Promise<void>((resolve) => {
      releaseScan1 = resolve
    })
    let scan1Ended!: () => void
    const scan1EndedGate = new Promise<void>((resolve) => {
      scan1Ended = resolve
    })
    let swapPaused!: () => void
    const swapPausedGate = new Promise<void>((resolve) => {
      swapPaused = resolve
    })
    let releaseSwap!: () => void
    const releaseSwapGate = new Promise<void>((resolve) => {
      releaseSwap = resolve
    })

    const changedStates: import('@shared/themes').ThemesState[] = []
    const store = new ThemeStore(
      await readThemeFolder(dir),
      await readThemeSources(sourcesFile),
      await readPluginThemes(pluginFile),
      'aurora-pack',
      {
        dir,
        tweaksDir,
        sourcesFile,
        pluginFile,
        select: (id) => store.choose(id),
        changed: (state) => {
          changedStates.push(structuredClone(state))
        },
        onRefreshScan: async (event) => {
          if (event.phase === 'start') {
            scanCount += 1
            if (scanCount === 1) {
              scan1Paused()
              await releaseScan1Gate
            }
          } else if (scanCount === 1) {
            scan1Ended()
          }
        },
        onWritePhase: async (event) => {
          if (event.phase === 'backup-moved') {
            swapPaused()
            await releaseSwapGate
          }
        },
      },
    )

    // 1. Start refresh() BEFORE the mutation starts and pause before it reads disk.
    const refreshPromise = store.refresh({ force: true })
    await scan1PausedGate

    // 2. Start a synced package write and pause right while themes/aurora-pack is absent on disk.
    const updatedManifest = V2_MANIFEST('Aurora Pack').replace('2.0.0', '2.2.0')
    const parsedUpdated = JSON.parse(updatedManifest)
    const syncApplyPromise = store.applySyncedTheme({
      kind: 'custom',
      id: 'aurora-pack',
      theme: { ...parsedUpdated, format: 2 },
      packageFiles: [
        { path: 'theme.json', dataBase64: Buffer.from(updatedManifest, 'utf8').toString('base64') },
        { path: 'theme.css', dataBase64: Buffer.from(V2_CSS, 'utf8').toString('base64') },
        { path: 'assets/bg.png', dataBase64: PNG_BYTES.toString('base64') },
        { path: 'assets/font.woff2', dataBase64: WOFF2_BYTES.toString('base64') },
      ],
    })
    await swapPausedGate

    // 3. Let scan #1 read the directory while aurora-pack is missing on disk.
    releaseScan1()
    await scan1EndedGate

    // Even after scan #1 completed against the missing directory, it must not publish failed.
    expect(store.state().failed).toBeNull()
    expect(changedStates.every((s) => s.failed === null)).toBe(true)

    // 4. Finish the package swap and let refresh settle on the clean rescan.
    releaseSwap()
    const [applied, refreshed] = await Promise.all([syncApplyPromise, refreshPromise])
    expect(applied).toEqual({ applied: true })
    expect(refreshed.failed).toBeNull()
    expect(refreshed.installed.find((t) => t.id === 'aurora-pack')?.theme.version).toBe('2.2.0')
    expect(changedStates.every((s) => s.failed === null)).toBe(true)
    expect(scanCount).toBe(2)
  })

  it('re-verifies a transient external disappearance of the active theme once before falling back, while reporting real deletes and invalid manifests', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-themes-transient-'))
    roots.push(root)
    const dir = path.join(root, 'themes')
    const tweaksDir = path.join(root, 'theme-tweaks')
    const sourcesFile = path.join(root, 'theme-sources.json')
    const pluginFile = path.join(root, 'plugin-themes.json')

    await mkdir(path.join(dir, 'aurora-pack', 'assets'), { recursive: true })
    await writeFile(path.join(dir, 'aurora-pack', 'theme.json'), V2_MANIFEST('Aurora Pack'), 'utf8')
    await writeFile(path.join(dir, 'aurora-pack', 'theme.css'), V2_CSS, 'utf8')
    await writeFile(path.join(dir, 'aurora-pack', 'assets', 'bg.png'), PNG_BYTES)
    await writeFile(path.join(dir, 'aurora-pack', 'assets', 'font.woff2'), WOFF2_BYTES)

    const parked = path.join(root, 'parked-aurora')
    let restoreAfterScanEnd = false
    let scans = 0
    const changedStates: import('@shared/themes').ThemesState[] = []

    const store = new ThemeStore(
      await readThemeFolder(dir),
      await readThemeSources(sourcesFile),
      await readPluginThemes(pluginFile),
      'aurora-pack',
      {
        dir,
        tweaksDir,
        sourcesFile,
        pluginFile,
        transientFailureRetryMs: 0,
        select: (id) => store.choose(id),
        changed: (state) => {
          changedStates.push(structuredClone(state))
        },
        onRefreshScan: async (event) => {
          if (event.phase === 'start') {
            scans += 1
            return
          }
          if (restoreAfterScanEnd) {
            restoreAfterScanEnd = false
            await rename(parked, path.join(dir, 'aurora-pack'))
          }
        },
      },
    )

    // 1. Transient disappearance during scan #1 restored before confirmation scan #2 -> no flash!
    await rename(path.join(dir, 'aurora-pack'), parked)
    restoreAfterScanEnd = true
    const recovered = await store.refresh()
    expect(recovered.failed).toBeNull()
    expect(recovered.installed.map((t) => t.id)).toContain('aurora-pack')
    expect(changedStates).toHaveLength(0)
    expect(scans).toBe(2)

    // 2. Invalid manifest fails immediately in one scan without waiting for transient confirmation.
    scans = 0
    await writeFile(path.join(dir, 'aurora-pack', 'theme.json'), '{not-json', 'utf8')
    const invalidState = await store.refresh()
    expect(invalidState.failed?.failure.code).toBe('invalid')
    expect(scans).toBe(1)

    // Restore valid manifest, then genuinely delete -> confirmation scan still sees missing and reports it.
    await writeFile(path.join(dir, 'aurora-pack', 'theme.json'), V2_MANIFEST('Aurora Pack'), 'utf8')
    expect((await store.refresh()).failed).toBeNull()
    scans = 0
    await rm(path.join(dir, 'aurora-pack'), { recursive: true, force: true })
    const deletedState = await store.refresh()
    expect(deletedState.failed).toEqual({
      id: 'aurora-pack',
      failure: { code: 'missing' },
    })
    expect(scans).toBe(2)
  })
})
