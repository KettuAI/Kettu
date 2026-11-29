import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createMermaidPlugin } from '@streamdown/mermaid'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildMermaidConfig,
  readMermaidThemeVariables,
  sanitizeMermaidThemeVariables,
} from './mermaid-render'

function parseInstalledThemeDiagramTokens(): Record<string, string> {
  const css = readFileSync(resolve(__dirname, '../../../styles/tokens.css'), 'utf8')
  const blockMatch =
    /:root\[data-installed-theme\],\s*\[data-installed-theme\]\s*\[data-theme\]\s*\{([\s\S]*?)\n\}/.exec(
      css,
    )
  if (!blockMatch) {
    throw new Error('Could not locate :root[data-installed-theme] block in tokens.css')
  }
  const tokens: Record<string, string> = {}
  for (const match of blockMatch[1]!.matchAll(/(--diagram-[a-z-]+)\s*:\s*([^;]+);/g)) {
    tokens[match[1]!] = match[2]!.trim()
  }
  return tokens
}

function stubThemeTokens(tokens: Record<string, string>): void {
  const doc = { documentElement: {}, body: {} }
  vi.stubGlobal('document', doc)
  vi.stubGlobal('getComputedStyle', (el: unknown) => {
    if (el === doc.body) return { fontFamily: 'Inter, sans-serif' }
    return { getPropertyValue: (name: string) => tokens[name] ?? '' }
  })
}

describe('Mermaid theme color normalization (real @streamdown/mermaid + khroma)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reproduces khroma failure on raw color-mix() and succeeds after normalization', () => {
    const plugin = createMermaidPlugin()

    // Sanity check: raw color-mix() indeed fails in real Mermaid/khroma (issue #3212).
    expect(() =>
      plugin.getMermaid({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'base',
        themeVariables: {
          background: '#ffffff',
          mainBkg: 'color-mix(in srgb, #a3441c 12%, #ffffff)',
          primaryColor: 'color-mix(in srgb, #a3441c 12%, #ffffff)',
        },
      }),
    ).toThrow('Unsupported color format')

    // Exact Chromium-computed tokens under an installed theme (issue #3212).
    stubThemeTokens({
      '--bg-app': '#faf8f6',
      '--bg-surface': '#ffffff',
      '--bg-subtle': '#f4f0ec',
      '--text-primary': '#1c1917',
      '--border-default': '#e4dcd5',
      '--border-strong': '#c6b8ac',
      '--diagram-node-bg': '#ffffff',
      '--diagram-node-border': '#e4dcd5',
      '--diagram-primary-bg': 'color-mix(in srgb, #a3441c 12%, #ffffff)',
      '--diagram-primary-border': 'color-mix(in srgb, #a3441c 38%, #ffffff)',
      '--diagram-primary-ink': '#1c1917',
      '--diagram-cluster-bg': '#f4f0ec',
      '--diagram-edge': '#c6b8ac',
      '--diagram-label-bg': '#faf8f6',
    })

    const variables = readMermaidThemeVariables()
    expect(variables.primaryColor).toBe('#f4e9e4')
    expect(variables.mainBkg).toBe('#f4e9e4')
    expect(variables.primaryBorderColor).toBe('#dcb8a9')
    expect(variables.nodeBorder).toBe('#dcb8a9')
    for (const [key, value] of Object.entries(variables)) {
      if (key === 'fontFamily' || key === 'fontSize') continue
      expect(value).toMatch(/^#[0-9a-f]{6}$|^rgba\(\d+, \d+, \d+, (?:0|0?\.\d+)\)$/)
    }

    const config = buildMermaidConfig(variables)
    expect(() => plugin.getMermaid(config)).not.toThrow()
  })

  it('normalizes the actual :root[data-installed-theme] --diagram-* rules from tokens.css', () => {
    const diagramRules = parseInstalledThemeDiagramTokens()
    expect(diagramRules['--diagram-primary-bg']).toContain('color-mix(')
    expect(diagramRules['--diagram-primary-border']).toContain('color-mix(')

    // Combine real tokens.css rules with a custom theme using modern oklch() & space rgb() colors.
    stubThemeTokens({
      '--control-on': 'oklch(0.55 0.16 40)',
      '--bg-app': 'oklch(0.98 0.005 80)',
      '--bg-surface': '#ffffff',
      '--bg-subtle': 'oklab(0.95 -0.002 0.008)',
      '--text-primary': 'rgb(28 25 23)',
      '--border-default': 'rgb(28 25 23 / 14%)',
      '--border-strong': 'rgb(28 25 23 / 28%)',
      ...diagramRules,
    })

    const variables = readMermaidThemeVariables()
    expect(variables.primaryColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(variables.primaryBorderColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(variables.secondaryBorderColor).toBe('rgba(28, 25, 23, 0.14)')
    expect(variables.lineColor).toBe('rgba(28, 25, 23, 0.28)')

    const plugin = createMermaidPlugin()
    expect(() => plugin.getMermaid(buildMermaidConfig(variables))).not.toThrow()
  })

  it('sanitizes translucent color-mix, nested color-mix, color(srgb ...), and empty values in buildMermaidConfig', () => {
    const rawVariables = {
      background: 'color(srgb 0.98 0.97 0.96)',
      mainBkg: 'color-mix(in srgb, #a3441c 12%, transparent)',
      primaryColor: 'color-mix(in srgb, color-mix(in srgb, #a3441c 50%, #000000) 30%, #ffffff)',
      secondaryColor: 'oklch(0.95 0.01 80 / 0.85)',
      tertiaryColor: 'oklab(0.92 0.01 -0.01 / 60%)',
      primaryBorderColor: 'color(srgb 0.639216 0.266667 0.109804 / 0.38)',
      secondaryBorderColor: '',
      lineColor: 'not-a-real-color',
      fontFamily: 'Inter, sans-serif',
      fontSize: '12px',
    }

    const sanitized = sanitizeMermaidThemeVariables(rawVariables)
    expect(sanitized.background).toBe('#faf7f5')
    expect(sanitized.mainBkg).toBe('rgba(163, 68, 28, 0.12)')
    expect(sanitized.primaryColor).toBe('#cbbdb7')
    expect(sanitized.primaryBorderColor).toBe('rgba(163, 68, 28, 0.38)')
    expect(sanitized.secondaryBorderColor).toBeUndefined()
    expect(sanitized.lineColor).toBeUndefined()
    expect(sanitized.fontFamily).toBe('Inter, sans-serif')
    expect(sanitized.fontSize).toBe('12px')

    const plugin = createMermaidPlugin()
    expect(() => plugin.getMermaid(buildMermaidConfig(rawVariables))).not.toThrow()
  })
})
