import { describe, expect, it } from 'vitest'
import {
  BUILTIN_THEME_ID,
  contrastRatio,
  MIN_CONTRAST,
  parseColor,
  THEME_BACKGROUND_TOKENS,
  THEME_TOKENS,
  type Theme,
  type ThemeColors,
  type ThemeToken,
} from './themes'
import { emptyThemeTweak, resolveEffectiveTheme, type ThemeTweakRecord } from './theme-tweaks'
import {
  GRADIENT_TARGET_SELECTORS,
  resolvePreviewColors,
  resolvePreviewStageColors,
  resolveThemeColors,
  THEME_PREVIEW_TOKENS,
  themeCss,
  themeReplacesPalette,
} from './theme-style'

function themeWith(darkColors: ThemeColors, lightColors: ThemeColors = {}): Theme {
  return {
    name: 'Gradient Test',
    format: 2,
    light: { colors: lightColors },
    dark: { colors: darkColors },
  }
}

describe('themeReplacesPalette', () => {
  const tweaked = (record: ThemeTweakRecord): boolean =>
    themeReplacesPalette(
      BUILTIN_THEME_ID,
      resolveEffectiveTheme(
        { installed: [], chosen: BUILTIN_THEME_ID, failed: null, tweaks: { kettu: record } },
        BUILTIN_THEME_ID,
      ),
    )

  it('keeps the built-in palette under tweaks that set no palette color', () => {
    const tweak = emptyThemeTweak()
    expect(tweaked({ tweak, hasCss: true })).toBe(false)
    expect(tweaked({ tweak: { ...tweak, fonts: { prose: 'system' } } })).toBe(false)
    expect(tweaked({ tweak: { ...tweak, light: { colors: { 'code-inline': '#1d63c4' } } } })).toBe(
      false,
    )
    expect(tweaked({ tweak: { ...tweak, dark: { colors: { 'text-primary': '#eef2f6' } } } })).toBe(
      true,
    )
  })

  it('follows an installed theme that sets colors or has CSS, and nothing while none shows', () => {
    expect(themeReplacesPalette('aurora', themeWith({ 'text-primary': '#102030' }))).toBe(true)
    expect(themeReplacesPalette('aurora', themeWith({}), true)).toBe(true)
    expect(themeReplacesPalette('aurora', themeWith({}))).toBe(false)
    expect(themeReplacesPalette(BUILTIN_THEME_ID, null)).toBe(false)
  })
})

describe('themeCss gradient background tokens', () => {
  it('defines gradient target selectors and emits rules for every THEME_BACKGROUND_TOKENS entry', () => {
    const gradient = 'linear-gradient(135deg, #102030, #405060)'
    const colors: ThemeColors = {}
    for (const token of THEME_BACKGROUND_TOKENS) {
      expect(GRADIENT_TARGET_SELECTORS[token]).toBeTruthy()
      colors[token] = gradient
    }

    const css = themeCss(themeWith(colors))

    for (const token of THEME_BACKGROUND_TOKENS) {
      expect(css).toContain(`--${token}: #102030;`)
      expect(css).toContain(`--${token}-gradient: ${gradient};`)
      expect(css).toContain(
        `html:root[data-theme='dark'] :is(${GRADIENT_TARGET_SELECTORS[token]}) {\n  background-image: ${gradient};\n}`,
      )
    }
  })

  it('preserves opacity for translucent gradients without double-compositing', () => {
    const scrimGradient = 'linear-gradient(180deg, rgb(0 0 0 / 0.2), rgb(0 0 0 / 0.7))'
    const hoverGradient =
      'linear-gradient(90deg, rgba(59, 130, 246, 0.12), rgba(168, 85, 247, 0.2))'
    const css = themeCss(
      themeWith({
        scrim: scrimGradient,
        'viewer-scrim': scrimGradient,
        'bg-hover': hoverGradient,
      }),
    )

    expect(css).toContain('--scrim: rgb(0 0 0 / 0.2);')
    expect(css).toContain(`--scrim-gradient: ${scrimGradient};`)
    expect(css).toContain(
      `html:root[data-theme='dark'] :is(${GRADIENT_TARGET_SELECTORS.scrim}) {\n  background-color: transparent;\n  background-image: ${scrimGradient};\n}`,
    )
    expect(css).toContain('--viewer-scrim: rgb(0 0 0 / 0.2);')
    expect(css).toContain(
      `html:root[data-theme='dark'] :is(${GRADIENT_TARGET_SELECTORS['viewer-scrim']}) {\n  background-color: transparent;\n  background-image: ${scrimGradient};\n}`,
    )
    expect(css).toContain('--bg-hover: rgb(59 130 246 / 0.12);')
    expect(css).toContain('background-color: transparent;')
  })

  it('does not clobber slot tokens explicitly overridden with a solid color', () => {
    const gradient = 'linear-gradient(90deg, #111111, #222222)'
    const subtleCss = themeCss(
      themeWith({
        'bg-subtle': gradient,
        'button-secondary-bg': '#334455',
      }),
    )
    expect(subtleCss).toContain('--button-secondary-bg: #334455;')
    expect(subtleCss).not.toContain("[data-kettu-slot='button'][data-variant='secondary']")
    expect(subtleCss).toContain("[data-kettu-slot='composer-tray']")

    const hoverCss = themeCss(
      themeWith({
        'bg-hover': gradient,
        'sidebar-item-hover-bg': '#445566',
      }),
    )
    expect(hoverCss).toContain('--sidebar-item-hover-bg: #445566;')
    expect(hoverCss).not.toContain("[data-kettu-slot='sidebar-item']:hover")
  })

  it('rejects unsafe gradient values and leaves non-background tokens untouched', () => {
    const css = themeCss(
      themeWith({
        'tooltip-bg': 'linear-gradient(90deg, #111, url(https://evil.example))',
        toast: 'linear-gradient(90deg, #111, #222); body { color: red }',
        'text-primary': 'linear-gradient(90deg, #fff, #eee)',
      }),
    )

    expect(css).toBe('')
  })

  it('never targets protected surface shadow roots', () => {
    const css = themeCss(
      themeWith({
        'tooltip-bg': 'linear-gradient(135deg, #1e293b, #0f172a)',
        scrim: 'linear-gradient(180deg, rgb(0 0 0 / 0.3), rgb(0 0 0 / 0.6))',
      }),
    )

    expect(css).not.toContain('kettu-protected')
    expect(css).not.toContain(':host')
  })
})

function builtinPalette(
  overrides: Partial<Record<ThemeToken, string>>,
): Record<ThemeToken, string> {
  const base = Object.fromEntries(THEME_TOKENS.map((t) => [t, '#808080'])) as Record<
    ThemeToken,
    string
  >
  return { ...base, ...overrides }
}

describe('resolvePreviewStageColors (#6353)', () => {
  const LIGHT_BUILTIN = builtinPalette({
    'bg-app': '#ffffff',
    'bg-surface': '#ffffff',
    'text-primary': '#171717',
    'primary-from': '#e8f1ff',
    'primary-to': '#dbeafe',
    'primary-foreground': '#0a59cc',
  })

  const DARK_BUILTIN = builtinPalette({
    'bg-app': '#141416',
    'bg-surface': '#1e1e21',
    'text-primary': '#f4f4f5',
    'primary-from': '#1e3a5f',
    'primary-to': '#1b3456',
    'primary-foreground': '#a3c6ff',
  })

  it('derives a readable primary-foreground for dark solid primary buttons in light mode previews', () => {
    const resolved = resolvePreviewStageColors(
      { 'bg-surface': '#ffffff', 'primary-to': '#14151b' },
      LIGHT_BUILTIN,
    )
    const ratio = contrastRatio(
      parseColor(resolved['primary-foreground'])!,
      parseColor(resolved['primary-to'])!,
    )
    expect(ratio).toBeGreaterThanOrEqual(MIN_CONTRAST)
    expect(resolved['primary-foreground']).toBe('#ffffff')
  })

  it('derives a readable dark primary-foreground for bright solid primary buttons in dark mode previews', () => {
    const resolved = resolvePreviewStageColors(
      { 'bg-surface': '#18181b', 'primary-to': '#facc15' },
      DARK_BUILTIN,
    )
    const ratio = contrastRatio(
      parseColor(resolved['primary-foreground'])!,
      parseColor(resolved['primary-to'])!,
    )
    expect(ratio).toBeGreaterThanOrEqual(MIN_CONTRAST)
    expect(resolved['primary-foreground']).toBe('#18181b')
  })

  it('keeps the built-in primary-foreground when contrast already meets WCAG AA', () => {
    const resolved = resolvePreviewStageColors(
      { 'bg-surface': '#ffffff', 'primary-to': '#dbeafe' },
      LIGHT_BUILTIN,
    )
    expect(resolved['primary-foreground']).toBe('#0a59cc')
  })

  it('honors an explicit primary-foreground when supplied by the preview summary', () => {
    const resolved = resolvePreviewStageColors(
      { 'bg-surface': '#ffffff', 'primary-to': '#14151b', 'primary-foreground': '#f8f9fc' },
      LIGHT_BUILTIN,
    )
    expect(resolved['primary-foreground']).toBe('#f8f9fc')
  })

  it('applies THEME_FALLBACKS inheritance while preserving WCAG AA primary-foreground derivation', () => {
    const resolved = resolvePreviewStageColors(
      {
        'bg-surface': '#fdfdfd',
        'primary-from': '#14151b',
        attention: '#008800',
        'border-default': '#223344',
      },
      LIGHT_BUILTIN,
    )
    expect(resolved['primary-to']).toBe('#14151b')
    expect(resolved['primary-hover-from']).toBe('#14151b')
    expect(resolved['primary-hover-to']).toBe('#14151b')
    expect(resolved['control-on']).toBe('#008800')
    expect(resolved['switch-on']).toBe('#008800')
    expect(resolved.send).toBe('#008800')
    expect(resolved['status-dot-active']).toBe('#008800')
    expect(resolved['bg-raised']).toBe('#fdfdfd')
    expect(resolved['composer-bg']).toBe('#fdfdfd')
    expect(resolved.track).toBe('#223344')
    expect(resolved['switch-off']).toBe('#223344')
    expect(resolved['primary-foreground']).toBe('#fdfdfd')
    expect(resolved['composer-send-fg']).toBe('#fdfdfd')
  })
})

describe('resolvePreviewColors and resolveThemeColors (#8070)', () => {
  const LIGHT_BUILTIN = builtinPalette({
    'bg-app': '#ffffff',
    'bg-sidebar': '#f8f8f8',
    'bg-surface': '#ffffff',
    'bg-subtle': '#f4f4f5',
    'bg-selected': 'rgb(0 0 0 / 6%)',
    'border-default': 'rgb(0 0 0 / 10%)',
    'border-subtle': 'rgb(0 0 0 / 6%)',
    'border-strong': 'rgb(0 0 0 / 16%)',
    'primary-from': 'rgb(0 96 226 / 9%)',
    'primary-to': 'rgb(0 96 226 / 9%)',
    'primary-hover-from': 'rgb(0 96 226 / 14%)',
    'primary-hover-to': 'rgb(0 96 226 / 14%)',
    'primary-foreground': '#0a59cc',
    attention: '#c2410c',
    'control-on': '#0060e2',
    'switch-on': '#3c85e9',
    send: '#f2581b',
    track: '#d5dae1',
    'switch-off': '#d5dae1',
  })

  it('inherits primary-to from primary-from and control-on from attention instead of built-in defaults', () => {
    const own: ThemeColors = {
      'primary-from': '#123456',
      attention: '#008800',
    }
    const preview = resolvePreviewColors(own, LIGHT_BUILTIN)
    const full = resolveThemeColors(own, LIGHT_BUILTIN)
    const css = themeCss(themeWith({}, own))

    expect(preview['primary-from']).toBe('#123456')
    expect(preview['primary-to']).toBe('#123456')
    expect(preview['control-on']).toBe('#008800')
    expect(preview['control-on']).not.toBe(LIGHT_BUILTIN['control-on'])

    for (const token of THEME_PREVIEW_TOKENS) {
      expect(preview[token]).toBe(full[token])
    }
    expect(css).toContain('--primary-to: var(--primary-from);')
    expect(css).toContain('--control-on: var(--attention);')
  })

  it('inherits when target tokens are undefined or whitespace-only and trims values', () => {
    const own: ThemeColors = {
      'primary-from': '  #123456  ',
      'primary-to': undefined,
      attention: ' #008800 ',
      'control-on': '   ',
      'bg-surface': '#f5f5f5',
      'primary-foreground': '',
    }
    const preview = resolvePreviewColors(own, LIGHT_BUILTIN)

    expect(preview['primary-from']).toBe('#123456')
    expect(preview['primary-to']).toBe('#123456')
    expect(preview['control-on']).toBe('#008800')
    expect(preview['primary-foreground']).toBe('#f5f5f5')
  })

  it('resolves multi-hop THEME_FALLBACKS chains in topological order', () => {
    const resolved = resolveThemeColors(
      {
        'primary-from': '#123456',
        'bg-surface': '#f4f4f4',
        'border-default': '#223344',
        attention: '#008800',
      },
      LIGHT_BUILTIN,
    )

    // 2-hop: primary-from -> primary-to -> primary-hover-to
    expect(resolved['primary-to']).toBe('#123456')
    expect(resolved['primary-hover-from']).toBe('#123456')
    expect(resolved['primary-hover-to']).toBe('#123456')
    expect(resolved['composer-send-bg']).toBe('#123456')

    // 2-hop: bg-surface -> primary-foreground -> composer-send-fg
    expect(resolved['primary-foreground']).toBe('#f4f4f4')
    expect(resolved['composer-send-fg']).toBe('#f4f4f4')
    expect(resolved['bg-raised']).toBe('#f4f4f4')

    // 2-hop: border-default -> track -> switch-off
    expect(resolved.track).toBe('#223344')
    expect(resolved['switch-off']).toBe('#223344')

    // 2-hop & 3-hop: attention -> control-on -> send -> status-dot-active
    expect(resolved['control-on']).toBe('#008800')
    expect(resolved['switch-on']).toBe('#008800')
    expect(resolved.send).toBe('#008800')
    expect(resolved['status-dot-running']).toBe('#008800')
    expect(resolved['status-dot-active']).toBe('#008800')
    expect(resolved['status-dot-unread']).toBe('#008800')
  })

  it('gives explicit overrides precedence and propagates mid-chain overrides downstream', () => {
    const own: ThemeColors = {
      'primary-from': '#123456',
      'primary-to': '#654321',
      'bg-surface': '#f5f5f5',
      'primary-foreground': '#112233',
      attention: '#008800',
      'control-on': '#aa00aa',
    }
    const preview = resolvePreviewColors(own, LIGHT_BUILTIN)
    const full = resolveThemeColors(own, LIGHT_BUILTIN)

    expect(preview['primary-from']).toBe('#123456')
    expect(preview['primary-to']).toBe('#654321')
    expect(preview['primary-foreground']).toBe('#112233')
    expect(preview['control-on']).toBe('#aa00aa')

    // Downstream tokens follow the explicit mid-chain overrides, not upstream roots.
    expect(full['primary-hover-from']).toBe('#123456')
    expect(full['primary-hover-to']).toBe('#654321')
    expect(full['composer-send-fg']).toBe('#112233')
    expect(full['switch-on']).toBe('#aa00aa')
    expect(full.send).toBe('#aa00aa')
    expect(full['status-dot-running']).toBe('#aa00aa')
    expect(full['status-dot-active']).toBe('#aa00aa')
    expect(full['status-dot-unread']).toBe('#aa00aa')

    // Leaf overrides do not overwrite upstream inherited tokens.
    const leafOverride = resolveThemeColors(
      { attention: '#008800', send: '#cc5500' },
      LIGHT_BUILTIN,
    )
    expect(leafOverride['control-on']).toBe('#008800')
    expect(leafOverride['switch-on']).toBe('#008800')
    expect(leafOverride['status-dot-running']).toBe('#008800')
    expect(leafOverride.send).toBe('#cc5500')
    expect(leafOverride['status-dot-active']).toBe('#cc5500')
  })

  it('falls back to built-in values when colors are omitted or empty and returns only THEME_PREVIEW_TOKENS', () => {
    const fromUndefined = resolvePreviewColors(undefined, LIGHT_BUILTIN)
    const fromEmpty = resolvePreviewColors({}, LIGHT_BUILTIN)

    expect(Object.keys(fromUndefined).sort()).toEqual([...THEME_PREVIEW_TOKENS].sort())
    expect(fromUndefined).toEqual(fromEmpty)
    for (const token of THEME_PREVIEW_TOKENS) {
      expect(fromUndefined[token]).toBe(LIGHT_BUILTIN[token])
    }
  })

  it('derives promoted renderer and area tokens from base palette tokens when omitted (#8591)', () => {
    const paletteOnly: ThemeColors = {
      'bg-app': '#eceff4',
      'bg-surface': '#eceff4',
      'bg-subtle': '#d8dee9',
      'bg-code-block': '#e5e9f0',
      'text-primary': '#2e3440',
      'text-tertiary': '#4c566a',
      attention: '#9a5641',
      'attention-dot': '#d08770',
      info: '#42638c',
      warning: '#816424',
      danger: '#9e444e',
      success: '#576f41',
      merged: '#6f4d69',
      'ansi-blue': '#42638c',
      'ansi-cyan': '#456f6f',
      'ansi-magenta': '#6f4d69',
    }
    const resolved = resolveThemeColors(paletteOnly, LIGHT_BUILTIN)
    expect(resolved['limit-ok']).toBe('#42638c')
    expect(resolved['limit-warn']).toBe('#816424')
    expect(resolved['limit-bad']).toBe('#9e444e')
    expect(resolved['diff-bg']).toBe('#e5e9f0')
    expect(resolved['diff-modified']).toBe('#9a5641')
    expect(resolved['diff-gutter-fg']).toBe('#4c566a')
    expect(resolved['diff-separator-bg']).toBe('#d8dee9')
    expect(resolved['terminal-match-fg']).toBe('#2e3440')
    expect(resolved['terminal-match-active']).toBe('#9a5641')
    expect(resolved['terminal-match-active-fg']).toBe('#eceff4')
    expect(resolved['diagram-node-bg']).toBe('#eceff4')
    expect(resolved['diagram-cluster-bg']).toBe('#d8dee9')
    expect(resolved['tray-ink']).toBe('#2e3440')
    expect(resolved['tray-accent']).toBe('#9a5641')
    expect(resolved['kind-web']).toBe('#456f6f')
    expect(resolved['kind-document']).toBe('#42638c')
    expect(resolved['bot-avatar-fox-paper']).toBe('#d08770')
    expect(resolved['pane-asks']).toBe('#6f4d69')
    expect(resolved['composer-ultra-text']).toBe('#6f4d69')
  })

  it('derives toast-* tokens from the theme surface palette only when bg-surface is set and toast is omitted', () => {
    const tinted = resolveThemeColors(
      {
        'bg-surface': '#eceff4',
        'text-primary': '#2e3440',
        'text-tertiary': '#4c566a',
        success: '#576f41',
        warning: '#816424',
        info: '#42638c',
      },
      LIGHT_BUILTIN,
    )
    expect(tinted.toast).toBe('#eceff4')
    expect(tinted['toast-foreground']).toBe('#2e3440')
    expect(tinted['toast-muted']).toBe('#4c566a')
    expect(tinted['toast-success']).toBe('#576f41')
    expect(tinted['toast-warning']).toBe('#816424')
    expect(tinted['toast-info']).toBe('#42638c')

    // Explicit toast color keeps its own polarity instead of inheriting light text-primary.
    const customToast = resolveThemeColors(
      {
        'bg-surface': '#ffffff',
        'text-primary': '#1c1b18',
        toast: '#221144',
        'toast-foreground': '#f7eefc',
      },
      LIGHT_BUILTIN,
    )
    expect(customToast.toast).toBe('#221144')
    expect(customToast['toast-foreground']).toBe('#f7eefc')

    // Minimal theme omitting bg-surface keeps the built-in toast pair intact.
    const minimal = resolveThemeColors(
      {
        'bg-app': '#fff8ee',
        'text-primary': '#221a10',
      },
      builtinPalette({
        toast: '#161c24',
        'toast-foreground': '#e9edf2',
      }),
    )
    expect(minimal.toast).toBe('#161c24')
    expect(minimal['toast-foreground']).toBe('#e9edf2')
  })
})

describe('themeCss toast shadow', () => {
  it('puts the shadow a theme sets on every toast of a stack', () => {
    const shadow = '0px 2px 0px rgb(0 0 0 / 40%)'
    const css = themeCss({ ...themeWith({}), tokens: { 'elevation-toast': shadow } })
    expect(css).toContain(`--elevation-toast: ${shadow}`)
    expect(css).toContain('--elevation-toast-stacked: var(--elevation-toast)')
    expect(themeCss(themeWith({}))).not.toContain('--elevation-toast-stacked')
  })
})

describe('themeCss heights', () => {
  it('scales the heights a theme sets with the interface text size, and nothing else', () => {
    const css = themeCss({
      ...themeWith({}),
      tokens: { 'row-height': 34, 'top-bar': 48, radius: 8 },
    })
    expect(css).toContain('--row-height: calc(34px * var(--ui-scale, 1))')
    expect(css).toContain('--top-bar: 48px')
    expect(css).toContain('--radius: 8px')
  })
})
