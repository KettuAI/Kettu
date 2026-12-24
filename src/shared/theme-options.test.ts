import { describe, expect, it } from 'vitest'
import { validateThemePackage, type ThemePackageFile } from './theme-package'
import {
  applyThemeOptions,
  buildMergedThemePackage,
  colorToPickerHex,
  countLegacyThemeTweaks,
  emptyThemeTweak,
  hasLegacyThemeTweaks,
  INLINE_CODE_PRESETS,
  inlineCodeContrastRatio,
  matchInlineCodePreset,
  mergeThemeWithTweak,
  resolveEffectiveTheme,
  resolveThemeOptionValues,
  setInlineCodeColors,
  stripLegacyThemeTweaks,
  validateThemeTweak,
  type ThemeTweak,
} from './theme-tweaks'
import {
  parseThemeFile,
  resolveThemeBackgrounds,
  resolveThemeLocalizedText,
  resolveThemeWindow,
  THEME_MAX_OPTION_CHOICES,
  THEME_MAX_OPTIONS,
  themeOptionIsDesktopOnly,
  type ThemesState,
} from './themes'

const UTF8 = new TextEncoder()

const BASE_MANIFEST = {
  kettuTheme: 2,
  name: 'Studio',
  version: '1.0.0',
  fonts: {
    ui: 'inter',
    prose: 'source-serif-4',
    code: 'jetbrains-mono',
  },
  window: {
    material: 'vibrancy',
    opacity: 0.78,
  },
  light: {
    code: 'github-light',
    backgrounds: {
      window: {
        src: 'assets/bg.svg',
        overlay: '#ffffff',
        overlayOpacity: 0.72,
        blur: 10,
      },
    },
    colors: {
      'bg-app': '#ffffff',
      'bg-sidebar': '#f8f8f8',
      'text-primary': '#222222',
      'primary-from': '#2d5e91',
      'primary-to': '#2d5e91',
      'primary-foreground': '#ffffff',
    },
  },
  dark: {
    code: 'tokyo-night',
    backgrounds: {
      window: {
        src: 'assets/bg.svg',
        overlay: '#121212',
        overlayOpacity: 0.75,
        blur: 10,
      },
    },
    colors: {
      'bg-app': '#1e1e1e',
      'bg-sidebar': '#141414',
      'text-primary': '#eaeaea',
      'primary-from': '#7abaff',
      'primary-to': '#7abaff',
      'primary-foreground': '#111111',
    },
  },
  options: [
    {
      id: 'serif',
      type: 'toggle',
      label: { en: 'Serif prose', 'zh-CN': '衬线正文' },
      default: true,
      whenFalse: {
        fonts: { prose: 'inter' },
      },
    },
    {
      id: 'accent',
      type: 'choice',
      label: { en: 'Accent', 'zh-CN': '强调色' },
      default: 'blue',
      choices: [
        { value: 'blue', label: { en: 'Blue', 'zh-CN': '海蓝' }, swatch: '#2d5e91' },
        {
          value: 'forest',
          label: { en: 'Forest', 'zh-CN': '森林绿' },
          swatch: { light: '#23693b', dark: '#6cd997' },
          patch: {
            light: { colors: { 'primary-from': '#23693b', 'primary-to': '#23693b' } },
            dark: { colors: { 'primary-from': '#6cd997', 'primary-to': '#6cd997' } },
          },
        },
      ],
    },
    {
      id: 'show-bg',
      type: 'toggle',
      label: 'Backdrop',
      default: true,
      whenFalse: {
        light: { backgrounds: { window: null } },
        dark: { backgrounds: { window: null } },
      },
    },
    {
      id: 'dimming',
      type: 'range',
      label: 'Dimming',
      default: 0.72,
      min: 0.35,
      max: 0.95,
      step: 0.05,
      unit: '%',
      target: 'backgrounds.window.overlayOpacity',
    },
    {
      id: 'vibrancy',
      type: 'toggle',
      label: 'Vibrancy',
      default: true,
      whenFalse: { window: { material: 'none' } },
    },
  ],
}

const SAFE_SVG = UTF8.encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>',
)

describe('declarative theme options protocol', () => {
  it('parses choice, toggle, and range options and verifies package asset refs inside patches', () => {
    const manifest = JSON.stringify(BASE_MANIFEST, null, 2)
    const parsed = parseThemeFile(manifest)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.ignored).toEqual([])
    expect(parsed.theme.options).toHaveLength(5)
    expect(resolveThemeLocalizedText(parsed.theme.options![0]!.label, 'zh-CN')).toBe('衬线正文')
    expect(resolveThemeLocalizedText(parsed.theme.options![0]!.label, 'en-US')).toBe('Serif prose')
    expect(themeOptionIsDesktopOnly(parsed.theme.options![4]!)).toBe(true)
    expect(themeOptionIsDesktopOnly(parsed.theme.options![1]!)).toBe(false)

    // Missing asset referenced inside an option patch must fail whole-package validation.
    const withOptionAsset = {
      ...BASE_MANIFEST,
      options: [
        {
          id: 'alt-bg',
          type: 'toggle',
          label: 'Alt bg',
          default: false,
          whenTrue: {
            light: { backgrounds: { thread: { src: 'assets/missing.svg' } } },
          },
        },
      ],
    }
    const files: ThemePackageFile[] = [
      { path: 'theme.json', data: UTF8.encode(JSON.stringify(withOptionAsset)) },
      { path: 'assets/bg.svg', data: SAFE_SVG },
    ]
    const checked = validateThemePackage(files)
    expect(checked.ok).toBe(false)
    if (!checked.ok) {
      expect(checked.error.code).toBe('missing-asset')
      if (checked.error.code === 'missing-asset') {
        expect(checked.error.asset).toBe('assets/missing.svg')
      }
    }
  })

  it('enforces option caps, unique ids, valid choice defaults, and safe range bounds', () => {
    const tooManyOptions = {
      ...BASE_MANIFEST,
      options: Array.from({ length: THEME_MAX_OPTIONS + 1 }, (_, i) => ({
        id: `opt-${i}`,
        type: 'toggle',
        label: `Option ${i}`,
        default: false,
      })),
    }
    const rTooMany = parseThemeFile(JSON.stringify(tooManyOptions))
    expect(rTooMany.ok).toBe(false)

    const tooManyChoices = {
      ...BASE_MANIFEST,
      options: [
        {
          id: 'pick',
          type: 'choice',
          label: 'Pick',
          default: 'c0',
          choices: Array.from({ length: THEME_MAX_OPTION_CHOICES + 1 }, (_, i) => ({
            value: `c${i}`,
            label: `Choice ${i}`,
          })),
        },
      ],
    }
    const rChoices = parseThemeFile(JSON.stringify(tooManyChoices))
    expect(rChoices.ok).toBe(false)

    const badDefault = {
      ...BASE_MANIFEST,
      options: [
        {
          id: 'pick',
          type: 'choice',
          label: 'Pick',
          default: 'nonexistent',
          choices: [{ value: 'a', label: 'A' }],
        },
      ],
    }
    expect(parseThemeFile(JSON.stringify(badDefault)).ok).toBe(false)

    const badTarget = {
      ...BASE_MANIFEST,
      options: [
        {
          id: 'bad',
          type: 'range',
          label: 'Bad',
          default: 1,
          min: 0,
          max: 2,
          target: 'tokens.elevation-card',
        },
      ],
    }
    expect(parseThemeFile(JSON.stringify(badTarget)).ok).toBe(false)

    // Out-of-bounds range values clamp cleanly to Kettu's safety bounds.
    const clampedRange = {
      ...BASE_MANIFEST,
      options: [
        {
          id: 'radius',
          type: 'range',
          label: 'Radius',
          default: 99,
          min: -10,
          max: 100,
          target: 'tokens.radius',
        },
      ],
    }
    const rClamped = parseThemeFile(JSON.stringify(clampedRange))
    expect(rClamped.ok).toBe(true)
    if (rClamped.ok) {
      const opt = rClamped.theme.options![0]!
      expect(opt.type).toBe('range')
      if (opt.type === 'range') {
        expect(opt.min).toBe(0)
        expect(opt.max).toBe(24)
        expect(opt.default).toBe(24)
      }
    }
  })

  it('applies options in declaration order, respects personal override precedence, and handles stale values', () => {
    const parsed = parseThemeFile(JSON.stringify(BASE_MANIFEST))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const base = parsed.theme

    // Stale/removed option id or invalid choice silently falls back to default.
    const resolvedVals = resolveThemeOptionValues(base, {
      accent: 'deleted-flavor',
      removedOpt: 'x',
      dimming: 0.99,
    })
    expect(resolvedVals).toEqual({
      serif: true,
      accent: 'blue',
      'show-bg': true,
      dimming: 0.95,
      vibrancy: true,
    })

    // Options apply cleanly in order: show-bg=false removes window bg so dimming does not recreate it.
    const offBg = applyThemeOptions(base, {
      serif: false,
      accent: 'forest',
      'show-bg': false,
      dimming: 0.5,
      vibrancy: false,
    })!
    expect(offBg.fonts?.prose).toBe('inter')
    expect(offBg.light?.colors['primary-from']).toBe('#23693b')
    expect(resolveThemeBackgrounds(offBg, 'light')?.window).toBeUndefined()
    expect(resolveThemeWindow(offBg, 'light')?.material).toBe('none')

    // What an option does not name stays as the theme has it.
    const whole = {
      ...base,
      layout: { 'window.actions': { order: ['history'], hide: ['pin'] } },
      locales: { 'zh-CN': { name: '工作室' } },
      previews: { light: 'assets/light.webp' },
      minKettuVersion: '0.1.100',
    }
    const { layout, locales, previews, minKettuVersion } = whole
    expect(applyThemeOptions(whole, { accent: 'forest' })).toMatchObject({
      layout,
      locales,
      previews,
      minKettuVersion,
    })

    // With show-bg=true, dimming range updates both light and dark window background overlays.
    const dimmed = applyThemeOptions(base, { dimming: 0.85 })!
    expect(resolveThemeBackgrounds(dimmed, 'light')?.window?.overlayOpacity).toBe(0.85)
    expect(resolveThemeBackgrounds(dimmed, 'dark')?.window?.overlayOpacity).toBe(0.85)

    // Personal override (tweak.fonts.prose) wins over option patch (serif=false -> inter).
    const tweak: ThemeTweak = {
      version: 1,
      options: { serif: false, accent: 'forest' },
      fonts: { prose: 'jetbrains-mono' },
    }
    const validated = validateThemeTweak(tweak)
    expect(validated.ok).toBe(true)

    const merged = mergeThemeWithTweak(base, tweak)!
    expect(merged.fonts?.prose).toBe('jetbrains-mono')
    expect(merged.light?.colors['primary-from']).toBe('#23693b')

    const state: ThemesState = {
      installed: [{ id: 'studio', theme: base, ignored: [] }],
      chosen: 'studio',
      failed: null,
      tweaks: { studio: { tweak } },
    }
    const effective = resolveEffectiveTheme(state, 'studio')!
    expect(effective.fonts?.prose).toBe('jetbrains-mono')
    expect(effective.light?.colors['primary-from']).toBe('#23693b')
  })

  it('bakes active options on package export and strips options from the exported derivative', () => {
    const parsed = parseThemeFile(JSON.stringify(BASE_MANIFEST))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const exported = buildMergedThemePackage({
      baseTheme: { ...parsed.theme, locales: { 'zh-CN': { name: '工作室' } } },
      baseAssets: new Map([['assets/bg.svg', SAFE_SVG]]),
      tweak: {
        version: 1,
        options: { serif: false, accent: 'forest', dimming: 0.85 },
      },
      metadata: { name: 'Studio Forest', version: '1.0.0' },
    })
    expect(exported.ok).toBe(true)
    if (!exported.ok) return
    expect(exported.pkg.theme.options).toBeUndefined()
    expect(exported.pkg.theme.locales).toBeUndefined()
    expect(exported.pkg.theme.fonts?.prose).toBe('inter')
    expect(exported.pkg.theme.light?.colors['primary-from']).toBe('#23693b')
    expect(exported.pkg.theme.light?.backgrounds?.window?.overlayOpacity).toBe(0.85)
  })

  it('detects and strips legacy fine-grained tweaks without losing options, backgrounds, fonts, or code themes', () => {
    const mixed: ThemeTweak = {
      version: 1,
      options: { accent: 'forest' },
      fonts: { prose: 'inter' },
      tokens: { radius: 12, 'spacing-scale': 1.1 },
      window: { material: 'mica' },
      sounds: { turnEnded: 'assets/tweaks/ping.wav' },
      light: {
        colors: { 'bg-app': '#fafafa', 'bg-sidebar': '#f0f0f0' },
        code: 'vitesse-light',
        backgrounds: { window: { src: 'assets/tweaks/bg.png', overlayOpacity: 0.8 } },
      },
      dark: {
        tokens: { 'button-radius': 8 },
        icons: { app: 'assets/tweaks/app.png' },
      },
    }

    expect(hasLegacyThemeTweaks(emptyThemeTweak())).toBe(false)
    expect(hasLegacyThemeTweaks(mixed)).toBe(true)
    expect(countLegacyThemeTweaks(mixed)).toBe(8)

    const stripped = stripLegacyThemeTweaks(mixed)
    expect(hasLegacyThemeTweaks(stripped)).toBe(false)
    expect(stripped.options).toEqual({ accent: 'forest' })
    expect(stripped.fonts).toEqual({ prose: 'inter' })
    expect(stripped.light?.code).toBe('vitesse-light')
    expect(stripped.light?.backgrounds?.window?.src).toBe('assets/tweaks/bg.png')
    expect(stripped.tokens).toBeUndefined()
    expect(stripped.window).toBeUndefined()
    expect(stripped.sounds).toBeUndefined()
    expect(stripped.light?.colors).toBeUndefined()
    expect(stripped.dark).toBeUndefined()
  })

  it('treats inline code color tokens as first-class overrides and preserves them when stripping legacy tweaks', () => {
    const tweak: ThemeTweak = {
      version: 1,
      light: {
        colors: {
          'bg-app': '#fafafa',
          'code-inline': '#1557b0',
          'bg-code-inline': 'rgb(21 87 176 / 10%)',
        },
      },
      dark: {
        colors: {
          'code-inline': '#8cb8ff',
          'bg-code-inline': 'rgb(140 184 255 / 14%)',
        },
      },
    }

    // Only bg-app counts as legacy; code-inline & bg-code-inline are supported first-class overrides.
    expect(countLegacyThemeTweaks(tweak)).toBe(1)
    expect(hasLegacyThemeTweaks(tweak)).toBe(true)

    const stripped = stripLegacyThemeTweaks(tweak)
    expect(countLegacyThemeTweaks(stripped)).toBe(0)
    expect(hasLegacyThemeTweaks(stripped)).toBe(false)
    expect(stripped.light?.colors).toEqual({
      'code-inline': '#1557b0',
      'bg-code-inline': 'rgb(21 87 176 / 10%)',
    })
    expect(stripped.dark?.colors).toEqual({
      'code-inline': '#8cb8ff',
      'bg-code-inline': 'rgb(140 184 255 / 14%)',
    })
  })

  it('matches, sets, resets inline code presets per mode and ensures all 5 presets pass WCAG AA (>= 4.5:1)', () => {
    const draft = emptyThemeTweak()
    expect(matchInlineCodePreset(draft, 'light')).toBe('theme')
    expect(matchInlineCodePreset(draft, 'dark')).toBe('theme')

    let prevDark: ReturnType<typeof matchInlineCodePreset> = 'theme'
    for (const preset of INLINE_CODE_PRESETS) {
      const lightContrast = inlineCodeContrastRatio(preset.light.fg, preset.light.bg, '#ffffff')
      const darkContrast = inlineCodeContrastRatio(preset.dark.fg, preset.dark.bg, '#212124')
      expect(lightContrast, `${preset.id} light`).not.toBeNull()
      expect(darkContrast, `${preset.id} dark`).not.toBeNull()
      expect(lightContrast!.meetsAA, `${preset.id} light ratio ${lightContrast!.ratio}`).toBe(true)
      expect(darkContrast!.meetsAA, `${preset.id} dark ratio ${darkContrast!.ratio}`).toBe(true)

      setInlineCodeColors(draft, 'light', preset.light)
      expect(matchInlineCodePreset(draft, 'light')).toBe(preset.id)
      expect(matchInlineCodePreset(draft, 'dark')).toBe(prevDark)

      setInlineCodeColors(draft, 'dark', preset.dark)
      expect(matchInlineCodePreset(draft, 'dark')).toBe(preset.id)
      prevDark = preset.id
    }

    // Custom override
    setInlineCodeColors(draft, 'light', { fg: '#1d63c4', bg: 'rgb(29 99 196 / 12%)' })
    expect(matchInlineCodePreset(draft, 'light')).toBe('custom')
    expect(colorToPickerHex('rgb(29 99 196 / 12%)', '#ffffff')).toBe('#e4ecf8')
    expect(colorToPickerHex('#1d63c4', '#ffffff')).toBe('#1d63c4')

    // Clearing light does not disturb dark
    setInlineCodeColors(draft, 'light', null)
    expect(matchInlineCodePreset(draft, 'light')).toBe('theme')
    expect(matchInlineCodePreset(draft, 'dark')).toBe('fox')
  })
})
