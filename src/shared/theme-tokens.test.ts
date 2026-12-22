import { describe, expect, it } from 'vitest'
import { parseThemeFile, parseThemeShadow, THEME_TOKENS } from './themes'
import { isThemeValueToken, THEME_VALUE_TOKENS } from './theme-tokens'

const TOKEN_NAME_RE = /^[a-z][a-z0-9-]*$/

describe('THEME_VALUE_TOKENS', () => {
  it('defines valid token specs with well-formed names and bounds', () => {
    const entries = Object.entries(THEME_VALUE_TOKENS)
    expect(entries.length).toBeGreaterThan(0)
    for (const [name, spec] of entries) {
      expect(name).toMatch(TOKEN_NAME_RE)
      expect(isThemeValueToken(name)).toBe(true)
      if (spec.kind === 'length' || spec.kind === 'number') {
        expect(Number.isFinite(spec.min)).toBe(true)
        expect(Number.isFinite(spec.max)).toBe(true)
        expect(Number.isFinite(spec.default)).toBe(true)
        expect(spec.min).toBeLessThanOrEqual(spec.default)
        expect(spec.default).toBeLessThanOrEqual(spec.max)
      } else if (spec.kind === 'enum') {
        expect(spec.values.length).toBeGreaterThan(0)
        expect(spec.values).toContain(spec.default)
      } else {
        expect(spec.kind).toBe('shadow')
        expect(spec.default.trim().length).toBeGreaterThan(0)
        expect(parseThemeShadow(spec.default)).not.toBeNull()
      }
    }
  })

  it('round-trips every default token through parseThemeFile and clamps out-of-range values', () => {
    const defaults = Object.fromEntries(
      Object.entries(THEME_VALUE_TOKENS).map(([name, spec]) => [name, spec.default]),
    )
    const result = parseThemeFile(
      JSON.stringify({
        kettuTheme: 2,
        name: 'Token Catalog Test',
        tokens: defaults,
        light: { colors: { 'bg-app': '#ffffff' }, tokens: { radius: 999, 'motion-scale': -5 } },
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.ignored).toEqual([])
    expect(result.theme.tokens).toBeDefined()
    expect(Object.keys(result.theme.tokens ?? {}).length).toBe(
      Object.keys(THEME_VALUE_TOKENS).length,
    )
    expect(result.theme.light?.tokens?.['radius']).toBe(24)
    expect(result.theme.light?.tokens?.['motion-scale']).toBe(0)
  })

  it('does not overlap with color tokens in THEME_TOKENS', () => {
    const colorSet = new Set<string>(THEME_TOKENS)
    for (const name of Object.keys(THEME_VALUE_TOKENS)) {
      expect(colorSet.has(name)).toBe(false)
    }
  })

  it('keeps user text size, code font size, and brand colors out of theme tokens', () => {
    const forbiddenValueTokens = [
      'prose-size',
      'thread-prose-size',
      'ui-size',
      'ui-px',
      'ui-scale',
      'code-size',
      'code-size-offset',
      'code-line-height-offset',
    ]
    for (const name of forbiddenValueTokens) {
      expect(isThemeValueToken(name)).toBe(false)
    }

    const allTokens = [...THEME_TOKENS, ...Object.keys(THEME_VALUE_TOKENS)]
    for (const name of allTokens) {
      expect(name.startsWith('brand-')).toBe(false)
      expect(name.startsWith('app-mark')).toBe(false)
      expect(name).not.toBe('kettu-tile')
    }
  })
})
