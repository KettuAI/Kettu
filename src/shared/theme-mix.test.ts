import { describe, expect, it } from 'vitest'
import type { ComponentId } from './theme-components/catalog'
import {
  collectAllowedThemeIds,
  DEFAULT_THEME_MIX,
  isComponentPack,
  packInUse,
  readThemeMix,
  resolveMixThemeId,
  themeChoice,
} from './theme-mix'
import { BUILTIN_THEME_ID, type InstalledTheme } from './themes'

describe('theme-mix', () => {
  it('defaults every mix slot to follow theme and app/tray icons to opt-in false', () => {
    expect(readThemeMix(null)).toEqual(DEFAULT_THEME_MIX)
    expect(readThemeMix({})).toEqual(DEFAULT_THEME_MIX)
    expect(readThemeMix({ themeMix: { backgrounds: 'paper-serif', appIcon: true } })).toEqual({
      backgrounds: 'paper-serif',
      fileIcons: 'theme',
      sounds: 'theme',
      code: 'theme',
      appIcon: true,
      trayIcon: false,
      components: {},
    })
  })

  it('takes a part from another theme, and only from one that is installed', () => {
    const mix = readThemeMix({
      themeComponents: { 'composer.foot': 'gauges', 'thread.plan': '../escape', other: 7 },
    })
    expect(mix.components).toEqual({ 'composer.foot': 'gauges' })
    expect(collectAllowedThemeIds('plain', mix, ['plain', 'gauges']).has('gauges')).toBe(true)
    expect(collectAllowedThemeIds('plain', mix, ['plain']).has('gauges')).toBe(false)
  })

  it('uses only the working parts of a component pack and leaves the colors', () => {
    const theme = { kettuTheme: 2, name: 'Dials', author: 'Demo', version: '1.0.0' } as const
    const pack: InstalledTheme = {
      id: 'dials',
      theme,
      ignored: [],
      components: ['composer.foot', 'sidebar.session'] as string[] as ComponentId[],
      componentProblems: [
        { file: 'components/sidebar.session.html', line: 2, code: 'unknown-field', detail: 'x' },
      ],
    }
    const paper: InstalledTheme = {
      ...pack,
      id: 'paper',
      theme: { ...theme, light: { colors: {} } },
    }
    expect([pack, paper].map(isComponentPack)).toEqual([true, false])
    expect(themeChoice('paper', [pack, paper], {})).toEqual({ colorTheme: 'paper' })
    const picks = { 'sidebar.nav': 'paper', 'composer.foot': 'dials' }
    expect(themeChoice('dials', [pack, paper], { 'sidebar.nav': 'paper' })).toEqual({
      themeComponents: picks,
    })
    expect(packInUse(pack, picks)).toBe(true)
    expect(packInUse(pack, {})).toBe(false)
  })

  it('resolves mix theme ids cleanly and falls back when a mixed theme is uninstalled', () => {
    const installed = ['frosted-glass', 'paper-serif']
    expect(resolveMixThemeId('frosted-glass', 'theme', installed)).toBe('frosted-glass')
    expect(resolveMixThemeId('frosted-glass', 'builtin', installed)).toBe(BUILTIN_THEME_ID)
    expect(resolveMixThemeId('frosted-glass', 'paper-serif', installed)).toBe('paper-serif')
    expect(resolveMixThemeId('frosted-glass', 'removed-theme', installed)).toBe('frosted-glass')
  })

  it('collects only active chosen and mix theme ids, and returns empty set in safe mode', () => {
    const installed = ['frosted-glass', 'paper-serif', 'retro-terminal']
    const mix = readThemeMix({
      themeMix: {
        backgrounds: 'paper-serif',
        sounds: 'builtin',
        code: 'theme',
      },
    })
    const allowed = collectAllowedThemeIds('frosted-glass', mix, installed, false)
    expect([...allowed].sort()).toEqual(['frosted-glass', 'paper-serif'])
    expect(allowed.has('retro-terminal')).toBe(false)

    const safeAllowed = collectAllowedThemeIds('frosted-glass', mix, installed, true)
    expect(safeAllowed.size).toBe(0)
  })
})
