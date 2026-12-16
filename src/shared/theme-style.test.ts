import { describe, expect, it } from 'vitest'
import {
  contrastRatio,
  MIN_CONTRAST,
  parseColor,
  THEME_BACKGROUND_TOKENS,
  THEME_TOKENS,
  type Theme,
  type ThemeColors,
  type ThemeToken,
} from './themes'
import { GRADIENT_TARGET_SELECTORS, resolvePreviewStageColors, themeCss } from './theme-style'

function themeWith(darkColors: ThemeColors, lightColors: ThemeColors = {}): Theme {
  return {
    name: 'Gradient Test',
    format: 2,
    light: { colors: lightColors },
    dark: { colors: darkColors },
  }
}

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
})
