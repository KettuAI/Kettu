import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { collectThemeCssAssetRefs, rewriteThemeCssUrls } from './theme-css'
import { keepTextOffTrust } from './theme-css-text'
import { validateThemePackage, type ThemePackageFile } from './theme-package'
import {
  contrastIssues,
  resolveThemeBackgrounds,
  resolveThemeWindow,
  THEME_MODES,
  themeFallbacks,
  themeVariant,
} from './themes'

const FIXTURES_DIR = join(process.cwd(), 'src/shared/theme-fixtures')
const SAMPLE_THEMES = [
  'frosted-glass',
  'retro-terminal',
  'paper-serif',
  'high-contrast-compact',
] as const

function loadPackageFiles(rootDir: string): ThemePackageFile[] {
  const out: ThemePackageFile[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        const rel = relative(rootDir, full).replaceAll('\\', '/')
        out.push({ path: rel, data: new Uint8Array(readFileSync(full)) })
      }
    }
  }
  walk(rootDir)
  return out
}

describe('sample theme fixtures, css url rewriting, and overlay contrast', () => {
  for (const slug of SAMPLE_THEMES) {
    it(`validates sample package fixture "${slug}" cleanly`, () => {
      const files = loadPackageFiles(join(FIXTURES_DIR, slug))
      const result = validateThemePackage(files)
      expect(result.ok, result.ok ? '' : JSON.stringify(result.error)).toBe(true)
      if (!result.ok) return
      expect(result.pkg.format).toBe(2)
      expect(result.pkg.ignored).toEqual([])
      expect(result.pkg.cssText).not.toBeNull()
      expect(result.pkg.componentProblems).toEqual([])
      expect(result.pkg.componentNotes).toEqual([])
      expect(keepTextOffTrust(result.pkg.cssText!)).toBe(result.pkg.cssText)

      // Check every declared variant's contrast including built-in primary hover defaults, region
      // overlays, and window translucency.
      const theme = result.pkg.theme
      const builtinPrimaryHover: Record<'light' | 'dark', Record<string, string>> = {
        light: {
          'primary-hover-from': 'rgb(0 96 226 / 14%)',
          'primary-hover-to': 'rgb(0 96 226 / 14%)',
        },
        dark: {
          'primary-hover-from': 'rgb(91 154 255 / 23%)',
          'primary-hover-to': 'rgb(91 154 255 / 23%)',
        },
      }
      const fillVariant = (mode: 'light' | 'dark'): Record<string, string> => {
        const own = themeVariant(theme, mode)?.colors ?? {}
        const colors: Record<string, string> = { ...builtinPrimaryHover[mode], ...own }
        for (const [token, from] of themeFallbacks(own)) {
          if (colors[from]) colors[token] = colors[from]
        }
        return colors
      }
      const issues = contrastIssues(
        { light: fillVariant('light'), dark: fillVariant('dark') },
        {
          backgrounds: {
            light: resolveThemeBackgrounds(theme, 'light'),
            dark: resolveThemeBackgrounds(theme, 'dark'),
          },
          window: {
            light: resolveThemeWindow(theme, 'light'),
            dark: resolveThemeWindow(theme, 'dark'),
          },
        },
      ).filter((issue) => THEME_MODES.some((m) => m === issue.mode && theme[m] !== undefined))
      expect(issues).toEqual([])
    })
  }

  it('rewrites relative asset URLs in theme.css and blocks built-in font hijacking', () => {
    const css = `
      @font-face {
        font-family: "Inter Variable";
        src: url("assets/custom.woff2") format("woff2");
      }
      [data-kettu-region="sidebar"] {
        background-image: url("./assets/bg.png");
      }
    `
    expect(
      collectThemeCssAssetRefs(css)
        .map((r) => r.asset)
        .sort(),
    ).toEqual(['assets/bg.png', 'assets/custom.woff2'])
    const rewritten = rewriteThemeCssUrls(css, (asset) => `kettu-theme://demo/${asset}?v=2`)
    expect(rewritten).toContain('kettu-theme://demo/assets/bg.png?v=2')
    expect(rewritten).toContain('kettu-theme://demo/assets/custom.woff2?v=2')
    // Built-in font family name must be neutralized so Protected Surfaces cannot be poisoned.
    expect(rewritten).not.toMatch(/font-family\s*:\s*['"]?Inter Variable['"]?/i)
  })

  it('flags contrast issues when an opaque region overlay reduces text contrast below 4.5:1', () => {
    const baseColors = {
      'bg-app': '#0c1018',
      'bg-sidebar': '#0c1018',
      'text-primary': '#f0f4ff',
    }
    expect(contrastIssues({ light: {}, dark: baseColors })).toEqual([])

    // A bright light overlay over a dark thread background makes light text illegible.
    const issues = contrastIssues(
      { light: {}, dark: baseColors },
      {
        backgrounds: {
          dark: {
            thread: {
              src: 'assets/bg.svg',
              overlay: '#ffffff',
              overlayOpacity: 0.75,
            },
          },
        },
      },
    )
    expect(
      issues.some((i) => i.mode === 'dark' && i.fg === 'text-primary' && i.bg === 'bg-app'),
    ).toBe(true)
  })

  it('falls back primary hover stops to primary-from when a theme omits them', () => {
    const own = {
      'bg-app': '#f7faff',
      'bg-sidebar': '#e9f1fb',
      'primary-from': '#0f4c81',
      'primary-foreground': '#ffffff',
    }
    const fallbacks = Object.fromEntries(themeFallbacks(own))
    expect(fallbacks['primary-to']).toBe('primary-from')
    expect(fallbacks['primary-hover-from']).toBe('primary-from')
    expect(fallbacks['primary-hover-to']).toBe('primary-to')

    const merged: Record<string, string> = {
      'primary-hover-from': 'rgb(0 96 226 / 14%)',
      'primary-hover-to': 'rgb(0 96 226 / 14%)',
      ...own,
    }
    for (const [token, from] of themeFallbacks(own)) {
      if (merged[from]) merged[token] = merged[from]
    }
    expect(contrastIssues({ light: merged, dark: {} })).toEqual([])
  })
})
