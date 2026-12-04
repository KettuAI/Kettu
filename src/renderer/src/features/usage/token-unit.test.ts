import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsPatch, type TokenUnit } from '@shared/settings'
import type { TokenParts, UsageSummary } from '@shared/usage'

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

// Give TrendCard a non-zero plot box so its SVG Y-axis ticks render under SSR.
vi.mock('./plot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./plot')>()
  return {
    ...actual,
    useSize: () => [{ current: null }, { width: 640, height: 240 }] as const,
  }
})

// Render tooltip contents inline in SSR so exact hover values are directly inspectable.
vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) =>
    createElement('span', { 'data-mock-tooltip': '' }, children),
  TooltipTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) =>
    createElement('span', { 'data-mock-tooltip-trigger': '' }, render, children),
  TooltipContent: ({ children }: { children?: ReactNode }) =>
    createElement('span', { 'data-mock-tooltip-content': '' }, children),
}))

let capturedSegmentedChange: ((value: string) => void) | undefined

vi.mock('@renderer/components/affect/segmented-control', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@renderer/components/affect/segmented-control')>()
  return {
    ...actual,
    SegmentedControl: (props: {
      value: string
      options: readonly { value: string; label: string }[]
      onChange?: (value: string) => void
      'aria-label'?: string
    }) => {
      capturedSegmentedChange = props.onChange
      return createElement(
        'div',
        { role: 'radiogroup', 'aria-label': props['aria-label'] },
        props.options.map((opt) =>
          createElement(
            'button',
            {
              key: opt.value,
              type: 'button',
              role: 'radio',
              'aria-checked': opt.value === props.value,
              'data-value': opt.value,
            },
            opt.label,
          ),
        ),
      )
    },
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
    input: 500_000,
    output: 200_000,
    reasoning: 34_567,
    cacheRead: 400_000,
    cacheWrite: 100_000,
    requests: 12_345,
    turns: 12_345,
    cost: 4.5,
    unpricedTokens: 0,
    cacheSaved: 1.2,
    ...overrides,
  }
}

describe('Usage token unit setting and display surfaces (#3482)', () => {
  let i18n: typeof import('@renderer/lib/i18n').i18n
  let useSettingsStore: typeof import('@renderer/stores/settings-store').useSettingsStore
  let useUsageStore: typeof import('@renderer/stores/usage').useUsageStore
  let Count: typeof import('./count').Count
  let FigureCards: typeof import('./figures').FigureCards
  let TrendCard: typeof import('./trend').TrendCard
  let BreakdownCard: typeof import('./breakdown').BreakdownCard
  let TodayTokens: typeof import('@renderer/features/sidebar/nav-ends').TodayTokens
  let TokenUnitChoice: typeof import('@renderer/features/settings/usage-section').TokenUnitChoice
  let HostScopeContext: typeof import('@renderer/stores/host-scope').HostScopeContext
  let LOCAL_SCOPE: typeof import('@renderer/stores/host-scope').LOCAL_SCOPE

  const setUnit = (tokenUnit: TokenUnit) => {
    useSettingsStore.setState({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        usage: { ...DEFAULT_SETTINGS.usage, tokenUnit },
      },
    })
  }

  beforeAll(async () => {
    stubGlobals()
    ;({ i18n } = await import('@renderer/lib/i18n'))
    ;({ useSettingsStore } = await import('@renderer/stores/settings-store'))
    ;({ useUsageStore } = await import('@renderer/stores/usage'))
    ;({ Count } = await import('./count'))
    ;({ FigureCards } = await import('./figures'))
    ;({ TrendCard } = await import('./trend'))
    ;({ BreakdownCard } = await import('./breakdown'))
    ;({ TodayTokens } = await import('@renderer/features/sidebar/nav-ends'))
    ;({ TokenUnitChoice } = await import('@renderer/features/settings/usage-section'))
    ;({ HostScopeContext, LOCAL_SCOPE } = await import('@renderer/stores/host-scope'))
  })

  beforeEach(async () => {
    capturedSegmentedChange = undefined
    await i18n.changeLanguage('zh-CN')
    setUnit('locale')
  })

  afterAll(async () => {
    setUnit('locale')
    await i18n.changeLanguage('en')
    vi.unstubAllGlobals()
  })

  it('places TokenUnitChoice next to sidebar in Settings › Usage › Display and adds no Usage header picker', () => {
    const updateMock = vi.fn<(patch: SettingsPatch) => Promise<void>>(async () => undefined)
    const scopedSettings = Object.assign(
      <T>(selector: (s: { settings: typeof DEFAULT_SETTINGS }) => T): T =>
        selector({ settings: useSettingsStore.getState().settings }),
      {
        getState: () => ({
          settings: useSettingsStore.getState().settings,
          loaded: true,
          update: updateMock,
        }),
      },
    ) as unknown as typeof LOCAL_SCOPE.useSettingsStore

    const html = renderToStaticMarkup(
      createElement(
        HostScopeContext.Provider,
        { value: { ...LOCAL_SCOPE, useSettingsStore: scopedSettings } },
        createElement(TokenUnitChoice),
      ),
    )

    expect(html).toContain('aria-label="Token 计量单位"')
    expect(html).toContain('data-value="locale"')
    expect(html).toContain('跟随语言')
    expect(html).toContain('data-value="kmb"')
    expect(html).toContain('K / M / B')

    capturedSegmentedChange?.('kmb')
    expect(updateMock).toHaveBeenCalledWith({ usage: { tokenUnit: 'kmb' } })

    const sectionDefs = readFileSync(
      path.join(RENDERER_SRC, 'features/settings/section-defs.tsx'),
      'utf8',
    )
    expect(sectionDefs).toMatch(
      /id:\s*'sidebar'[\s\S]*?group:\s*display[\s\S]*?id:\s*'token-unit',\s*setting:\s*'usage\.token-unit',\s*group:\s*display/,
    )

    // Usage page header stays uncluttered with no unit dropdown control.
    const usagePageSrc = readFileSync(
      path.join(RENDERER_SRC, 'features/usage/usage-page.tsx'),
      'utf8',
    )
    const headBlock = /function Head\([\s\S]*?\n\}\n/.exec(usagePageSrc)?.[0] ?? ''
    expect(headBlock).not.toBe('')
    expect(headBlock).not.toContain('TokenUnit')
    expect(headBlock).not.toContain('tokenUnit')
  })

  it('switches Usage figure cards and Count between Chinese wan/yi and K/M/B while keeping exact tooltips', async () => {
    const { dayTotals } = await import('./model')
    const day = new Date(2026, 10, 10).getTime()
    const parts = makeParts()
    const summary: UsageSummary = {
      days: [{ day: 0, agentId: 'claude-code', ...parts }],
      clock: [],
      models: [],
      projects: [],
      sources: { 'claude-code': 'kettu' },
      first: day,
      agents: ['claude-code'],
      pricesAsOf: '2026-11-01',
    }
    const nextDay = day + 86_400_000
    const page = {
      key: 'local',
      generation: 1,
      summary,
      starts: [day, nextDay],
      range: { from: day, to: nextDay },
      compare: { kind: 'since' as const, from: day },
      hours: null,
      sameTime: null,
      clock: { from: day, to: nextDay },
      used: {},
      today: day,
      firstDay: 1,
      filters: {
        range: { kind: '7' as const },
        scope: 'kettu' as const,
        model: null,
        project: null,
      },
    }
    const days = dayTotals(summary, [day, nextDay], 'all')

    const countLocale = renderToStaticMarkup(createElement(Count, { value: 1_234_567 }))
    expect(countLocale).toContain('123.5万')
    expect(countLocale).toContain('1,234,567')

    const figsLocale = renderToStaticMarkup(
      createElement(FigureCards, {
        page,
        days,
        hours: null,
        begun: 0,
        agent: 'all',
        scope: 'kettu',
      }),
    )
    expect(figsLocale).toContain('123.5万')
    expect(figsLocale).toContain('1.2万')
    expect(figsLocale).toContain('1,234,567')
    expect(figsLocale).toContain('12,345')

    setUnit('kmb')

    const countKmb = renderToStaticMarkup(createElement(Count, { value: 1_234_567 }))
    expect(countKmb).toContain('1.2M')
    expect(countKmb).toContain('1,234,567')

    const figsKmb = renderToStaticMarkup(
      createElement(FigureCards, {
        page,
        days,
        hours: null,
        begun: 0,
        agent: 'all',
        scope: 'kettu',
      }),
    )
    expect(figsKmb).toContain('1.2M')
    expect(figsKmb).toContain('12.3K')
    expect(figsKmb).toContain('1,234,567')
    expect(figsKmb).toContain('12,345')
    expect(figsKmb).not.toContain('123.5万')
  })

  it('switches Sidebar TodayTokens between Chinese wan/yi and K/M/B with exact hover title', () => {
    useUsageStore.setState({ today: 1_234_567 })

    const localeHtml = renderToStaticMarkup(createElement(TodayTokens))
    expect(localeHtml).toContain('123.5万')
    expect(localeHtml).toContain('title="1,234,567"')

    setUnit('kmb')
    const kmbHtml = renderToStaticMarkup(createElement(TodayTokens))
    expect(kmbHtml).toContain('1.2M')
    expect(kmbHtml).toContain('title="1,234,567"')
    expect(kmbHtml).not.toContain('123.5万')
  })

  it('switches TrendCard Y-axis ticks, legend and peak labels between wan/yi and K/M/B', () => {
    const day = new Date(2026, 10, 10).getTime()
    const bars = [
      {
        from: day,
        to: day + 86_400_000,
        total: 1_200_000,
        byAgent: { 'claude-code': 1_200_000 },
      },
    ]

    const localeHtml = renderToStaticMarkup(
      createElement(TrendCard, {
        unit: 'day',
        bars,
        begun: null,
        zoned: false,
        kind: 'tokens',
        hourAverage: null,
        tokensUsed: true,
        today: day,
        firstDay: 1,
      }),
    )
    expect(localeHtml).toContain('120万')
    expect(localeHtml).toContain('100万')

    setUnit('kmb')
    const kmbHtml = renderToStaticMarkup(
      createElement(TrendCard, {
        unit: 'day',
        bars,
        begun: null,
        zoned: false,
        kind: 'tokens',
        hourAverage: null,
        tokensUsed: true,
        today: day,
        firstDay: 1,
      }),
    )
    expect(kmbHtml).toContain('1.2M')
    expect(kmbHtml).toContain('1M')
    expect(kmbHtml).not.toContain('120万')
  })

  it('switches BreakdownCard model and project figures between wan/yi and K/M/B while keeping exact hover titles', () => {
    const parts = makeParts()
    const total = parts.input + parts.output + parts.reasoning + parts.cacheRead + parts.cacheWrite
    const summary: UsageSummary = {
      days: [],
      clock: [],
      models: [{ model: 'claude-sonnet-4-6', agentId: 'claude-code', ...parts }],
      projects: [{ project: '/workspace/kettu', scratch: false, agentId: 'claude-code', ...parts }],
      sources: {},
      first: 0,
      agents: ['claude-code'],
      pricesAsOf: '2026-11-01',
    }
    const facts = {
      total,
      tokens: total,
      parts,
      days: 1,
      activeDays: 1,
      average: total,
      peak: { day: 0, total },
      cacheShare: 0.4,
      priced: true,
    }

    for (const defaultGrouping of ['model', 'project'] as const) {
      setUnit('locale')
      const localeHtml = renderToStaticMarkup(
        createElement(BreakdownCard, {
          summary,
          facts,
          agent: 'all',
          metric: 'tokens',
          scope: 'kettu',
          kind: 'tokens',
          defaultGrouping,
        }),
      )
      expect(localeHtml).toContain('123.5万')
      expect(localeHtml).toContain('title="1,234,567"')

      setUnit('kmb')
      const kmbHtml = renderToStaticMarkup(
        createElement(BreakdownCard, {
          summary,
          facts,
          agent: 'all',
          metric: 'tokens',
          scope: 'kettu',
          kind: 'tokens',
          defaultGrouping,
        }),
      )
      expect(kmbHtml).toContain('1.2M')
      expect(kmbHtml).toContain('title="1,234,567"')
      expect(kmbHtml).not.toContain('123.5万')
    }
  })
})
