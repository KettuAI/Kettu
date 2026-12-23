// Usage export: builds complete, un-folded CSV and JSON reports for the active range and filters,
// then saves them through the desktop save dialog or a browser download.

import type { AgentId } from '@shared/thread'
import { partsTotal, type TokenParts } from '@shared/usage'
import { exportWith } from '@renderer/features/artifacts/menu-entries'
import { basename } from '@renderer/lib/format'
import { i18n } from '@renderer/lib/i18n'
import type { UsageFilters, UsagePage as PageData } from '@renderer/stores/usage'
import {
  addDays,
  dayTotals,
  detailedAgentRows,
  detailedModelRows,
  detailedProjectRows,
  figures,
  fromCache,
  matchesAgentFilter,
  metricValue,
  tokenParts,
  wholeDays,
  type DayRange,
  type DetailedBreakdownRow,
} from './model'

export type UsageExportFormat = 'csv' | 'json'

export interface UsageExportLabels {
  unknownModel: string
  noProject: string
  agentName: (id: AgentId) => string
  /** A computer's name, null being this one. */
  hostName: (hostId: string | null) => string
}

export interface UsageExportInput {
  page: PageData
  filters: UsageFilters
  hostLabel: string
  labels: UsageExportLabels
  exportedAt?: number
  timezone?: string
}

const CSV_HEADERS = [
  'section',
  'name',
  'key',
  'agents',
  'total_tokens',
  'input_tokens',
  'output_tokens',
  'reasoning_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'requests',
  'turns',
  'estimated_cost_usd',
  'cache_saved_usd',
  'unpriced_tokens',
  'share_percent',
] as const

const FORMULA_PREFIX = /^[=+\-@\t\r]/

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** Local YYYY-MM-DD for a day start timestamp. */
export function isoLocalDay(timestamp: number): string {
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function isoLocalHour(timestamp: number): string {
  const date = new Date(timestamp)
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return `${isoLocalDay(timestamp)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
}

/** Suggested file stem (without extension) for the active range. */
export function usageExportFileName(range: DayRange): string {
  const days = wholeDays(range)
  const start = isoLocalDay(days.from)
  const end = isoLocalDay(addDays(days.to, -1))
  return start === end ? `kettu-usage-${start}` : `kettu-usage-${start}-to-${end}`
}

/** Escapes a text cell per RFC 4180 and neutralizes spreadsheet formula prefixes. */
export function csvTextCell(value: string): string {
  const safe = FORMULA_PREFIX.test(value) ? `'${value}` : value
  if (/[",\r\n]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`
  return safe
}

function roundNumber(value: number, digits: number): number {
  return Number(value.toFixed(digits))
}

function csvNumberCell(value: number | null, digits?: number): string {
  if (value === null || !Number.isFinite(value)) return ''
  return digits === undefined ? String(value) : String(roundNumber(value, digits))
}

function rowShare(
  value: number | null,
  total: number,
  parts: TokenParts,
  totalTokens: number,
): number | null {
  if (value !== null && total > 0) return value / total
  if (value === null) return null
  return totalTokens > 0 ? partsTotal(parts) / totalTokens : null
}

/** The range's first and last days, or the times a plan window is counted between. */
function rangeEnds({ filters, range }: PageData): [string, string] {
  return filters.range.kind === 'window'
    ? [isoLocalHour(range.from), isoLocalHour(range.to)]
    : [isoLocalDay(range.from), isoLocalDay(addDays(range.to, -1))]
}

function buildRows(input: UsageExportInput) {
  const { page, filters, labels } = input
  const { summary, range } = page
  const { agent, metric, scope } = filters
  const days = dayTotals(summary, page.starts, agent)
  const periods = page.hours && dayTotals(page.hours.summary, page.hours.starts, agent)
  // A plan window starts and ends within a day, so its figures come from its own periods.
  const windowed = page.filters.range.kind === 'window'
  const facts = figures(windowed && periods ? periods : days, range, metric, scope)
  const models = detailedModelRows(summary, agent, metric, scope)
  const projects = detailedProjectRows(summary, agent, basename, metric, scope)
  const agents = detailedAgentRows(summary, agent, metric, scope)
  const unit = page.hours?.unit ?? 'day'
  const inRangeDays = days.filter((day) => day.day >= range.from && day.day < range.to)

  const breakdownTotal = (rows: readonly DetailedBreakdownRow[]): number =>
    rows.reduce((sum, row) => sum + (row.value ?? 0), 0)

  const modelTotal = breakdownTotal(models)
  const projectTotal = breakdownTotal(projects)
  const agentTotal = breakdownTotal(agents)

  const toEntry = (
    row: DetailedBreakdownRow,
    displayName: string,
    key: string,
    sectionTotal: number,
  ) => {
    const share = rowShare(row.value, sectionTotal, row.parts, facts.tokens)
    return {
      key,
      name: displayName,
      path: row.path,
      agents: row.agents,
      agentNames: row.agents.map((id) => labels.agentName(id)),
      tokens: row.tokens,
      parts: row.parts,
      share,
    }
  }

  return {
    facts,
    models: models.map((row) => toEntry(row, row.name ?? labels.unknownModel, row.key, modelTotal)),
    projects: projects.map((row) =>
      toEntry(row, row.name ?? labels.noProject, row.path ?? '', projectTotal),
    ),
    agents: agents.map((row) =>
      toEntry(row, labels.agentName(row.key as AgentId), row.key, agentTotal),
    ),
    seriesUnit: unit,
    series: (periods ?? inRangeDays).map((point) => {
      const value = metricValue(point.parts, metric, scope)
      const label = unit === 'hour' ? isoLocalHour(point.day) : isoLocalDay(point.day)
      const pointAgents = (Object.entries(point.byAgent) as [AgentId, number][])
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([id]) => id)
      return {
        at: label,
        timestamp: point.day,
        agents: pointAgents,
        agentNames: pointAgents.map((id) => labels.agentName(id)),
        tokens: point.total,
        parts: point.parts,
        share: rowShare(value, facts.total, point.parts, facts.tokens),
      }
    }),
  }
}

/** Formats the active usage view as UTF-8 CSV (with BOM for Excel) including all un-folded rows. */
export function formatUsageCsv(input: UsageExportInput): string {
  const data = buildRows(input)
  const lines: string[] = [CSV_HEADERS.join(',')]

  const pushLine = (
    section: string,
    name: string,
    key: string,
    agentNames: readonly string[],
    tokens: number,
    parts: TokenParts,
    share: number | null,
  ) => {
    lines.push(
      [
        csvTextCell(section),
        csvTextCell(name),
        csvTextCell(key),
        csvTextCell(agentNames.join('; ')),
        csvNumberCell(tokens),
        csvNumberCell(parts.input),
        csvNumberCell(parts.output),
        csvNumberCell(parts.reasoning),
        csvNumberCell(parts.cacheRead),
        csvNumberCell(parts.cacheWrite),
        csvNumberCell(parts.requests),
        csvNumberCell(parts.turns),
        csvNumberCell(parts.cost, 6),
        csvNumberCell(parts.cacheSaved, 6),
        csvNumberCell(parts.unpricedTokens),
        csvNumberCell(share === null ? null : share * 100, 2),
      ].join(','),
    )
  }

  const [rangeStart, rangeEnd] = rangeEnds(input.page)
  const rangeKey = rangeStart === rangeEnd ? rangeStart : `${rangeStart}..${rangeEnd}`
  // The computers whose usage is not in the figures; nothing but them when that is all of it.
  const missing = input.page.missing.map((hostId) => {
    const cells = ['missing_computer', csvTextCell(input.labels.hostName(hostId)), rangeKey]
    return [...cells, ...CSV_HEADERS.slice(cells.length).map(() => '')].join(',')
  })
  if (input.page.unread) return csvFile([...lines, ...missing])
  pushLine(
    'summary',
    input.hostLabel,
    rangeKey,
    data.agents.map((a) => a.name),
    data.facts.tokens,
    data.facts.parts,
    data.facts.tokens > 0 ? 1 : 0,
  )

  for (const row of data.models) {
    pushLine('model', row.name, row.key, row.agentNames, row.tokens, row.parts, row.share)
  }
  for (const row of data.projects) {
    pushLine('project', row.name, row.key, row.agentNames, row.tokens, row.parts, row.share)
  }
  for (const row of data.agents) {
    pushLine('agent', row.name, row.key, row.agentNames, row.tokens, row.parts, row.share)
  }
  const seriesSection = data.seriesUnit === 'hour' ? 'hourly' : 'daily'
  for (const point of data.series) {
    pushLine(
      seriesSection,
      point.at,
      point.at,
      point.agentNames,
      point.tokens,
      point.parts,
      point.share,
    )
  }

  return csvFile([...lines, ...missing])
}

/** UTF-8 with the BOM Excel looks for. */
function csvFile(lines: readonly string[]): string {
  return `\uFEFF${lines.join('\r\n')}\r\n`
}

/** Formats the active usage view as structured JSON including all un-folded breakdown entries. */
export function formatUsageJson(input: UsageExportInput): string {
  const { page, filters, hostLabel } = input
  const data = buildRows(input)
  const exportedAt = new Date(input.exportedAt ?? Date.now()).toISOString()
  const timezone = input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone

  const clockBuckets = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    tokens: 0,
    requests: 0,
    turns: 0,
    estimatedCostUsd: null as number | null,
  }))
  for (const row of page.summary.clock) {
    if (!matchesAgentFilter(row.agentId, filters.agent)) continue
    const bucket = clockBuckets[row.hour]
    if (!bucket) continue
    bucket.tokens += partsTotal(row)
    bucket.requests += row.requests
    bucket.turns += row.turns
    if (row.cost !== null) {
      bucket.estimatedCostUsd = (bucket.estimatedCostUsd ?? 0) + row.cost
    }
  }
  for (const bucket of clockBuckets) {
    if (bucket.estimatedCostUsd !== null) {
      bucket.estimatedCostUsd = roundNumber(bucket.estimatedCostUsd, 6)
    }
  }

  const formatParts = (parts: TokenParts) => ({
    input: parts.input,
    output: parts.output,
    reasoning: parts.reasoning,
    cacheRead: parts.cacheRead,
    cacheWrite: parts.cacheWrite,
    requests: parts.requests,
    turns: parts.turns,
    estimatedCostUsd: parts.cost === null ? null : roundNumber(parts.cost, 6),
    cacheSavedUsd: roundNumber(parts.cacheSaved, 6),
    unpricedTokens: parts.unpricedTokens,
  })

  const [rangeFrom, rangeTo] = rangeEnds(page)
  const { range } = page.filters
  const cacheOfTotal = fromCache(data.facts.parts).share

  const payload = {
    schemaVersion: 1,
    exportedAt,
    timezone,
    pricesAsOf: page.summary.pricesAsOf,
    filters: {
      host: hostLabel,
      scope: filters.scope,
      metric: filters.metric,
      agent: filters.agent,
      model: filters.model,
      project: filters.project,
      range: {
        kind: range.kind,
        from: rangeFrom,
        to: rangeTo,
        // Usage is stored by quarter hour, so a window is counted from the one it starts in.
        ...(range.kind === 'window' && {
          window: {
            id: range.window,
            startsAt: new Date(range.startsAt).toISOString(),
            resetsAt: new Date(range.resetsAt).toISOString(),
          },
        }),
      },
    },
    // Their usage is not in the figures.
    missingComputers: page.missing.map(input.labels.hostName),
    totals: {
      tokens: data.facts.tokens,
      ...formatParts(data.facts.parts),
      cacheShare: data.facts.cacheShare === null ? null : roundNumber(data.facts.cacheShare, 4),
      cacheShareOfTotal: cacheOfTotal === null ? null : roundNumber(cacheOfTotal, 4),
      activeDays: data.facts.activeDays,
      days: data.facts.days,
    },
    breakdowns: {
      models: data.models.map((row) => ({
        key: row.key,
        name: row.name,
        agents: row.agents,
        tokens: row.tokens,
        ...formatParts(row.parts),
        share: row.share === null ? null : roundNumber(row.share, 4),
      })),
      projects: data.projects.map((row) => ({
        key: row.key,
        name: row.name,
        path: row.path,
        agents: row.agents,
        tokens: row.tokens,
        ...formatParts(row.parts),
        share: row.share === null ? null : roundNumber(row.share, 4),
      })),
      agents: data.agents.map((row) => ({
        key: row.key,
        name: row.name,
        tokens: row.tokens,
        ...formatParts(row.parts),
        share: row.share === null ? null : roundNumber(row.share, 4),
      })),
      tokenTypes: tokenParts(data.facts.parts, data.facts.tokens).map((item) => ({
        type: item.part,
        tokens: item.tokens,
        share: item.share === null ? null : roundNumber(item.share, 4),
      })),
    },
    series: {
      unit: data.seriesUnit,
      points: data.series.map((point) => ({
        at: point.at,
        timestamp: point.timestamp,
        agents: point.agents,
        tokens: point.tokens,
        ...formatParts(point.parts),
        share: point.share === null ? null : roundNumber(point.share, 4),
      })),
    },
    timeOfDayRange: {
      from: isoLocalDay(page.clock.from),
      to: isoLocalDay(addDays(wholeDays(page.clock).to, -1)),
    },
    timeOfDay: clockBuckets,
  }
  // Figures no computer answered for are unknown, not 0.
  const unknown = { totals: null, breakdowns: null, series: null, timeOfDay: null }

  return `${JSON.stringify(page.unread ? { ...payload, ...unknown } : payload, null, 2)}\n`
}

/** Saves the current usage report in CSV or JSON format, with toast feedback. */
export function exportUsageReport(format: UsageExportFormat, input: UsageExportInput): void {
  const stem = usageExportFileName(input.page.range)
  const fileName = `${stem}.${format}`
  exportWith(
    fileName,
    async () => {
      const content = format === 'csv' ? formatUsageCsv(input) : formatUsageJson(input)
      return window.kettu.dialogs.exportUsage(stem, format, content)
    },
    {
      exporting: i18n.t('usage:export.exporting', { name: fileName }),
      exported: i18n.t('usage:export.exported', { name: fileName }),
      failed: (error) => i18n.t('usage:export.failed', { name: fileName, error }),
    },
  )
}
