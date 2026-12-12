import { describe, expect, it } from 'vitest'
import { collectAllowedThemeIds, readThemeMix, resolveMixOwner } from './theme-mix'
import { validateThemePackage } from './theme-package'
import { parseThemeAssetUrl, themeAssetUrl } from './theme-protocol'
import {
  buildMergedThemePackage,
  computeDarkenOverlayFixes,
  emptyThemeTweak,
  isEmptyThemeTweak,
  mergeThemeWithTweak,
  validateThemeTweak,
  type ThemeTweak,
} from './theme-tweaks'
import { BUILTIN_THEME_ID, contrastIssues, themePinnedMode, type Theme } from './themes'

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
])
const WAV_BYTES = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
])
const WOFF2_BYTES = (() => {
  const buf = new Uint8Array(48)
  buf.set([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00])
  return buf
})()
const SAFE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#000"/></svg>',
)

const BASE_COLORS: Record<'light' | 'dark', Record<string, string>> = {
  light: {
    'bg-app': '#ffffff',
    'bg-sidebar': '#f4f4f5',
    'bg-surface': '#ffffff',
    'bg-subtle': '#f4f4f5',
    'bg-hover': '#e4e4e7',
    'bg-selected': '#e4e4e7',
    'bg-code-inline': '#f4f4f5',
    'bg-code-block': '#f4f4f5',
    'text-primary': '#111111',
    'text-secondary': '#3f3f46',
    'text-tertiary': '#52525b',
    'text-placeholder': '#52525b',
    'text-disabled': '#52525b',
    'icon-default': '#3f3f46',
    'border-default': '#d4d4d8',
    'border-subtle': '#e4e4e7',
    'border-strong': '#a1a1aa',
    'primary-from': '#111111',
    'primary-to': '#222222',
    'primary-foreground': '#ffffff',
    'control-on': '#0f5cc0',
    'switch-on': '#0f5cc0',
    'switch-thumb': '#ffffff',
    link: '#0f5cc0',
    'link-hover': '#0a418a',
    danger: '#b42318',
    success: '#0e6f46',
    warning: '#9a4a00',
    info: '#0f5cc0',
    attention: '#0f5cc0',
    'code-inline': '#111111',
    'code-success': '#0e6f46',
    'code-danger': '#b42318',
    'syntax-keyword': '#0f5cc0',
    'syntax-string': '#0e6f46',
    'syntax-number': '#9a4a00',
    'syntax-function': '#0f5cc0',
    'syntax-type': '#0f5cc0',
    'syntax-comment': '#52525b',
  },
  dark: {
    'bg-app': '#0f1117',
    'bg-sidebar': '#090b10',
    'bg-surface': '#161a23',
    'bg-subtle': '#141821',
    'bg-hover': '#1f2533',
    'bg-selected': '#273042',
    'bg-code-inline': '#1a202c',
    'bg-code-block': '#0c0f14',
    'text-primary': '#f4f7fb',
    'text-secondary': '#c2ccdb',
    'text-tertiary': '#9da9bc',
    'text-placeholder': '#9da9bc',
    'text-disabled': '#9da9bc',
    'icon-default': '#b0bccd',
    'border-default': '#2d3748',
    'border-subtle': '#1f2735',
    'border-strong': '#4a5568',
    'primary-from': '#63b3ed',
    'primary-to': '#4299e1',
    'primary-foreground': '#09101a',
    'control-on': '#63b3ed',
    'switch-on': '#63b3ed',
    'switch-thumb': '#09101a',
    link: '#7ec8ff',
    'link-hover': '#a8dcff',
    danger: '#ff8a8a',
    success: '#68d391',
    warning: '#f6c25b',
    info: '#7ec8ff',
    attention: '#7ec8ff',
    'code-inline': '#f4f7fb',
    'code-success': '#68d391',
    'code-danger': '#ff8a8a',
    'syntax-keyword': '#7ec8ff',
    'syntax-string': '#68d391',
    'syntax-number': '#f6c25b',
    'syntax-function': '#7ec8ff',
    'syntax-type': '#7ec8ff',
    'syntax-comment': '#9da9bc',
  },
}

describe('theme-tweaks validation', () => {
  it('validates colors, gradients, clamped tokens, fonts, backgrounds, and CSS with package rules', () => {
    const assets = new Map([
      ['assets/tweaks/bg.png', 'image' as const],
      ['assets/tweaks/font.woff2', 'font' as const],
      ['assets/tweaks/chime.wav', 'audio' as const],
      ['assets/tweaks/icon.svg', 'svg' as const],
      ['assets/tweaks/code.json', 'code' as const],
    ])
    const tweak: ThemeTweak = {
      version: 1,
      fonts: {
        ui: 'My Sans',
        faces: [{ family: 'My Sans', src: 'assets/tweaks/font.woff2', weight: '400 700' }],
      },
      sounds: { turnEnded: 'assets/tweaks/chime.wav' },
      light: {
        colors: {
          'bg-app': 'linear-gradient(180deg, #ffffff, #f2f4f8)',
          'text-primary': '#111111',
        },
        tokens: { radius: 999, 'terminal-cursor-style': 'block' },
        backgrounds: {
          thread: {
            src: 'assets/tweaks/bg.png',
            fit: 'cover',
            blur: 999,
            overlay: '#ffffff',
            overlayOpacity: 0.9,
          },
        },
        icons: { ui: { send: 'assets/tweaks/icon.svg' } },
        code: 'assets/tweaks/code.json',
      },
    }
    const result = validateThemeTweak(tweak, {
      availableAssets: assets,
      cssText: '.panel { background-image: url("assets/tweaks/bg.png"); }\n',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.tweak.light?.tokens?.['radius']).toBe(24)
    expect(result.tweak.light?.tokens?.['terminal-cursor-style']).toBe('block')
    expect(result.tweak.light?.backgrounds?.thread?.blur).toBe(64)
    expect(result.cssAssets).toEqual(['assets/tweaks/bg.png'])
  })

  it('rejects invalid CSS (@import, external URL, content text) with exact file and line', () => {
    const assets = new Map<string, 'image'>()
    const badImport = validateThemeTweak(emptyThemeTweak(), {
      availableAssets: assets,
      cssText: '/* ok */\n@import "https://evil.test/a.css";\n',
    })
    expect(badImport).toEqual({
      ok: false,
      error: { code: 'css-import', file: 'theme.css', line: 2 },
    })

    const badContent = validateThemeTweak(emptyThemeTweak(), {
      availableAssets: assets,
      cssText: '.btn::after {\n  content: "Allow";\n}\n',
    })
    expect(badContent).toEqual({
      ok: false,
      error: { code: 'css-content', file: 'theme.css', line: 2 },
    })

    const badUrl = validateThemeTweak(emptyThemeTweak(), {
      availableAssets: assets,
      cssText: '.bg { background: url("https://evil.test/leak.png"); }\n',
    })
    expect(badUrl).toEqual({
      ok: false,
      error: { code: 'css-url', file: 'theme.css', line: 1 },
    })
  })

  it('rejects missing assets, wrong asset kinds, and non-background gradients', () => {
    const missing = validateThemeTweak(
      {
        version: 1,
        sounds: { approval: 'assets/tweaks/missing.wav' },
      },
      { availableAssets: new Map() },
    )
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.error.code).toBe('missing-asset')
      expect(missing.error.file).toBe('tweak.json')
    }

    const badGradient = validateThemeTweak(
      {
        version: 1,
        dark: { colors: { 'text-primary': 'linear-gradient(90deg, #fff, #000)' } },
      },
      { availableAssets: new Map() },
    )
    expect(badGradient.ok).toBe(false)
    if (!badGradient.ok) expect(badGradient.error.code).toBe('invalid-color')
  })
})

describe('theme-tweaks merging', () => {
  it('keeps built-in kettu dual-mode when only one mode is tweaked', () => {
    const merged = mergeThemeWithTweak(null, {
      version: 1,
      light: { colors: { 'bg-app': '#fafafa' } },
    })
    expect(merged).not.toBeNull()
    expect(themePinnedMode(merged)).toBeNull()
    expect(merged?.light?.colors['bg-app']).toBe('#fafafa')
    expect(merged?.dark).toEqual({ colors: {} })
  })

  it('preserves single-mode themes and supports clearing base slots with null tombstones', () => {
    const darkOnlyBase: Theme = {
      format: 2,
      name: 'Dark Only',
      sounds: { turnEnded: 'assets/base.wav', approval: 'assets/approve.wav' },
      dark: {
        code: 'tokyo-night',
        colors: { 'bg-app': '#0b0e14', 'text-primary': '#eef2ff' },
        backgrounds: {
          window: { src: 'assets/base.svg', overlay: '#0b0e14', overlayOpacity: 0.5 },
          thread: { src: 'assets/base.svg', overlay: '#0b0e14', overlayOpacity: 0.7 },
        },
      },
    }
    const merged = mergeThemeWithTweak(darkOnlyBase, {
      version: 1,
      sounds: { turnEnded: null },
      light: { colors: { 'bg-app': '#ffffff' } },
      dark: {
        code: null,
        backgrounds: {
          window: { overlayOpacity: 0.9 },
          thread: null,
        },
      },
    })
    expect(themePinnedMode(merged)).toBe('dark')
    expect(merged?.light).toBeUndefined()
    expect(merged?.dark?.code).toBeUndefined()
    expect(merged?.dark?.backgrounds?.window).toEqual({
      src: 'assets/base.svg',
      overlay: '#0b0e14',
      overlayOpacity: 0.9,
    })
    expect(merged?.dark?.backgrounds?.thread).toBeUndefined()
    expect(merged?.sounds).toEqual({ approval: 'assets/approve.wav' })
    // Base theme object was never mutated.
    expect(darkOnlyBase.dark?.backgrounds?.thread?.src).toBe('assets/base.svg')
    expect(darkOnlyBase.sounds?.turnEnded).toBe('assets/base.wav')
  })

  it('detects empty tweaks cleanly', () => {
    expect(isEmptyThemeTweak(emptyThemeTweak())).toBe(true)
    expect(isEmptyThemeTweak({ version: 1, light: { colors: {} } })).toBe(true)
    expect(isEmptyThemeTweak({ version: 1, light: { colors: { 'bg-app': '#fff' } } })).toBe(false)
  })
})

describe('computeDarkenOverlayFixes', () => {
  it('computes a passing overlay opacity for both dark and light backgrounds with low contrast', () => {
    const darkBgs = {
      thread: {
        src: 'assets/tweaks/photo.png',
        overlay: '#0f1117',
        overlayOpacity: 0.2,
      },
    }
    const beforeDark = contrastIssues(BASE_COLORS, { backgrounds: { dark: darkBgs } }).filter(
      (i) => i.mode === 'dark',
    )
    expect(beforeDark.length).toBeGreaterThan(0)

    const darkFixes = computeDarkenOverlayFixes(BASE_COLORS, 'dark', darkBgs)
    expect(darkFixes).toHaveLength(1)
    expect(darkFixes[0]!.region).toBe('thread')
    expect(darkFixes[0]!.overlayOpacity).toBeGreaterThan(0.2)
    expect(darkFixes[0]!.overlayOpacity).toBeLessThanOrEqual(1)

    const afterDark = contrastIssues(BASE_COLORS, {
      backgrounds: {
        dark: {
          thread: {
            ...darkBgs.thread,
            overlay: darkFixes[0]!.overlay,
            overlayOpacity: darkFixes[0]!.overlayOpacity,
          },
        },
      },
    }).filter((i) => i.mode === 'dark')
    expect(afterDark).toHaveLength(0)

    // Light mode background with no overlay yet: picks a solid surface overlay and passing opacity.
    const lightBgs = {
      sidebar: { src: 'assets/tweaks/photo.png' },
    }
    const lightFixes = computeDarkenOverlayFixes(BASE_COLORS, 'light', lightBgs)
    expect(lightFixes).toHaveLength(1)
    const afterLight = contrastIssues(BASE_COLORS, {
      backgrounds: {
        light: {
          sidebar: {
            ...lightBgs.sidebar,
            overlay: lightFixes[0]!.overlay,
            overlayOpacity: lightFixes[0]!.overlayOpacity,
          },
        },
      },
    }).filter((i) => i.mode === 'light')
    expect(afterLight).toHaveLength(0)
  })
})

describe('buildMergedThemePackage (Save as theme)', () => {
  it('exports built-in kettu + tweaks as a valid format 2 package', () => {
    const built = buildMergedThemePackage({
      baseTheme: null,
      tweak: {
        version: 1,
        fonts: {
          ui: 'Tweak Sans',
          faces: [{ family: 'Tweak Sans', src: 'assets/tweaks/sans.woff2' }],
        },
        sounds: { turnEnded: 'assets/tweaks/chime.wav' },
        dark: {
          colors: { 'bg-app': '#10141c', 'text-primary': '#f0f5ff' },
          tokens: { radius: 10, 'terminal-cursor-style': 'block' },
          backgrounds: {
            window: { src: 'assets/tweaks/bg.png', overlay: '#10141c', overlayOpacity: 0.85 },
          },
        },
      },
      tweakCss:
        '.ks-thread { border-radius: 10px; background-image: url("assets/tweaks/bg.png"); }',
      tweakAssets: new Map<string, Uint8Array>([
        ['assets/tweaks/sans.woff2', WOFF2_BYTES],
        ['assets/tweaks/chime.wav', WAV_BYTES],
        ['assets/tweaks/bg.png', PNG_BYTES],
        ['assets/tweaks/unused.svg', SAFE_SVG],
      ]),
      metadata: {
        name: 'Ocean Slate',
        author: 'Tester',
        version: '1.0.0',
        license: 'MIT',
        description: 'Tweaked from built-in Kettu',
      },
    })

    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.pkg.format).toBe(2)
    expect(built.pkg.theme.name).toBe('Ocean Slate')
    expect(built.pkg.assets.has('assets/tweaks/bg.png')).toBe(true)
    expect(built.pkg.assets.has('assets/tweaks/sans.woff2')).toBe(true)
    expect(built.pkg.assets.has('assets/tweaks/chime.wav')).toBe(true)
    // Unreferenced tweak assets are omitted cleanly from exported packages.
    expect(built.pkg.assets.has('assets/tweaks/unused.svg')).toBe(false)
    expect(validateThemePackage(built.pkg.files).ok).toBe(true)
  })

  it('merges base theme + base CSS + tweak CSS + base and tweak assets and rejects reserved name', () => {
    const baseTheme: Theme = {
      format: 2,
      name: 'Base Glass',
      light: {
        colors: { 'bg-app': '#f7faff', 'text-primary': '#0f1e36' },
        backgrounds: {
          window: { src: 'assets/base-bg.svg', overlay: '#f7faff', overlayOpacity: 0.8 },
        },
      },
      dark: {
        colors: { 'bg-app': '#0e1726', 'text-primary': '#eaf2ff' },
      },
    }
    const reserved = buildMergedThemePackage({
      baseTheme,
      metadata: { name: 'Kettu' },
    })
    expect(reserved.ok).toBe(false)
    if (!reserved.ok) expect(reserved.error.code).toBe('reserved-name')

    const built = buildMergedThemePackage({
      baseTheme,
      baseCss: '.base-rule { opacity: 0.95; }',
      baseAssets: new Map([['assets/base-bg.svg', SAFE_SVG]]),
      tweak: {
        version: 1,
        dark: {
          colors: { 'bg-app': '#0a101d' },
          icons: { ui: { send: 'assets/tweaks/send.svg' } },
        },
      },
      tweakCss: '.tweak-rule { border-radius: 8px; }',
      tweakAssets: new Map([['assets/tweaks/send.svg', SAFE_SVG]]),
      metadata: { name: 'Glass Remix', version: '2.1.0' },
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.pkg.cssText).toContain('.base-rule')
    expect(built.pkg.cssText).toContain('.tweak-rule')
    expect(built.pkg.assets.has('assets/base-bg.svg')).toBe(true)
    expect(built.pkg.assets.has('assets/tweaks/send.svg')).toBe(true)
    expect(built.pkg.theme.dark?.colors['bg-app']).toBe('#0a101d')
  })
})

describe('tweak asset protocol and mix allowlist', () => {
  it('allows built-in kettu URLs strictly under assets/tweaks/ and respects safe mode', () => {
    expect(themeAssetUrl(BUILTIN_THEME_ID, 'assets/aura.svg', 1)).toBeNull()
    const tweakUrl = themeAssetUrl(BUILTIN_THEME_ID, 'assets/tweaks/bg.png', 2)
    expect(tweakUrl).toBe('kettu-theme://kettu/assets/tweaks/bg.png?v=2')
    expect(parseThemeAssetUrl(tweakUrl!)).toEqual({
      themeId: BUILTIN_THEME_ID,
      assetPath: 'assets/tweaks/bg.png',
      mimeType: 'image/png',
    })

    const mix = readThemeMix({})
    const allowedWithTweaks = collectAllowedThemeIds(
      BUILTIN_THEME_ID,
      mix,
      ['frosted-glass'],
      false,
      [BUILTIN_THEME_ID],
    )
    expect(allowedWithTweaks.has(BUILTIN_THEME_ID)).toBe(true)

    const allowedOtherTheme = collectAllowedThemeIds(
      'frosted-glass',
      mix,
      ['frosted-glass'],
      false,
      [BUILTIN_THEME_ID],
    )
    expect(allowedOtherTheme.has(BUILTIN_THEME_ID)).toBe(false)
    expect(allowedOtherTheme.has('frosted-glass')).toBe(true)

    const safeAllowed = collectAllowedThemeIds(BUILTIN_THEME_ID, mix, ['frosted-glass'], true, [
      BUILTIN_THEME_ID,
    ])
    expect(safeAllowed.size).toBe(0)

    expect(resolveMixOwner('frosted-glass', 'builtin', ['frosted-glass'])).toEqual({
      id: BUILTIN_THEME_ID,
      useTweaks: false,
    })
    expect(resolveMixOwner(BUILTIN_THEME_ID, 'theme', ['frosted-glass'])).toEqual({
      id: BUILTIN_THEME_ID,
      useTweaks: true,
    })
  })
})
