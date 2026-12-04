import { describe, expect, it, vi } from 'vitest'
import type { TokenParts, UsageSummary } from '@shared/usage'
import type { UsageFilters, UsagePage as PageData } from '@renderer/stores/usage'

vi.mock('@renderer/features/artifacts/menu-entries', () => ({
  exportWith: vi.fn(),
}))

vi.mock('@renderer/lib/i18n', () => ({
  i18n: { t: (key: string) => key },
}))

import { csvTextCell, formatUsageCsv, formatUsageJson, usageExportFileName } from './export'
import { addDays, dayOf, dayStarts, hourStarts } from './model'

function makeParts(overrides: Partial<TokenParts> = {}): TokenParts {
  return {
    input: 1000,
    output: 400,
    reasoning: 0,
    cacheRead: 2000,
    cacheWrite: 100,
    requests: 4,
    turns: 2,
    cost: 0.75,
    unpricedTokens: 0,
    cacheSaved: 0.2,
    ...overrides,
  }
}

function makePage(summary: UsageSummary, startDay: number, daysCount: number): PageData {
  const range = { from: startDay, to: addDays(startDay, daysCount) }
  const starts = dayStarts(range)
  return {
    key: '',
    filters: { range: { kind: '7' }, scope: 'computer', model: null, project: null },
    generation: 1,
    today: addDays(startDay, daysCount - 1),
    firstDay: 1,
    starts,
    range,
    summary,
    used: { '': ['claude-code', 'codex'] },
    hours: null,
    clock: range,
    compare: { kind: 'since', from: startDay },
    sameTime: null,
  }
}

const LABELS = {
  unknownModel: 'Unknown model',
  noProject: 'No project',
  agentName: (id: string) => (id === 'claude-code' ? 'Claude Code' : id === 'codex' ? 'Codex' : id),
}

describe('usage export formatting', () => {
  it('escapes RFC 4180 delimiters and neutralizes spreadsheet formula prefixes', () => {
    expect(csvTextCell('plain')).toBe('plain')
    expect(csvTextCell('a,b')).toBe('"a,b"')
    expect(csvTextCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvTextCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)")
    expect(csvTextCell('+1+1')).toBe("'+1+1")
    expect(csvTextCell('-foo')).toBe("'-foo")
    expect(csvTextCell('@cmd')).toBe("'@cmd")
    expect(csvTextCell('=a,"b"')).toBe(`"'=a,""b"""`)
  })

  it('builds readable file stems for single-day and multi-day ranges', () => {
    const start = dayOf(new Date(2026, 10, 1).getTime())
    expect(usageExportFileName({ from: start, to: addDays(start, 1) })).toBe(
      'kettu-usage-2026-11-01',
    )
    expect(usageExportFileName({ from: start, to: addDays(start, 30) })).toBe(
      'kettu-usage-2026-11-01-to-2026-11-30',
    )
  })

  it('exports every model and project beyond the top 5 in both CSV and JSON', () => {
    const start = dayOf(new Date(2026, 10, 1).getTime())
    const models = Array.from({ length: 8 }, (_, i) => ({
      agentId: 'claude-code' as const,
      model: i === 7 ? '=formula-model' : `model-${i + 1}`,
      ...makeParts({ input: (20 - i) * 100, cost: (8 - i) * 0.5 }),
    }))
    const projects = Array.from({ length: 7 }, (_, i) => ({
      agentId: 'claude-code' as const,
      project: i === 6 ? '/work/proj,comma' : `/work/proj-${i + 1}`,
      scratch: false,
      ...makeParts({ input: (15 - i) * 100, cost: (7 - i) * 0.4 }),
    }))
    const summary: UsageSummary = {
      days: [
        { day: 0, agentId: 'claude-code', ...makeParts({ input: 5000, cost: 3.5 }) },
        { day: 1, agentId: 'codex', ...makeParts({ input: 2000, cost: 1.5 }) },
      ],
      clock: [
        { hour: 10, agentId: 'claude-code', ...makeParts({ input: 5000, cost: 3.5 }) },
        { hour: 10, agentId: 'codex', ...makeParts({ input: 2000, cost: 1.5 }) },
      ],
      models: [
        ...models,
        { agentId: 'codex', model: 'codex-only-model', ...makeParts({ input: 9999, cost: 9 }) },
      ],
      projects,
      sources: { 'claude-code': 'log', codex: 'log' },
      first: start,
      agents: ['claude-code', 'codex'],
      pricesAsOf: '2026-11-01',
    }
    const page = makePage(summary, start, 2)
    const filters: UsageFilters = {
      metric: 'tokens',
      agent: 'claude-code',
      range: { kind: '7' },
      scope: 'computer',
      model: null,
      project: null,
    }

    const csv = formatUsageCsv({
      page,
      filters,
      hostLabel: 'This Mac',
      labels: LABELS,
      exportedAt: Date.parse('2026-12-03T12:00:00.000Z'),
      timezone: 'UTC',
    })
    expect(csv.startsWith('\uFEFFsection,name,key,')).toBe(true)
    // All 8 claude-code models appear (including #6-#8), and the filtered-out codex model does not.
    expect(csv).toContain('model,model-6,model-6,')
    expect(csv).toContain('model,model-7,model-7,')
    expect(csv).toContain(`model,'=formula-model,'=formula-model,`)
    expect(csv).not.toContain('codex-only-model')
    // All 7 projects appear (including #6-#7), with commas properly quoted.
    expect(csv).toContain('project,proj-6,/work/proj-6,')
    expect(csv).toContain('project,"proj,comma","/work/proj,comma",')

    const jsonText = formatUsageJson({
      page,
      filters,
      hostLabel: 'This Mac',
      labels: LABELS,
      exportedAt: Date.parse('2026-12-03T12:00:00.000Z'),
      timezone: 'UTC',
    })
    const parsed = JSON.parse(jsonText) as {
      schemaVersion: number
      filters: { agent: string; range: { kind: string; from: string; to: string } }
      breakdowns: { models: { key: string }[]; projects: { key: string }[] }
      series: { unit: string; points: { at: string; tokens: number }[] }
      timeOfDay: { hour: number; tokens: number }[]
    }
    expect(parsed.schemaVersion).toBe(1)
    expect(parsed.filters.agent).toBe('claude-code')
    expect(parsed.filters.range).toEqual({ kind: '7', from: '2026-11-01', to: '2026-11-02' })
    expect(parsed.breakdowns.models).toHaveLength(8)
    expect(parsed.breakdowns.projects).toHaveLength(7)
    expect(parsed.series.unit).toBe('day')
    expect(parsed.series.points).toHaveLength(2)
    // Codex day 1 usage is excluded when agent === 'claude-code'.
    expect(parsed.series.points[1]!.tokens).toBe(0)
    expect(parsed.timeOfDay[10]!.tokens).toBe(7500)
  })

  it('exports hourly series and preserves active model/project drill-down filters for a single-day range', () => {
    const day = dayOf(new Date(2026, 10, 15).getTime())
    const range = { from: day, to: addDays(day, 1) }
    const hours = hourStarts(range)
    const summary: UsageSummary = {
      days: [{ day: 0, agentId: 'claude-code', ...makeParts({ input: 3000, cost: 1.25 }) }],
      clock: [{ hour: 14, agentId: 'claude-code', ...makeParts({ input: 3000, cost: 1.25 }) }],
      models: [
        {
          agentId: 'claude-code',
          model: 'claude-opus-4-6',
          ...makeParts({ input: 3000, cost: 1.25 }),
        },
      ],
      projects: [
        {
          agentId: 'claude-code',
          project: '/work/kettu',
          scratch: false,
          ...makeParts({ input: 3000, cost: 1.25 }),
        },
      ],
      sources: { 'claude-code': 'log' },
      first: day,
      agents: ['claude-code'],
      pricesAsOf: '2026-11-01',
    }
    const hourlySummary: UsageSummary = {
      ...summary,
      days: [{ day: 14, agentId: 'claude-code', ...makeParts({ input: 3000, cost: 1.25 }) }],
    }
    const page: PageData = {
      ...makePage(summary, day, 1),
      filters: {
        range: { kind: '1' },
        scope: 'computer',
        model: 'claude-opus-4-6',
        project: '/work/kettu',
      },
      hours: { starts: hours, summary: hourlySummary },
    }
    const filters: UsageFilters = {
      metric: 'cost',
      agent: 'all',
      range: { kind: '1' },
      scope: 'computer',
      model: 'claude-opus-4-6',
      project: '/work/kettu',
    }

    const csv = formatUsageCsv({
      page,
      filters,
      hostLabel: 'This Mac',
      labels: LABELS,
      exportedAt: Date.parse('2026-12-03T12:00:00.000Z'),
      timezone: 'UTC',
    })
    expect(csv).toContain('hourly,2026-11-15 14:00,2026-11-15 14:00,Claude Code,')

    const parsed = JSON.parse(
      formatUsageJson({
        page,
        filters,
        hostLabel: 'This Mac',
        labels: LABELS,
        exportedAt: Date.parse('2026-12-03T12:00:00.000Z'),
        timezone: 'UTC',
      }),
    ) as {
      filters: { model: string | null; project: string | null; metric: string }
      series: { unit: string; points: { at: string; tokens: number }[] }
    }
    expect(parsed.filters.model).toBe('claude-opus-4-6')
    expect(parsed.filters.project).toBe('/work/kettu')
    expect(parsed.filters.metric).toBe('cost')
    expect(parsed.series.unit).toBe('hour')
    expect(parsed.series.points.find((point) => point.at === '2026-11-15 14:00')?.tokens).toBe(5500)
  })
})
