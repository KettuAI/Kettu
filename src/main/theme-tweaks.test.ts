import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectAllowedThemeIds, readThemeMix, workingComponents } from '@shared/theme-mix'
import { BUILTIN_THEME_ID, serializeThemeManifest, type Theme } from '@shared/themes'
import { SettingsStore } from './settings'
import { DesktopLocalSyncAdapter } from './sync/local-adapter'
import {
  exportPortableWorkspace,
  sanitizeThemeTweakItem,
  THEME_TWEAK_SYNC_PREFIX,
} from './sync/provider'
import { respondThemeAsset } from './theme-protocol'
import {
  checkThemeText,
  checkThemeZipBytes,
  readPluginThemes,
  readThemeFolder,
  readThemeSources,
  readThemeTweaksFolder,
  ThemeStore,
  zipThemePackageFiles,
} from './themes'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-theme-tweaks-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
])
const WAV_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
])
const SAFE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#0f5cc0"/></svg>',
)
const UNSAFE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
)

async function createStoreEnv(root: string, initialChosen = BUILTIN_THEME_ID) {
  const dir = join(root, 'themes')
  const tweaksDir = join(root, 'theme-tweaks')
  const sourcesFile = join(root, 'theme-sources.json')
  const pluginFile = join(root, 'plugin-themes.json')
  let chosen = initialChosen
  let changedCalls = 0
  const store = new ThemeStore(
    await readThemeFolder(dir),
    await readThemeSources(sourcesFile),
    await readPluginThemes(pluginFile),
    chosen,
    {
      dir,
      tweaksDir,
      initialTweaks: await readThemeTweaksFolder(tweaksDir),
      sourcesFile,
      pluginFile,
      select: (id) => {
        chosen = id
        store.choose(id)
      },
      changed: () => {
        changedCalls += 1
      },
    },
  )
  return {
    dir,
    tweaksDir,
    sourcesFile,
    pluginFile,
    store,
    getChosen: () => chosen,
    getChangedCalls: () => changedCalls,
  }
}

const SAMPLE_THEME_A: Theme = {
  format: 2,
  name: 'Aurora Glass',
  version: '1.0.0',
  light: { colors: { 'bg-app': '#f8fbff', 'text-primary': '#0e1726' } },
  dark: { colors: { 'bg-app': '#0e1726', 'text-primary': '#eaf2ff' } },
}

const SAMPLE_THEME_B: Theme = {
  format: 2,
  name: 'Paper Notes',
  version: '1.0.0',
  light: { colors: { 'bg-app': '#fcf9f2', 'text-primary': '#1e1b18' } },
  dark: { colors: { 'bg-app': '#1b1917', 'text-primary': '#f4efe6' } },
}

describe('ThemeStore per-theme tweaks', () => {
  it('isolates tweaks per theme, preserves them across updates and switches, and clears in one step', async () => {
    const root = makeTempDir()
    const env = await createStoreEnv(root)

    // Install two themes.
    const addA = await env.store.add(
      'aurora.json',
      checkThemeText(serializeThemeManifest(SAMPLE_THEME_A), 'aurora.json'),
    )
    expect(addA.status).toBe('installed')
    const addB = await env.store.add(
      'paper.json',
      checkThemeText(serializeThemeManifest(SAMPLE_THEME_B), 'paper.json'),
    )
    expect(addB.status).toBe('installed')

    const originalAOnDisk = readFileSync(join(env.dir, 'aurora-glass.json'), 'utf8')

    // Switch to Aurora Glass and tweak it.
    env.store.choose('aurora-glass')
    const saved = await env.store.setTweak('aurora-glass', {
      tweak: {
        version: 1,
        dark: { colors: { 'bg-app': '#111a2b' }, tokens: { radius: 14 } },
      },
      cssText: '.ks-thread { border-radius: 14px; }\n',
    })
    expect(saved.ok).toBe(true)

    // Base theme file is never mutated.
    expect(readFileSync(join(env.dir, 'aurora-glass.json'), 'utf8')).toBe(originalAOnDisk)
    expect(env.store.chosenTheme()?.dark?.colors['bg-app']).toBe('#111a2b')
    expect(env.store.chosenTheme()?.dark?.tokens?.['radius']).toBe(14)
    expect(await env.store.readPackageCss('aurora-glass')).toContain('border-radius: 14px')

    // Switching to Paper Notes does NOT carry Aurora Glass tweaks over.
    env.store.choose('paper-notes')
    expect(env.store.chosenTheme()?.dark?.colors['bg-app']).toBe('#1b1917')
    expect(env.store.chosenTheme()?.dark?.tokens?.['radius']).toBeUndefined()

    // Switching back to Aurora Glass restores its tweaks.
    env.store.choose('aurora-glass')
    expect(env.store.chosenTheme()?.dark?.colors['bg-app']).toBe('#111a2b')

    // Updating Aurora Glass from a newer file preserves user tweaks.
    const updatedA: Theme = {
      ...SAMPLE_THEME_A,
      version: '1.1.0',
      dark: { colors: { 'bg-app': '#0d1522', 'text-primary': '#ffffff' } },
    }
    const conflict = await env.store.add(
      'aurora-v11.json',
      checkThemeText(serializeThemeManifest(updatedA), 'aurora-v11.json'),
    )
    expect(conflict.status).toBe('conflict')
    if (conflict.status !== 'conflict') return
    const replaced = await env.store.replace(conflict.token)
    expect(replaced.status).toBe('installed')
    // User tweak still overrides bg-app while new text-primary from v1.1.0 shines through.
    expect(env.store.chosenTheme()?.dark?.colors['bg-app']).toBe('#111a2b')
    expect(env.store.chosenTheme()?.dark?.colors['text-primary']).toBe('#ffffff')

    // Clear tweaks drops manifest, CSS, and tweak assets in one step.
    const cleared = await env.store.clearTweak('aurora-glass')
    expect(cleared.tweaks?.['aurora-glass']).toBeUndefined()
    expect(env.store.chosenTheme()?.dark?.colors['bg-app']).toBe('#0d1522')
    expect(await env.store.readPackageCss('aurora-glass')).toBeNull()
  })

  it('rejects invalid CSS and unsafe assets without mutating stored tweaks', async () => {
    const root = makeTempDir()
    const env = await createStoreEnv(root, BUILTIN_THEME_ID)

    const valid = await env.store.setTweak(BUILTIN_THEME_ID, {
      tweak: { version: 1, light: { colors: { 'bg-app': '#f5f5f5' } } },
      cssText: '.good { opacity: 0.9; }\n',
    })
    expect(valid.ok).toBe(true)

    // Invalid CSS (@import) rejected with line number and leaves stored tweak untouched.
    const badCss = await env.store.setTweak(BUILTIN_THEME_ID, {
      tweak: { version: 1, light: { colors: { 'bg-app': '#000000' } } },
      cssText: '/* line 1 */\n@import "https://evil.test/x.css";\n',
    })
    expect(badCss).toEqual({
      ok: false,
      error: { code: 'css-import', file: 'theme.css', line: 2 },
    })
    expect(env.store.chosenTheme()?.light?.colors['bg-app']).toBe('#f5f5f5')
    expect(await env.store.readTweakCss(BUILTIN_THEME_ID)).toContain('.good')

    // Unsafe SVG asset rejected without persisting.
    const badSvg = await env.store.addTweakAssetBytes(
      BUILTIN_THEME_ID,
      'icon',
      'evil.svg',
      UNSAFE_SVG,
    )
    expect(badSvg.status).toBe('failed')
    if (badSvg.status === 'failed') expect(badSvg.error.code).toBe('unsafe-svg')

    // Wrong magic bytes PNG rejected.
    const badPng = await env.store.addTweakAssetBytes(
      BUILTIN_THEME_ID,
      'background',
      'fake.png',
      Buffer.from('not-a-png'),
    )
    expect(badPng.status).toBe('failed')
    if (badPng.status === 'failed') expect(badPng.error.code).toBe('invalid-asset')
  })

  it('serves built-in kettu tweak assets on kettu-theme: only when active and not in safe mode', async () => {
    const root = makeTempDir()
    const env = await createStoreEnv(root, BUILTIN_THEME_ID)

    const added = await env.store.addTweakAssetBytes(
      BUILTIN_THEME_ID,
      'background',
      'wall.png',
      PNG_BYTES,
    )
    expect(added.status).toBe('added')
    if (added.status !== 'added') return

    const saved = await env.store.setTweak(BUILTIN_THEME_ID, {
      tweak: {
        version: 1,
        dark: {
          backgrounds: {
            window: { src: added.asset, overlay: '#0e1726', overlayOpacity: 0.85 },
          },
        },
      },
    })
    expect(saved.ok).toBe(true)

    const source = {
      allowedThemeIds: () =>
        collectAllowedThemeIds(
          env.store.chosenId(),
          readThemeMix({}),
          env.store.installedIds(),
          env.store.isSafeMode(),
          env.store.tweakedIds(),
        ),
      isPreviewAsset: (id: string, asset: string) => env.store.isPreviewAsset(id, asset),
      resolveAssetPath: (id: string, asset: string) => env.store.resolvePackageAssetPath(id, asset),
    }

    const ok = await respondThemeAsset(
      new Request(`kettu-theme://kettu/${added.asset}?v=1`),
      source,
    )
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('image/png')

    // Non-tweak paths on built-in kettu are always blocked.
    const blocked = await respondThemeAsset(
      new Request('kettu-theme://kettu/assets/not-a-tweak.png'),
      source,
    )
    expect(blocked.status).toBe(404)

    // Safe mode blocks all tweak assets immediately.
    env.store.setSafeMode({ active: true, reason: 'shortcut' })
    const inSafe = await respondThemeAsset(
      new Request(`kettu-theme://kettu/${added.asset}?v=1`),
      source,
    )
    expect(inSafe.status).toBe(404)
  })

  it('exports tweaked built-in kettu as a validated format 2 zip that re-imports cleanly', async () => {
    const root = makeTempDir()
    const env = await createStoreEnv(root, BUILTIN_THEME_ID)

    const bgRes = await env.store.addTweakAssetBytes(
      BUILTIN_THEME_ID,
      'background',
      'backdrop.png',
      PNG_BYTES,
    )
    const soundRes = await env.store.addTweakAssetBytes(
      BUILTIN_THEME_ID,
      'sound',
      'done.wav',
      WAV_BYTES,
    )
    const iconRes = await env.store.addTweakAssetBytes(
      BUILTIN_THEME_ID,
      'icon',
      'send.svg',
      SAFE_SVG,
    )
    expect(bgRes.status).toBe('added')
    expect(soundRes.status).toBe('added')
    expect(iconRes.status).toBe('added')
    if (bgRes.status !== 'added' || soundRes.status !== 'added' || iconRes.status !== 'added') {
      return
    }

    const saved = await env.store.setTweak(BUILTIN_THEME_ID, {
      tweak: {
        version: 1,
        sounds: { turnEnded: soundRes.asset },
        dark: {
          colors: { 'bg-app': '#10141c', 'text-primary': '#eef4ff' },
          tokens: { radius: 12, 'terminal-cursor-style': 'underline' },
          backgrounds: {
            window: { src: bgRes.asset, fit: 'cover', overlay: '#10141c', overlayOpacity: 0.85 },
          },
          icons: { ui: { send: iconRes.asset } },
        },
      },
      cssText: `.ks-thread { border-radius: 12px; }\n`,
    })
    expect(saved.ok).toBe(true)

    const built = await env.store.buildMergedPackage(BUILTIN_THEME_ID, {
      name: 'Midnight Kettu',
      author: 'Community',
      version: '1.0.0',
      license: 'MIT',
      description: 'Exported from tweaked built-in Kettu',
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return

    const zipBytes = await zipThemePackageFiles(built.pkg.files)
    const roundTrip = await checkThemeZipBytes(zipBytes)
    expect(roundTrip.ok).toBe(true)
    if (!roundTrip.ok) return
    expect(roundTrip.theme.format).toBe(2)
    expect(roundTrip.theme.name).toBe('Midnight Kettu')
    expect(roundTrip.hasCss).toBe(true)
    expect(roundTrip.assets).toEqual(
      expect.arrayContaining([bgRes.asset, soundRes.asset, iconRes.asset]),
    )
  })

  it('keeps the components, layout and wanted version of a pack through export and its zip', async () => {
    const env = await createStoreEnv(makeTempDir(), BUILTIN_THEME_ID)
    const layout = { 'sidebar.pages': { hide: ['usage'] } }
    const files = {
      'theme.json': JSON.stringify({
        kettuTheme: 2,
        name: 'Dials',
        layout,
        minKettuVersion: '0.1.1',
      }),
      'components/composer.foot.html': '<b k-action="usage">{context.used | tokens}</b>',
      'components/composer.foot.css': 'b { background: url("assets/dot.svg") }',
      'assets/dot.svg': SAFE_SVG,
    }
    for (const [file, data] of Object.entries(files)) {
      const at = join(env.dir, 'dials', file)
      await mkdir(dirname(at), { recursive: true })
      await writeFile(at, data)
    }
    await env.store.refresh()
    const built = await env.store.buildMergedPackage('dials', {
      name: 'Dials',
      author: 'Demo',
      version: '1.0.0',
    })
    if (!built.ok) throw new Error(JSON.stringify(built.error))
    const read = await checkThemeZipBytes(await zipThemePackageFiles(built.pkg.files))
    if (!read.ok) throw new Error(JSON.stringify(read.error))
    expect(read.theme).toMatchObject({ layout, minKettuVersion: '0.1.1' })
    expect([read.theme.light, read.theme.dark]).toEqual([undefined, undefined])
    expect(read).toMatchObject({
      components: ['composer.foot'],
      componentProblems: [],
      assets: ['assets/dot.svg'],
    })
  })

  it('gives the components that pass the check and leaves out only those that do not', async () => {
    const env = await createStoreEnv(makeTempDir(), BUILTIN_THEME_ID)
    const files: Record<string, string | Buffer> = {
      'theme.json': JSON.stringify({ kettuTheme: 2, name: 'Dials' }),
      'assets/dot.svg': SAFE_SVG,
      'components/composer.foot.html': '<b>a</b><img src="assets/dot.svg">',
      'components/composer.foot.css': 'b { background: url("assets/dot.svg") }',
      'components/composer.send.html': '<b>a</b>',
      'components/composer.send.css': 'b { color: red } } i { color: blue }',
      'components/composer.queue.html': '<b>a</b>',
      'components/composer.queue.css': Buffer.from([0x62, 0xff, 0xfe]),
      'components/composer.notice.html': '<b>a</b>',
      'components/composer.notice.css': '@property --bg-app { syntax: "*"; inherits: false }',
      'components/ui.badge.html': '<b>a</b>',
    }
    for (const [file, data] of Object.entries(files)) {
      const at = join(env.dir, 'dials', file)
      await mkdir(dirname(at), { recursive: true })
      await writeFile(at, data)
    }
    await env.store.refresh()
    const read = await env.store.readComponents('dials')
    expect(read.map(({ id }) => id).sort()).toEqual(['composer.foot', 'ui.badge'])
  })

  it('still gives an installed theme’s components that a later check has notes on', async () => {
    const env = await createStoreEnv(makeTempDir(), BUILTIN_THEME_ID)
    const files: Record<string, string | Buffer> = {
      'theme.json': JSON.stringify({ kettuTheme: 2, name: 'Dials' }),
      'assets/dot.svg': SAFE_SVG,
      'components/composer.foot.html': '<k-each of="limits" class="row">{item.label}</k-each>',
      'components/composer.send.html': '<b>a</b>',
      'components/composer.send.css': 'b { filter: url("assets/dot.svg#gone") }',
      'components/ui.badge.html': '<b>a</b>',
      'components/ui.badge.css': '@keyframes ease {} b { animation: ease 1s ease }',
    }
    for (const [file, data] of Object.entries(files)) {
      const at = join(env.dir, 'dials', file)
      await mkdir(dirname(at), { recursive: true })
      await writeFile(at, data)
    }
    await env.store.refresh()
    const installed = env.store.state().installed.find(({ id }) => id === 'dials')!
    expect(installed.componentProblems).toBeUndefined()
    expect(installed.componentNotes?.map(({ code }) => code).sort()).toEqual([
      'css-url',
      'each-attribute',
      'keyframes-keyword',
    ])
    const ids = ['composer.foot', 'composer.send', 'ui.badge']
    expect([...workingComponents(installed)].sort()).toEqual(ids)
    expect((await env.store.readComponents('dials')).map(({ id }) => id).sort()).toEqual(ids)
  })

  it('coalesces concurrent setTweak bursts while preserving validation errors, CSS inheritance, and FIFO barriers', async () => {
    const root = makeTempDir()
    const env = await createStoreEnv(root, BUILTIN_THEME_ID)
    const beforeBurst = env.getChangedCalls()

    // Burst of 10 concurrent writes for the same theme should collapse into one disk write/publish.
    const colors = [
      '#004400',
      '#115511',
      '#226622',
      '#448844',
      '#66aa66',
      '#88cc88',
      '#aadbaa',
      '#cceecc',
      '#eef7ee',
      '#ffffff',
    ]
    const burstResults = await Promise.all(
      colors.map((bg) =>
        env.store.setTweak(BUILTIN_THEME_ID, {
          tweak: { version: 1, light: { colors: { 'bg-app': bg } } },
        }),
      ),
    )
    expect(burstResults.every((r) => r.ok)).toBe(true)
    expect(env.getChangedCalls() - beforeBurst).toBe(1)
    expect(env.store.chosenTheme()?.light?.colors['bg-app']).toBe('#ffffff')

    // Interleaved valid CSS, invalid CSS, and valid color tweak (cssText omitted): invalid call
    // rejects with exact error while valid calls inherit the earlier valid CSS and persist once.
    const beforeMixed = env.getChangedCalls()
    const [validCssRes, badCssRes, followUpRes] = await Promise.all([
      env.store.setTweak(BUILTIN_THEME_ID, {
        tweak: { version: 1, light: { colors: { 'bg-app': '#f0f4f8' } } },
        cssText: '.coalesced { opacity: 0.95; }\n',
      }),
      env.store.setTweak(BUILTIN_THEME_ID, {
        tweak: { version: 1, light: { colors: { 'bg-app': '#000000' } } },
        cssText: '@import "https://evil.test/x.css";\n',
      }),
      env.store.setTweak(BUILTIN_THEME_ID, {
        tweak: { version: 1, light: { colors: { 'bg-app': '#fafafa' } } },
      }),
    ])
    expect(validCssRes.ok).toBe(true)
    expect(badCssRes).toEqual({
      ok: false,
      error: { code: 'css-import', file: 'theme.css', line: 1 },
    })
    expect(followUpRes.ok).toBe(true)
    expect(env.getChangedCalls() - beforeMixed).toBe(1)
    expect(env.store.chosenTheme()?.light?.colors['bg-app']).toBe('#fafafa')
    expect(await env.store.readTweakCss(BUILTIN_THEME_ID)).toContain('.coalesced')

    // clearTweak acts as a FIFO barrier so a tweak queued after clearTweak never merges before it.
    const [preClear, , postClear] = await Promise.all([
      env.store.setTweak(BUILTIN_THEME_ID, {
        tweak: { version: 1, light: { colors: { 'bg-app': '#123456' } } },
      }),
      env.store.clearTweak(BUILTIN_THEME_ID),
      env.store.setTweak(BUILTIN_THEME_ID, {
        tweak: { version: 1, light: { colors: { 'bg-app': '#abcdef' } } },
      }),
    ])
    expect(preClear.ok).toBe(true)
    expect(postClear.ok).toBe(true)
    expect(env.store.chosenTheme()?.light?.colors['bg-app']).toBe('#abcdef')
    // CSS from before clearTweak was wiped by the barrier and not resurrected by postClear.
    expect(await env.store.readTweakCss(BUILTIN_THEME_ID)).toBe('')
  })
})

describe('per-theme tweaks config sync', () => {
  it('syncs per-theme tweaks (with assets and CSS) and tweak clears between two devices', async () => {
    const dirA = makeTempDir()
    const dirB = makeTempDir()

    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)
    const envA = await createStoreEnv(dirA, BUILTIN_THEME_ID)
    const envB = await createStoreEnv(dirB, BUILTIN_THEME_ID)

    const adapterA = new DesktopLocalSyncAdapter({
      userDataPath: dirA,
      settings: settingsA,
      themes: envA.store,
    })
    const adapterB = new DesktopLocalSyncAdapter({
      userDataPath: dirB,
      settings: settingsB,
      themes: envB.store,
    })

    // Add a tweak asset + color tweak + custom CSS on built-in kettu on Device A.
    const added = await envA.store.addTweakAssetBytes(
      BUILTIN_THEME_ID,
      'background',
      'bg.png',
      PNG_BYTES,
    )
    expect(added.status).toBe('added')
    if (added.status !== 'added') return
    const saved = await envA.store.setTweak(BUILTIN_THEME_ID, {
      tweak: {
        version: 1,
        dark: {
          colors: { 'bg-app': '#121826' },
          backgrounds: {
            window: { src: added.asset, overlay: '#121826', overlayOpacity: 0.88 },
          },
        },
      },
      cssText: '.synced-rule { opacity: 0.96; }\n',
    })
    expect(saved.ok).toBe(true)

    const localA = await adapterA.readLocalInput()
    const exportedA = exportPortableWorkspace(localA)
    const tweakKey = `${THEME_TWEAK_SYNC_PREFIX}${BUILTIN_THEME_ID}`
    expect(exportedA.themes[tweakKey]).toBeDefined()

    // Apply Device A's exported themes domain to Device B.
    await adapterB.applyRemoteChanges({
      settings: {},
      upserts: [
        {
          domain: 'themes',
          itemId: tweakKey,
          value: exportedA.themes[tweakKey]!,
        },
      ],
      deletes: [],
    })

    expect(envB.store.chosenTheme()?.dark?.colors['bg-app']).toBe('#121826')
    expect(envB.store.chosenTheme()?.dark?.backgrounds?.window?.src).toBe(added.asset)
    expect(await envB.store.readTweakCss(BUILTIN_THEME_ID)).toContain('.synced-rule')
    expect(await envB.store.resolvePackageAssetPath(BUILTIN_THEME_ID, added.asset)).not.toBeNull()

    // Deleting the tweak record clears tweaks on Device B cleanly.
    await adapterB.applyRemoteChanges({
      settings: {},
      upserts: [],
      deletes: [{ domain: 'themes', itemId: tweakKey }],
    })
    expect(envB.store.state().tweaks).toBeUndefined()
    expect(envB.store.chosenTheme()).toBeNull()
  })

  it('handles sync size bounds gracefully by stripping oversized tweak assets while keeping token tweaks', () => {
    const warnings: string[] = []
    const largePng = Buffer.alloc(4096)
    PNG_BYTES.copy(largePng, 0)
    const sanitized = sanitizeThemeTweakItem(
      {
        themeId: BUILTIN_THEME_ID,
        tweak: {
          version: 1,
          dark: {
            colors: { 'bg-app': '#10141c' },
            backgrounds: {
              window: { src: 'assets/tweaks/large.png', overlay: '#10141c', overlayOpacity: 0.85 },
            },
          },
        },
        assets: [{ path: 'assets/tweaks/large.png', dataBase64: largePng.toString('base64') }],
      },
      { maxBytes: 1024, warnings },
    )
    expect(sanitized).not.toBeNull()
    expect(sanitized?.tweak.dark?.colors?.['bg-app']).toBe('#10141c')
    expect(sanitized?.tweak.dark?.backgrounds).toBeUndefined()
    expect(sanitized?.assets).toBeUndefined()
    expect(warnings.some((w) => w.includes('large.png'))).toBe(true)
  })
})
