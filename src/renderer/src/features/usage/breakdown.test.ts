import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { parseColor, type Rgba, type ThemeMode } from '@shared/themes'
import type { TokenParts, UsageSummary } from '@shared/usage'
import { PART_COLOR } from './plot'
import { seriesColor, type Figures } from './model'

// Zustand 5's SSR hook reads getInitialState() instead of live state; read live state for SSR tests.
vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>()
  return {
    ...actual,
    create: ((...args: unknown[]) => {
      const wrap = (store: unknown) => {
        const api = store as { getState: () => unknown }
        const bound = (selector?: (s: unknown) => unknown) =>
          selector ? selector(api.getState()) : api.getState()
        return Object.assign(bound, store)
      }
      const result = (actual.create as (...a: unknown[]) => unknown)(...args)
      if (typeof result === 'function') {
        if ('getState' in result) return wrap(result)
        return (...innerArgs: unknown[]) =>
          wrap((result as (...a: unknown[]) => unknown)(...innerArgs))
      }
      return result
    }) as typeof actual.create,
  }
})

const RENDERER_SRC = path.resolve(import.meta.dirname, '../..')

function stubGlobals() {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  })
  const neverSettle = new Promise(() => {})
  vi.stubGlobal('window', {
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    kettu: {
      platform: 'darwin',
      client: 'desktop',
      systemLocale: 'en',
      hostPlatform: () => 'darwin',
      agents: {
        request: vi.fn(() => neverSettle),
        onEvent: () => () => {},
        onConnection: () => () => {},
      },
      hosts: {
        request: vi.fn(() => neverSettle),
        onChanged: () => () => {},
        onSession: () => () => {},
        status: vi.fn(() => neverSettle),
      },
      settings: {
        get: vi.fn(() => neverSettle),
        update: vi.fn(() => neverSettle),
        onChanged: () => () => {},
      },
    },
  })
}

function makeParts(overrides: Partial<TokenParts> = {}): TokenParts {
  return {
    input: 1000,
    output: 500,
    reasoning: 200,
    cacheRead: 3000,
    cacheWrite: 400,
    requests: 5,
    turns: 3,
    cost: 1.25,
    unpricedTokens: 0,
    cacheSaved: 0.4,
    ...overrides,
  }
}

function makeFacts(parts: TokenParts = makeParts()): Figures {
  const tokens = parts.input + parts.output + parts.reasoning + parts.cacheRead + parts.cacheWrite
  return {
    total: tokens,
    tokens,
    parts,
    days: 1,
    activeDays: 1,
    average: tokens,
    peak: { day: 0, total: tokens },
    cacheShare: 0.5,
    priced: parts.cost !== null,
  }
}

function makeSummary(overrides: Partial<UsageSummary> = {}): UsageSummary {
  return {
    days: [],
    clock: [],
    models: [],
    projects: [],
    sources: {},
    first: 0,
    agents: ['claude-code', 'codex'],
    pricesAsOf: '2026-11-01',
    ...overrides,
  }
}

function donutStrokes(html: string): string[] {
  return [...html.matchAll(/<circle\b[^>]*\bstroke="([^"]*)"/g)].map((m) => m[1]!)
}

function legendBackgrounds(html: string): string[] {
  const tbody = /<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? ''
  return [...tbody.matchAll(/<i\b[^>]*style="background:([^";]+)"/g)].map((m) => m[1]!.trim())
}

interface CssRule {
  selector: string
  atRule: string | null
  declarations: Map<string, string>
}

const normalize = (value: string) => value.replace(/\s+/g, ' ').trim()

function parseRules(css: string, atRule: string | null = null): CssRule[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules: CssRule[] = []
  let position = 0
  for (;;) {
    const open = stripped.indexOf('{', position)
    if (open === -1) return rules
    let depth = 1
    let close = open + 1
    for (; close < stripped.length && depth > 0; close++) {
      if (stripped[close] === '{') depth++
      else if (stripped[close] === '}') depth--
    }
    const prelude = normalize(stripped.slice(position, open).replace(/"/g, "'"))
    const body = stripped.slice(open + 1, close - 1)
    if (prelude.startsWith('@')) {
      rules.push(...parseRules(body, prelude))
    } else {
      const declarations = new Map<string, string>()
      for (const match of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) {
        declarations.set(match[1]!, normalize(match[2]!))
      }
      rules.push({ selector: prelude, atRule, declarations })
    }
    position = close
  }
}

function findRule(rules: CssRule[], selector: string, atRule: string | null = null): CssRule {
  const rule = rules.find((entry) => entry.atRule === atRule && entry.selector === selector)
  if (!rule) throw new Error(`Missing CSS rule: ${atRule ?? ''} ${selector}`.trim())
  return rule
}

function resolveTokenColor(expr: string, tokens: Map<string, string>, depth = 0): Rgba {
  if (depth > 16) throw new Error(`Circular token reference: ${expr}`)
  const trimmed = normalize(expr)
  const varRef = /^var\((--[\w-]+)\)$/.exec(trimmed)
  if (varRef) {
    const next = tokens.get(varRef[1]!)
    if (!next) throw new Error(`Unresolved token: ${varRef[1]}`)
    return resolveTokenColor(next, tokens, depth + 1)
  }
  const parsed = parseColor(trimmed)
  if (!parsed) throw new Error(`Unsupported color value: ${trimmed}`)
  return parsed
}

function rgbToOklab({ r, g, b }: Rgba): [number, number, number] {
  const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  const lr = linear(r)
  const lg = linear(g)
  const lb = linear(b)
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

function oklabDistance(a: Rgba, b: Rgba): number {
  const [l1, a1, b1] = rgbToOklab(a)
  const [l2, a2, b2] = rgbToOklab(b)
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2)
}

function oklabChroma(color: Rgba): number {
  const [, a, b] = rgbToOklab(color)
  return Math.hypot(a, b)
}

// Official Paper theme series and neutral tokens from KettuAI/themes (themes/paper.json).
const PAPER_THEME: Record<ThemeMode, Record<string, string>> = {
  light: {
    '--bg-surface': '#ffffff',
    '--heat-hue': '#55534c',
    '--agent-other': 'oklch(0.8 0.008 85)',
    '--context-1': 'oklch(0.52 0.09 250)',
    '--context-2': 'oklch(0.56 0.07 190)',
    '--context-3': 'oklch(0.52 0.09 310)',
    '--context-4': 'oklch(0.68 0.11 75)',
    '--context-5': 'oklch(0.56 0.09 155)',
    '--context-6': 'oklch(0.56 0.1 25)',
  },
  dark: {
    '--bg-surface': '#262521',
    '--heat-hue': '#bab7ad',
    '--agent-other': 'oklch(0.46 0.008 85)',
    '--context-1': 'oklch(0.72 0.08 250)',
    '--context-2': 'oklch(0.74 0.06 190)',
    '--context-3': 'oklch(0.72 0.08 310)',
    '--context-4': 'oklch(0.78 0.1 75)',
    '--context-5': 'oklch(0.74 0.08 155)',
    '--context-6': 'oklch(0.74 0.09 25)',
  },
}

describe('BreakdownCard multi-hue palette (#3284)', () => {
  let BreakdownCard: typeof import('./breakdown').BreakdownCard
  let useAgentsStore: typeof import('@renderer/stores/agents').useAgentsStore

  beforeAll(async () => {
    stubGlobals()
    ;({ BreakdownCard } = await import('./breakdown'))
    ;({ useAgentsStore } = await import('@renderer/stores/agents'))
    useAgentsStore.setState({ order: ['claude-code', 'codex', 'pi'] })
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  it('assigns distinct --series-* tokens to model donut slices and legend dots', () => {
    const summary = makeSummary({
      models: [
        { agentId: 'claude-code', model: 'claude-opus-4-6', ...makeParts({ input: 8000 }) },
        { agentId: 'codex', model: 'gpt-5.4', ...makeParts({ input: 4000 }) },
      ],
    })

    const html = renderToStaticMarkup(
      createElement(BreakdownCard, {
        summary,
        facts: makeFacts(),
        agent: 'all',
        metric: 'tokens',
        scope: 'computer',
        kind: 'tokens',
      }),
    )

    const expected = ['var(--series-1)', 'var(--series-2)']
    expect(donutStrokes(html)).toEqual(expected)
    expect(legendBackgrounds(html)).toEqual(expected)
    expect(html).not.toContain('var(--share-1)')
    expect(html).not.toContain('var(--share-2)')
  })

  it('covers all 6 un-folded rows and keeps folded "other" slices subtle via --share-rest', () => {
    const sixModels = makeSummary({
      models: Array.from({ length: 6 }, (_, i) => ({
        agentId: 'claude-code',
        model: `model-${i + 1}`,
        ...makeParts({ input: (10 - i) * 1000 }),
      })),
    })

    const sixHtml = renderToStaticMarkup(
      createElement(BreakdownCard, {
        summary: sixModels,
        facts: makeFacts(),
        agent: 'all',
        metric: 'tokens',
        scope: 'computer',
        kind: 'tokens',
      }),
    )

    const sixExpected = [
      'var(--series-1)',
      'var(--series-2)',
      'var(--series-3)',
      'var(--series-4)',
      'var(--series-5)',
      'var(--series-6)',
    ]
    expect(donutStrokes(sixHtml)).toEqual(sixExpected)
    expect(legendBackgrounds(sixHtml)).toEqual(sixExpected)

    const sevenModels = makeSummary({
      models: Array.from({ length: 7 }, (_, i) => ({
        agentId: 'claude-code',
        model: `model-${i + 1}`,
        ...makeParts({ input: (10 - i) * 1000 }),
      })),
    })

    const sevenHtml = renderToStaticMarkup(
      createElement(BreakdownCard, {
        summary: sevenModels,
        facts: makeFacts(),
        agent: 'all',
        metric: 'tokens',
        scope: 'computer',
        kind: 'tokens',
      }),
    )

    const foldedExpected = [
      'var(--series-1)',
      'var(--series-2)',
      'var(--series-3)',
      'var(--series-4)',
      'var(--series-5)',
      'var(--share-rest)',
    ]
    expect(donutStrokes(sevenHtml)).toEqual(foldedExpected)
    expect(legendBackgrounds(sevenHtml)).toEqual(foldedExpected)
  })

  it('uses distinct --series-* hues for project grouping and preserves agent and type colors', () => {
    const summary = makeSummary({
      // Codex has more usage than Claude Code so the agent grouping must follow agent order,
      // not rank order (codex is index 1 -> --series-2, claude-code is index 0 -> --series-1).
      models: [
        { agentId: 'codex', model: 'gpt-5.4', ...makeParts({ input: 9000 }) },
        { agentId: 'claude-code', model: 'claude-opus-4-6', ...makeParts({ input: 3000 }) },
      ],
      projects: [
        {
          agentId: 'claude-code',
          project: '/work/alpha',
          scratch: false,
          ...makeParts({ input: 5000 }),
        },
        {
          agentId: 'codex',
          project: '/work/beta',
          scratch: false,
          ...makeParts({ input: 3000 }),
        },
        {
          agentId: 'codex',
          project: '/work/gamma',
          scratch: false,
          ...makeParts({ input: 1000 }),
        },
      ],
    })

    const projectHtml = renderToStaticMarkup(
      createElement(BreakdownCard, {
        summary,
        facts: makeFacts(),
        agent: 'all',
        metric: 'tokens',
        scope: 'computer',
        kind: 'tokens',
        defaultGrouping: 'project',
      }),
    )

    const projectExpected = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)']
    expect(donutStrokes(projectHtml)).toEqual(projectExpected)
    expect(legendBackgrounds(projectHtml)).toEqual(projectExpected)

    const agentHtml = renderToStaticMarkup(
      createElement(BreakdownCard, {
        summary,
        facts: makeFacts(),
        agent: 'all',
        metric: 'tokens',
        scope: 'computer',
        kind: 'tokens',
        defaultGrouping: 'agent',
      }),
    )
    const agentExpected = ['var(--series-2)', 'var(--series-1)']
    expect(donutStrokes(agentHtml)).toEqual(agentExpected)
    expect(legendBackgrounds(agentHtml)).toEqual(agentExpected)

    const typeHtml = renderToStaticMarkup(
      createElement(BreakdownCard, {
        summary,
        facts: makeFacts(),
        agent: 'all',
        metric: 'tokens',
        scope: 'computer',
        kind: 'tokens',
        defaultGrouping: 'type',
      }),
    )
    const partExpected = [
      PART_COLOR.cacheRead,
      PART_COLOR.cacheWrite,
      PART_COLOR.input,
      PART_COLOR.output,
      PART_COLOR.reasoning,
    ]
    expect(donutStrokes(typeHtml)).toEqual(partExpected)
    expect(legendBackgrounds(typeHtml)).toEqual(partExpected)
  })

  it('wraps seriesColor safely across all 6 series tokens', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(seriesColor)).toEqual([
      'var(--series-1)',
      'var(--series-2)',
      'var(--series-3)',
      'var(--series-4)',
      'var(--series-5)',
      'var(--series-6)',
      'var(--series-1)',
    ])
  })

  it('offers expand/collapse for 7+ items and lists every row when expanded with drill-down controls', () => {
    const eightModels = makeSummary({
      models: Array.from({ length: 8 }, (_, i) => ({
        agentId: 'claude-code',
        model: `model-${i + 1}`,
        ...makeParts({ input: (12 - i) * 1000 }),
      })),
    })

    const collapsedHtml = renderToStaticMarkup(
      createElement(BreakdownCard, {
        summary: eightModels,
        facts: makeFacts(),
        agent: 'all',
        metric: 'tokens',
        scope: 'computer',
        kind: 'tokens',
        onDrillModel: () => {},
      }),
    )
    expect(collapsedHtml).toContain('k-u-bd__toggle')
    expect(collapsedHtml).toContain('aria-expanded="false"')
    expect(collapsedHtml).toContain('model-5')
    expect(collapsedHtml).not.toContain('model-6')
    expect(collapsedHtml).toContain('k-u-bd__drill')

    const expandedHtml = renderToStaticMarkup(
      createElement(BreakdownCard, {
        summary: eightModels,
        facts: makeFacts(),
        agent: 'all',
        metric: 'tokens',
        scope: 'computer',
        kind: 'tokens',
        defaultExpanded: true,
        selectedModel: 'model-7',
        onDrillModel: () => {},
      }),
    )
    expect(expandedHtml).toContain('aria-expanded="true"')
    expect(expandedHtml).toContain('k-u-bd__toggle-icon')
    expect(expandedHtml).toContain('model-6')
    expect(expandedHtml).toContain('model-7')
    expect(expandedHtml).toContain('model-8')
    expect(expandedHtml).toContain('data-selected="true"')
    // Donut stays compact at top 5 + rest while the expanded table lists all 8 rows.
    expect(donutStrokes(expandedHtml)).toHaveLength(6)
    expect(legendBackgrounds(expandedHtml)).toHaveLength(8)

    const sevenProjects = makeSummary({
      projects: Array.from({ length: 7 }, (_, i) => ({
        agentId: 'claude-code',
        project: i === 6 ? null : `/work/proj-${i + 1}`,
        scratch: false,
        ...makeParts({ input: (10 - i) * 1000 }),
      })),
    })

    const expandedProjectsHtml = renderToStaticMarkup(
      createElement(BreakdownCard, {
        summary: sevenProjects,
        facts: makeFacts(),
        agent: 'all',
        metric: 'tokens',
        scope: 'computer',
        kind: 'tokens',
        defaultGrouping: 'project',
        defaultExpanded: true,
        selectedProject: '',
        onDrillProject: () => {},
      }),
    )
    expect(expandedProjectsHtml).toContain('aria-expanded="true"')
    expect(expandedProjectsHtml).toContain('proj-6')
    expect(expandedProjectsHtml).toContain('No project')
    expect(expandedProjectsHtml).toContain('data-selected="true"')
    expect(legendBackgrounds(expandedProjectsHtml)).toHaveLength(7)
  })
})

describe('tokens.css breakdown series hues across built-in and Paper themes', () => {
  const tokenRules = parseRules(readFileSync(path.join(RENDERER_SRC, 'styles/tokens.css'), 'utf8'))
  const lightBase = findRule(tokenRules, ":root, [data-theme='light']").declarations
  const darkBase = findRule(tokenRules, "[data-theme='dark']").declarations
  const installedBlock = findRule(
    tokenRules,
    ':root[data-installed-theme], [data-installed-theme] [data-theme]',
  ).declarations
  const sharedRoles = findRule(tokenRules, ':root, [data-theme]').declarations

  it('maps installed themes --series-1..6 to --context-1..6 and removes monochrome --share-1..5', () => {
    for (let i = 1; i <= 6; i++) {
      expect(installedBlock.get(`--series-${i}`)).toBe(`var(--context-${i})`)
    }
    expect(sharedRoles.get('--share-rest')).toBe('var(--agent-other)')
    for (let i = 1; i <= 5; i++) {
      expect(sharedRoles.has(`--share-${i}`)).toBe(false)
    }
  })

  it('keeps top breakdown hues clearly distinct from each other and from neutral "other" in built-in and Paper themes', () => {
    const cases: { name: string; mode: ThemeMode; installed?: Record<string, string> }[] = [
      { name: 'built-in light', mode: 'light' },
      { name: 'built-in dark', mode: 'dark' },
      { name: 'paper light', mode: 'light', installed: PAPER_THEME.light },
      { name: 'paper dark', mode: 'dark', installed: PAPER_THEME.dark },
    ]

    for (const { name, mode, installed } of cases) {
      const tokens = new Map<string, string>([
        ...lightBase,
        ...(mode === 'dark' ? darkBase : []),
        ...sharedRoles,
        ...(installed ? [...installedBlock, ...Object.entries(installed)] : []),
      ])

      const topFive = [1, 2, 3, 4, 5].map((i) => resolveTokenColor(`var(--series-${i})`, tokens))
      const rest = resolveTokenColor('var(--share-rest)', tokens)

      // Top two series must be clearly distinguishable chromatic colors (never near-identical grays).
      expect(oklabChroma(topFive[0]!), `${name}: series-1 chroma`).toBeGreaterThan(0.05)
      expect(oklabChroma(topFive[1]!), `${name}: series-2 chroma`).toBeGreaterThan(0.05)
      expect(
        oklabDistance(topFive[0]!, topFive[1]!),
        `${name}: series-1 vs series-2`,
      ).toBeGreaterThan(0.07)

      // Every pair among the top 5 must stay distinct.
      for (let i = 0; i < topFive.length; i++) {
        for (let j = i + 1; j < topFive.length; j++) {
          expect(
            oklabDistance(topFive[i]!, topFive[j]!),
            `${name}: series-${i + 1} vs series-${j + 1}`,
          ).toBeGreaterThan(0.04)
        }
      }

      // The folded "other" slice remains neutral and separated from the top 5 series.
      expect(oklabChroma(rest), `${name}: share-rest stays neutral`).toBeLessThan(0.02)
      for (let i = 0; i < topFive.length; i++) {
        expect(
          oklabDistance(topFive[i]!, rest),
          `${name}: series-${i + 1} vs share-rest`,
        ).toBeGreaterThan(0.14)
      }
    }
  })
})
