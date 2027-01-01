import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MermaidConfig } from '@streamdown/mermaid'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { Theme } from '@shared/themes'

const pluginSpy = vi.hoisted(() => {
  const getMermaidConfigs: Array<MermaidConfig | undefined> = []
  const renderedConfigs: Array<{ id: string; code: string; config: MermaidConfig }> = []
  let nextRenderImpl:
    ((id: string, code: string, config: MermaidConfig) => Promise<{ svg: string }>) | null = null

  const DEFAULT_STREAMDOWN_CONFIG: MermaidConfig = {
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme: 'default',
    fontFamily: 'monospace',
  }

  return {
    getMermaidConfigs,
    renderedConfigs,
    setRenderImpl(
      impl: ((id: string, code: string, config: MermaidConfig) => Promise<{ svg: string }>) | null,
    ) {
      nextRenderImpl = impl
    },
    reset() {
      getMermaidConfigs.length = 0
      renderedConfigs.length = 0
      nextRenderImpl = null
    },
    // Mirrors @streamdown/mermaid@1.0.6 stateless getMermaid(config): calling getMermaid() with
    // no config produces a fresh instance configured with Mermaid's default light theme.
    createMermaidPlugin() {
      return {
        name: 'mermaid' as const,
        type: 'diagram' as const,
        language: 'mermaid',
        getMermaid(config?: MermaidConfig) {
          getMermaidConfigs.push(config)
          let activeConfig: MermaidConfig = {
            ...DEFAULT_STREAMDOWN_CONFIG,
            ...config,
          }
          return {
            initialize(next: MermaidConfig) {
              activeConfig = { ...DEFAULT_STREAMDOWN_CONFIG, ...next }
            },
            async render(id: string, code: string) {
              const snapshot = { ...activeConfig }
              renderedConfigs.push({ id, code, config: snapshot })
              if (nextRenderImpl) {
                return await nextRenderImpl(id, code, snapshot)
              }
              const tv = (snapshot.themeVariables ?? {}) as Record<string, unknown>
              const bg = String(tv.background ?? 'default-light')
              const dark = String(tv.darkMode ?? 'unset')
              return {
                svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" data-theme="${String(snapshot.theme)}" data-dark="${dark}" data-bg="${bg}"><rect width="240" height="120"/></svg>`,
              }
            },
          }
        },
      }
    },
  }
})

vi.mock('@streamdown/mermaid', () => ({
  createMermaidPlugin: () => pluginSpy.createMermaidPlugin(),
}))

import {
  _mermaidRenderForTests,
  buildMermaidConfig,
  createMermaidRenderer,
  getCachedMermaidPicture,
  getMermaidThemeSnapshot,
  invalidateMermaidThemeSnapshot,
  isDocumentDarkMode,
  mermaidCacheKey,
  mermaidThemeKey,
  readMermaidThemeVariables,
  refreshMermaidThemeSnapshot,
  requestMermaidPicture,
  sanitizeMermaidThemeVariables,
  type MermaidPicture,
} from './mermaid-render'

const LIGHT_TOKENS: Record<string, string> = {
  '--bg-app': '#ffffff',
  '--bg-surface': '#ffffff',
  '--bg-subtle': '#f4f4f5',
  '--text-primary': '#383838',
  '--border-default': 'rgb(0 0 0 / 10%)',
  '--border-strong': 'rgb(0 0 0 / 16%)',
  '--diagram-node-bg': '#ffffff',
  '--diagram-node-border': '#d5dae3',
  '--diagram-primary-bg': '#eef4fe',
  '--diagram-primary-border': '#adc9f7',
  '--diagram-primary-ink': '#164999',
  '--diagram-cluster-bg': '#f7f8fa',
  '--diagram-edge': '#9ca5b4',
  '--diagram-label-bg': '#ffffff',
}

const DARK_TOKENS: Record<string, string> = {
  '--bg-app': '#141416',
  '--bg-surface': '#1e1e22',
  '--bg-subtle': '#1c1c1f',
  '--text-primary': '#ececef',
  '--border-default': 'rgb(255 255 255 / 11%)',
  '--border-strong': 'rgb(255 255 255 / 18%)',
  '--diagram-node-bg': '#202026',
  '--diagram-node-border': '#34363f',
  '--diagram-primary-bg': '#1b2538',
  '--diagram-primary-border': '#324d78',
  '--diagram-primary-ink': '#9bc0fb',
  '--diagram-cluster-bg': '#1a1b20',
  '--diagram-edge': '#626977',
  '--diagram-label-bg': '#141416',
}

const CATPPUCCIN_DARK_TOKENS: Record<string, string> = {
  '--bg-app': '#1e1e2e',
  '--bg-surface': '#282839',
  '--bg-subtle': '#313244',
  '--text-primary': '#cdd6f4',
  '--border-default': 'rgb(205 214 244 / 11%)',
  '--border-strong': 'rgb(205 214 244 / 18%)',
  '--control-on': '#89b4fa',
  '--diagram-node-bg': 'var(--bg-surface)',
  '--diagram-node-border': 'var(--border-default)',
  '--diagram-primary-bg': 'color-mix(in srgb, var(--control-on) 12%, var(--bg-surface))',
  '--diagram-primary-border': 'color-mix(in srgb, var(--control-on) 38%, var(--bg-surface))',
  '--diagram-primary-ink': 'var(--text-primary)',
  '--diagram-cluster-bg': 'var(--bg-subtle)',
  '--diagram-edge': 'var(--border-strong)',
  '--diagram-label-bg': 'var(--bg-app)',
}

interface FakeSvgElement {
  attrs: Map<string, string>
  children: FakeSvgElement[]
  getAttribute: (name: string) => string | null
  setAttribute: (name: string, value: string) => void
  removeAttribute: (name: string) => void
  hasAttribute: (name: string) => boolean
  querySelectorAll: () => FakeSvgElement[]
  prepend: (node: FakeSvgElement) => void
  ownerDocument: {
    createElementNS: (_ns: string, tag: string) => FakeSvgElement
  }
  tag: string
}

function makeFakeElement(tag: string, attrs: Record<string, string> = {}): FakeSvgElement {
  const map = new Map(Object.entries(attrs))
  const children: FakeSvgElement[] = []
  const el: FakeSvgElement = {
    tag,
    attrs: map,
    children,
    getAttribute: (name) => map.get(name) ?? null,
    setAttribute: (name, value) => {
      map.set(name, value)
    },
    removeAttribute: (name) => {
      map.delete(name)
    },
    hasAttribute: (name) => map.has(name),
    querySelectorAll: () => [],
    prepend: (node) => {
      children.unshift(node)
    },
    ownerDocument: {
      createElementNS: (_ns, childTag) => makeFakeElement(childTag),
    },
  }
  return el
}

function serializeFakeElement(el: FakeSvgElement): string {
  const attrs = [...el.attrs.entries()].map(([k, v]) => `${k}="${v}"`).join(' ')
  const inner = el.children.map(serializeFakeElement).join('')
  return `<${el.tag}${attrs ? ` ${attrs}` : ''}>${inner}</${el.tag}>`
}

function stubMinimalSvgDom(): void {
  vi.stubGlobal(
    'DOMParser',
    class {
      parseFromString(markup: string) {
        const match = /<svg\b([^>]*)>/i.exec(markup)
        if (!match) {
          return { body: { querySelector: () => null } }
        }
        const attrs: Record<string, string> = {}
        for (const attr of match[1]!.matchAll(/([a-zA-Z0-9:-]+)="([^"]*)"/g)) {
          attrs[attr[1]!] = attr[2]!
        }
        const svg = makeFakeElement('svg', attrs)
        return {
          body: {
            querySelector: (sel: string) => (sel === 'svg' ? svg : null),
          },
        }
      }
    },
  )
  vi.stubGlobal(
    'XMLSerializer',
    class {
      serializeToString(node: FakeSvgElement) {
        return serializeFakeElement(node)
      }
    },
  )
}

function stubDocumentTheme(options: {
  dataTheme?: 'light' | 'dark' | null
  prefersDark?: boolean
  tokens: Record<string, string>
  fontFamily?: string
}) {
  let currentDataTheme = options.dataTheme ?? null
  let currentTokens = { ...options.tokens }
  const root = {
    dataset: {} as Record<string, string | undefined>,
    getAttribute: (name: string) => (name === 'data-theme' ? currentDataTheme : null),
  }
  if (currentDataTheme) root.dataset.theme = currentDataTheme

  const doc = {
    documentElement: root,
    body: {},
    getElementById: () => null,
  }
  const getComputedStyleSpy = vi.fn((el: unknown) => {
    if (el === doc.body) {
      return { fontFamily: options.fontFamily ?? 'Inter, sans-serif' }
    }
    return {
      getPropertyValue: (name: string) => currentTokens[name] ?? '',
    }
  })

  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', {
    matchMedia: (query: string) => ({
      matches: query === '(prefers-color-scheme: dark)' ? Boolean(options.prefersDark) : false,
    }),
  })
  vi.stubGlobal('getComputedStyle', getComputedStyleSpy)

  return {
    getComputedStyleSpy,
    setTheme(nextDataTheme: 'light' | 'dark' | null, nextTokens: Record<string, string>) {
      currentDataTheme = nextDataTheme
      root.dataset.theme = nextDataTheme ?? undefined
      currentTokens = { ...nextTokens }
    },
  }
}

interface RealMermaidModule {
  initialize: (config: MermaidConfig) => void
  mermaidAPI: {
    getConfig: () => { theme?: string; themeVariables?: Record<string, unknown> }
  }
}

let cachedRealMermaid: Promise<RealMermaidModule> | null = null

function loadRealMermaid(): Promise<RealMermaidModule> {
  if (!cachedRealMermaid) {
    cachedRealMermaid = (async () => {
      const streamdownMermaidDir = realpathSync('node_modules/@streamdown/mermaid')
      const requireFromStreamdown = createRequire(`${streamdownMermaidDir}/package.json`)
      const mermaidEntry = requireFromStreamdown.resolve('mermaid')
      const mod = (await import(pathToFileURL(mermaidEntry).href)) as {
        default: RealMermaidModule
      }
      return mod.default
    })()
  }
  return cachedRealMermaid
}

describe('Mermaid theme detection and config selection', () => {
  beforeEach(() => {
    pluginSpy.reset()
    _mermaidRenderForTests.clear()
  })

  afterEach(() => {
    _mermaidRenderForTests.clear()
    vi.unstubAllGlobals()
  })

  it('detects dark mode from data-theme attribute and prefers-color-scheme fallback', () => {
    stubDocumentTheme({ dataTheme: 'dark', prefersDark: false, tokens: DARK_TOKENS })
    expect(isDocumentDarkMode()).toBe(true)

    stubDocumentTheme({ dataTheme: 'light', prefersDark: true, tokens: LIGHT_TOKENS })
    expect(isDocumentDarkMode()).toBe(false)

    stubDocumentTheme({ dataTheme: null, prefersDark: true, tokens: DARK_TOKENS })
    expect(isDocumentDarkMode()).toBe(true)

    stubDocumentTheme({ dataTheme: null, prefersDark: false, tokens: LIGHT_TOKENS })
    expect(isDocumentDarkMode()).toBe(false)
  })

  it('builds dark base config with darkMode=true and dark surface/note/row/grid tokens', () => {
    stubDocumentTheme({ dataTheme: 'dark', tokens: DARK_TOKENS })

    const variables = readMermaidThemeVariables()
    expect(variables.darkMode).toBe(true)
    expect(variables.background).toBe('#141416')
    expect(variables.primaryColor).toBe('#1b2538')
    expect(variables.primaryTextColor).toBe('#9bc0fb')
    expect(variables.textColor).toBe('#ececef')
    expect(variables.noteBkgColor).toBe('#202026')
    expect(variables.noteTextColor).toBe('#ececef')
    expect(variables.attributeBackgroundColorOdd).toBe('#202026')
    expect(variables.attributeBackgroundColorEven).toBe('#1a1b20')
    expect(variables.altSectionBkgColor).toBe('#141416')
    expect(variables.gridColor).toBe('#34363f')
    expect(variables.branchLabelColor).toBe('#ececef')

    const config = buildMermaidConfig(variables)
    expect(config.theme).toBe('base')
    expect(config.themeVariables?.darkMode).toBe(true)
    expect(config.themeVariables?.primaryColor).toBe('#1b2538')
    expect(config.themeVariables?.background).toBe('#141416')
    expect(config.themeVariables?.pie1).toMatch(/^#[0-9a-f]{6}$/)
    expect(config.themeVariables?.cScale0).toMatch(/^#[0-9a-f]{6}$/)
    expect(config.themeVariables?.git0).toMatch(/^#[0-9a-f]{6}$/)
    expect(config.themeCSS).not.toContain('stroke-dasharray')
  })

  it('builds light base config with darkMode=false in light mode', () => {
    stubDocumentTheme({ dataTheme: 'light', tokens: LIGHT_TOKENS })

    const variables = readMermaidThemeVariables()
    expect(variables.darkMode).toBe(false)
    expect(variables.background).toBe('#ffffff')
    expect(variables.primaryColor).toBe('#eef4fe')
    expect(variables.primaryTextColor).toBe('#164999')

    const config = buildMermaidConfig(variables)
    expect(config.theme).toBe('base')
    expect(config.themeVariables?.darkMode).toBe(false)
  })

  it('normalizes custom dark theme color-mix() and translucent rgba tokens and sets darkMode=true', () => {
    stubDocumentTheme({ dataTheme: 'dark', tokens: CATPPUCCIN_DARK_TOKENS })

    const variables = readMermaidThemeVariables()
    expect(variables.darkMode).toBe(true)
    expect(variables.background).toBe('#1e1e2e')
    expect(variables.primaryColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(variables.primaryBorderColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(variables.secondaryColor).toBe('#282839')
    expect(variables.clusterBkg).toBe('#313244')
    expect(variables.lineColor).toBe('rgba(205, 214, 244, 0.18)')
  })

  it('detects dark custom palette by background luminance even when data-theme is light', () => {
    stubDocumentTheme({ dataTheme: 'light', tokens: CATPPUCCIN_DARK_TOKENS })

    const variables = readMermaidThemeVariables()
    expect(variables.darkMode).toBe(true)
    expect(buildMermaidConfig(variables).themeVariables?.darkMode).toBe(true)
  })

  it('falls back to Mermaid dark theme when dark mode is active without resolved CSS tokens', () => {
    stubDocumentTheme({ dataTheme: 'dark', tokens: {} })

    const variables = readMermaidThemeVariables(true)
    expect(variables.darkMode).toBe(true)
    const config = buildMermaidConfig(variables)
    expect(config.theme).toBe('dark')
    expect(config.themeVariables?.darkMode).toBe(true)
  })

  it('infers darkMode in buildMermaidConfig when callers omit darkMode boolean', () => {
    const darkCfg = buildMermaidConfig({
      background: '#141416',
      primaryColor: '#1b2538',
      textColor: '#ececef',
    })
    expect(darkCfg.theme).toBe('base')
    expect(darkCfg.themeVariables?.darkMode).toBe(true)

    const lightCfg = buildMermaidConfig({
      background: '#ffffff',
      primaryColor: '#eef4fe',
      textColor: '#383838',
    })
    expect(lightCfg.theme).toBe('base')
    expect(lightCfg.themeVariables?.darkMode).toBe(false)
  })

  it('preserves boolean darkMode and drops invalid color values in sanitizeMermaidThemeVariables', () => {
    const sanitized = sanitizeMermaidThemeVariables({
      darkMode: true,
      background: '#141416',
      lineColor: 'not-a-color',
      fontFamily: 'sans-serif',
      fontSize: '12px',
    })
    expect(sanitized).toEqual({
      darkMode: true,
      background: '#141416',
      fontFamily: 'sans-serif',
      fontSize: '12px',
    })
    expect(sanitizeMermaidThemeVariables({ darkMode: 'false' }).darkMode).toBe(false)
  })

  it('initializes real Mermaid v11 in dark mode without light-color leaks or khroma errors', async () => {
    const realMermaid = await loadRealMermaid()

    for (const tokens of [DARK_TOKENS, CATPPUCCIN_DARK_TOKENS]) {
      stubDocumentTheme({ dataTheme: 'dark', tokens })
      const variables = readMermaidThemeVariables(true)
      const config = buildMermaidConfig(variables)

      expect(() => realMermaid.initialize(config)).not.toThrow()
      const resolved = realMermaid.mermaidAPI.getConfig().themeVariables ?? {}
      expect(resolved.darkMode).toBe(true)
      expect(resolved.noteBkgColor).toBe(variables.noteBkgColor)
      expect(resolved.noteTextColor).toBe(variables.noteTextColor)
      expect(resolved.attributeBackgroundColorOdd).toBe(variables.attributeBackgroundColorOdd)
      expect(resolved.attributeBackgroundColorEven).toBe(variables.attributeBackgroundColorEven)
      expect(resolved.altSectionBkgColor).toBe(variables.altSectionBkgColor)
      expect(resolved.excludeBkgColor).toBe(variables.excludeBkgColor)
      expect(resolved.gridColor).toBe(variables.gridColor)
      expect(resolved.branchLabelColor).toBe(variables.branchLabelColor)
    }
  })
})

describe('Mermaid plugin config retention across multiple renders and retries', () => {
  beforeEach(() => {
    pluginSpy.reset()
    _mermaidRenderForTests.clear()
    stubMinimalSvgDom()
  })

  afterEach(() => {
    _mermaidRenderForTests.clear()
    vi.unstubAllGlobals()
  })

  it('keeps dark theme config across consecutive diagrams and fallback retries with stateless @streamdown/mermaid', async () => {
    stubDocumentTheme({ dataTheme: 'dark', tokens: DARK_TOKENS })
    const darkVars = readMermaidThemeVariables(true)
    const darkKey = mermaidThemeKey(darkVars)

    const first = await requestMermaidPicture({
      code: 'flowchart TD\n  A[Start] --> B[End]',
      themeKey: darkKey,
      variables: darkVars,
    }).promise
    expect('error' in first).toBe(false)

    // Second distinct diagram under the same dark themeKey must NOT fall back to getMermaid()
    // with @streamdown/mermaid@1.0.6's default light theme.
    const second = await requestMermaidPicture({
      code: 'flowchart LR\n  C[Build] --> D[Deploy]',
      themeKey: darkKey,
      variables: darkVars,
    }).promise
    expect('error' in second).toBe(false)

    // Also verify syntax-fallback retry keeps the exact dark config on the second render attempt.
    let retryAttempts = 0
    pluginSpy.setRenderImpl(async (id, code, config) => {
      void id
      retryAttempts += 1
      if (retryAttempts === 1 && code.includes('@bot]')) {
        throw new Error("Parse error on line 2: got 'LINK_ID'")
      }
      const tv = (config.themeVariables ?? {}) as Record<string, unknown>
      return {
        svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" data-theme="${String(config.theme)}" data-dark="${String(tv.darkMode)}" data-bg="${String(tv.background)}"><rect width="240" height="120"/></svg>`,
      }
    })
    const third = await requestMermaidPicture({
      code: 'flowchart TD\n  U[Ping<br/>@bot] --> V[Done]',
      themeKey: darkKey,
      variables: darkVars,
    }).promise
    expect('error' in third).toBe(false)

    // Every getMermaid call must carry an explicit config (never undefined).
    expect(pluginSpy.getMermaidConfigs).toHaveLength(1)
    expect(pluginSpy.getMermaidConfigs[0]?.theme).toBe('base')
    expect(pluginSpy.getMermaidConfigs[0]?.themeVariables?.darkMode).toBe(true)

    // Every single render (1st, 2nd, failed 3rd, retried 3rd) used Kettu's dark config.
    expect(pluginSpy.renderedConfigs).toHaveLength(4)
    for (const rendered of pluginSpy.renderedConfigs) {
      expect(rendered.config.theme).toBe('base')
      expect(rendered.config.themeVariables?.darkMode).toBe(true)
      expect(rendered.config.themeVariables?.background).toBe('#141416')
    }

    if (!('error' in second)) {
      expect(second.xml).toContain('data-dark="true"')
      expect(second.xml).toContain('data-bg="#141416"')
    }
    if (!('error' in third)) {
      expect(third.xml).toContain('data-dark="true"')
      expect(third.xml).toContain('data-bg="#141416"')
    }
  })

  it('re-initializes Mermaid and isolates cache entries when switching light <-> dark <-> custom dark', async () => {
    const code = 'flowchart TD\n  A --> B'
    const env = stubDocumentTheme({ dataTheme: 'light', tokens: LIGHT_TOKENS })

    const lightVars = readMermaidThemeVariables(false)
    const lightKey = mermaidThemeKey(lightVars)
    const lightPic = await requestMermaidPicture({
      code,
      themeKey: lightKey,
      variables: lightVars,
    }).promise
    expect('error' in lightPic).toBe(false)
    expect(getCachedMermaidPicture(code, lightKey)).toEqual(lightPic)

    // Switch to built-in dark theme: must miss light cache and render with dark config.
    env.setTheme('dark', DARK_TOKENS)
    const darkVars = readMermaidThemeVariables(true)
    const darkKey = mermaidThemeKey(darkVars)
    expect(darkKey).not.toBe(lightKey)
    expect(getCachedMermaidPicture(code, darkKey)).toBeUndefined()

    const darkPic = await requestMermaidPicture({
      code,
      themeKey: darkKey,
      variables: darkVars,
    }).promise
    expect('error' in darkPic).toBe(false)
    expect(darkPic).not.toEqual(lightPic)
    expect(getCachedMermaidPicture(code, darkKey)).toEqual(darkPic)

    // Switch to custom dark theme: distinct cache key and fresh config.
    env.setTheme('dark', CATPPUCCIN_DARK_TOKENS)
    const customDarkVars = readMermaidThemeVariables(true)
    const customDarkKey = mermaidThemeKey(customDarkVars)
    expect(customDarkKey).not.toBe(darkKey)
    expect(getCachedMermaidPicture(code, customDarkKey)).toBeUndefined()

    const customDarkPic = await requestMermaidPicture({
      code,
      themeKey: customDarkKey,
      variables: customDarkVars,
    }).promise
    expect('error' in customDarkPic).toBe(false)
    expect(pluginSpy.getMermaidConfigs).toHaveLength(3)
    expect(
      pluginSpy.renderedConfigs.map((entry) => entry.config.themeVariables?.background),
    ).toEqual(['#ffffff', '#141416', '#1e1e2e'])

    // Switching back to built-in dark or light serves each mode's isolated cached SVG.
    expect(getCachedMermaidPicture(code, darkKey)).toEqual(darkPic)
    expect(getCachedMermaidPicture(code, lightKey)).toEqual(lightPic)
  })
})

describe('Mermaid cache keying and theme-change invalidation', () => {
  afterEach(() => {
    _mermaidRenderForTests.clear()
    vi.unstubAllGlobals()
  })

  it('produces distinct theme and cache keys across dark/light, custom palettes, and fonts', () => {
    const code = 'flowchart TD\n  A --> B'
    const lightEmptyKey = mermaidThemeKey({ darkMode: false, fontFamily: 'sans-serif' })
    const darkEmptyKey = mermaidThemeKey({ darkMode: true, fontFamily: 'sans-serif' })
    expect(lightEmptyKey).not.toBe(darkEmptyKey)
    expect(mermaidCacheKey(code, lightEmptyKey)).not.toBe(mermaidCacheKey(code, darkEmptyKey))
    expect(mermaidCacheKey(code, lightEmptyKey, { room: 512 })).not.toBe(
      mermaidCacheKey(code, lightEmptyKey, { room: 1024 }),
    )

    stubDocumentTheme({ dataTheme: 'dark', tokens: DARK_TOKENS, fontFamily: 'Inter, sans-serif' })
    const keyDarkInter = mermaidThemeKey(readMermaidThemeVariables(true))
    stubDocumentTheme({
      dataTheme: 'dark',
      tokens: DARK_TOKENS,
      fontFamily: 'Georgia, serif',
    })
    const keyDarkGeorgia = mermaidThemeKey(readMermaidThemeVariables(true))
    expect(keyDarkInter).not.toBe(keyDarkGeorgia)
  })

  it('invalidates memoized theme snapshot on dark/light switch, theme/styleKey change, and explicit invalidation', () => {
    const env = stubDocumentTheme({ dataTheme: 'light', tokens: LIGHT_TOKENS })
    const fonts = DEFAULT_SETTINGS.appearance.fonts

    const snap1 = getMermaidThemeSnapshot(false, null, fonts, '0:0')
    const snap2 = getMermaidThemeSnapshot(false, null, fonts, '0:0')
    expect(snap2).toBe(snap1)
    expect(snap1.variables.darkMode).toBe(false)
    expect(env.getComputedStyleSpy).toHaveBeenCalledTimes(2) // documentElement + body

    // Live switch to dark mode invalidates snapshot and re-reads dark tokens.
    env.setTheme('dark', DARK_TOKENS)
    const snapDark = getMermaidThemeSnapshot(true, null, fonts, '0:0')
    expect(snapDark).not.toBe(snap1)
    expect(snapDark.variables.darkMode).toBe(true)
    expect(snapDark.variables.background).toBe('#141416')
    expect(snapDark.themeKey).not.toBe(snap1.themeKey)

    // Custom theme CSS update bumps styleKey and invalidates snapshot even in same dark mode.
    env.setTheme('dark', CATPPUCCIN_DARK_TOKENS)
    const snapCustom = getMermaidThemeSnapshot(true, null, fonts, '1:1')
    expect(snapCustom.variables.background).toBe('#1e1e2e')
    expect(snapCustom.themeKey).not.toBe(snapDark.themeKey)

    // Switching Theme object reference invalidates snapshot.
    const fakeTheme = { kettuTheme: 2, name: 'Custom Dark' } as unknown as Theme
    const snapThemeObj = getMermaidThemeSnapshot(true, fakeTheme, fonts, '1:1')
    expect(snapThemeObj).not.toBe(snapCustom)

    // Explicit invalidation and refresh re-read live CSS tokens even with identical args.
    env.setTheme('dark', DARK_TOKENS)
    invalidateMermaidThemeSnapshot()
    const snapInvalidated = getMermaidThemeSnapshot(true, fakeTheme, fonts, '1:1')
    expect(snapInvalidated.variables.background).toBe('#141416')

    env.setTheme('dark', CATPPUCCIN_DARK_TOKENS)
    const snapRefreshed = refreshMermaidThemeSnapshot(true, fakeTheme, fonts, '1:1')
    expect(snapRefreshed.variables.background).toBe('#1e1e2e')
  })

  it('isolates cached pictures by themeKey in createMermaidRenderer', async () => {
    const renders: string[] = []
    const renderer = createMermaidRenderer({
      renderSvg: async (_id, code, variables) => {
        renders.push(`${String(variables.darkMode)}:${code}`)
        return { svg: `${String(variables.darkMode)}:${code}` }
      },
      toPicture: (svg, background): MermaidPicture => ({
        url: `data:image/svg+xml,${encodeURIComponent(svg)}`,
        width: 200,
        xml: `${svg}|${background}`,
      }),
      schedule: (run) => {
        queueMicrotask(run)
        return () => {}
      },
    })

    const code = 'flowchart TD\n  A --> B'
    const lightVars = { darkMode: false, background: '#ffffff' }
    const darkVars = { darkMode: true, background: '#141416' }
    const lightKey = mermaidThemeKey(lightVars)
    const darkKey = mermaidThemeKey(darkVars)

    const lightResult = await renderer.request({ code, themeKey: lightKey, variables: lightVars })
      .promise
    const darkResult = await renderer.request({ code, themeKey: darkKey, variables: darkVars })
      .promise

    expect(renders).toEqual([`false:${code}`, `true:${code}`])
    expect(lightResult).not.toEqual(darkResult)
    expect(renderer.getCached(code, lightKey)).toEqual(lightResult)
    expect(renderer.getCached(code, darkKey)).toEqual(darkResult)
  })
})
