// One account's usage must never be shown or exported as another's, and an export's day counts must
// be days: the real store, merge, figures and export over made-up answers from two computers.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostParams } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import type { TokenParts, UsageSummary } from '@shared/usage'

interface Used {
  at: number
  agentId: AgentId
  tokens: number
}

const { used, hostAt } = vi.hoisted(() => ({
  used: new Map<string | null, Used[]>(),
  hostAt: vi.fn(),
}))

vi.mock('@renderer/lib/host', () => ({ errorMessage: String, host: vi.fn(), hostAt }))
vi.mock('@renderer/lib/i18n', () => ({ currentLocale: () => 'en', i18n: { t: String } }))
vi.mock('@renderer/lib/storage', () => ({ readJson: () => 'usage', writeJson: vi.fn() }))
vi.mock('@renderer/lib/plan-readings', () => ({ limitWays: vi.fn() }))
vi.mock('@renderer/lib/format', () => ({ basename: (path: string) => path }))
vi.mock('@renderer/features/artifacts/menu-entries', () => ({ exportWith: vi.fn() }))
vi.mock('./agents', () => ({ agentsOn: vi.fn(), listedAgents: vi.fn(), useAgentsStore: vi.fn() }))
vi.mock('./agent-providers', () => ({
  useAgentProvidersStore: vi.fn(),
  withOfficialDisabledAgents: vi.fn(),
}))
vi.mock('./settings', () => ({ useSettingsStore: vi.fn() }))
vi.mock('./view', () => ({ THIS_COMPUTER: 'this', useViewStore: vi.fn() }))
vi.mock('./hosts', () => ({
  isAway: () => false,
  otherHosts: () => [{ id: 'remote', connection: { state: 'online' } }],
  shownHosts: () => [null, 'remote'],
  useHostsStore: { getState: () => ({}) },
}))

import { formatUsageCsv, formatUsageJson } from '@renderer/features/usage/export'
import { pageOfPlaces, type UsagePlace } from '@renderer/features/usage/merge'
import { dayTotals, figures, modelRows, type WindowChoice } from '@renderer/features/usage/model'
import { moveUsageAccount, openUsageAccount, useUsageStore } from './usage'

const HOUR = 3_600_000
const MODEL = 'gpt-test'

const parts = (input: number): TokenParts => ({
  input,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  requests: 1,
  turns: 1,
  cost: null,
  unpricedTokens: input,
  cacheSaved: 0,
})

function answer(rows: readonly Used[], params: HostParams<'usage.summary'>): UsageSummary {
  const counted = rows.filter((row) => row.at >= params.from && row.at < params.to)
  return {
    days: counted.map((row) => ({
      ...parts(row.tokens),
      day: params.dayStarts.findLastIndex((start) => start <= row.at),
      agentId: row.agentId,
    })),
    clock: counted.map((row) => ({
      ...parts(row.tokens),
      hour: new Date(row.at).getHours(),
      agentId: row.agentId,
    })),
    models: counted.map((row) => ({ ...parts(row.tokens), agentId: row.agentId, model: MODEL })),
    projects: counted.map((row) => ({
      ...parts(row.tokens),
      agentId: row.agentId,
      project: '/work',
      scratch: false,
    })),
    sources: {},
    first: rows[0]?.at ?? null,
    agents: [...new Set(counted.map((row) => row.agentId))],
    pricesAsOf: '2026-12-01',
  }
}

/** Opens the account's window from its card, and gives what the page shows and exports for it. */
async function open(places: readonly UsagePlace[], window: WindowChoice) {
  const chip = { card: window.card, name: 'A', tier: null, agentId: 'codex' as AgentId }
  openUsageAccount({ ...chip, hostId: null, places }, window)
  await vi.waitFor(() => expect(useUsageStore.getState().page?.filters.range).toBe(window))
  return shown()
}

function shown() {
  const { page, accountChip, filters } = useUsageStore.getState()
  const own = pageOfPlaces(page!, accountChip!.places)
  const { hours, summary, range } = own
  const input = {
    page: own,
    filters,
    hostLabel: 'Computers',
    labels: { unknownModel: '', noProject: '', agentName: String },
  }
  const json = JSON.parse(formatUsageJson(input)) as {
    totals: { tokens: number; days: number; activeDays: number }
    breakdowns: { models: { tokens: number }[]; projects: { tokens: number }[] }
    series: { unit: string; points: { tokens: number }[] }
    timeOfDay: { tokens: number }[]
  }
  return {
    tokens: figures(dayTotals(hours!.summary, hours!.starts, filters.agent), range).tokens,
    models: modelRows(summary, filters.agent).map((row) => row.total),
    json,
    csv: formatUsageCsv(input),
  }
}

const windowFrom = (startsAt: number, length = 5 * HOUR): WindowChoice => ({
  kind: 'window',
  card: 'A',
  window: 'five_hour',
  startsAt,
  resetsAt: startsAt + length,
})

const zone = process.env.TZ

function clockAt(timeZone: string, now: string): void {
  process.env.TZ = timeZone
  vi.setSystemTime(new Date(now))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  used.clear()
  useUsageStore.setState(useUsageStore.getInitialState(), true)
  hostAt.mockImplementation(
    (hostId: string | null, _method: string, params: HostParams<'usage.summary'>) =>
      Promise.resolve(answer(used.get(hostId) ?? [], params)),
  )
})

afterEach(() => {
  vi.useRealTimers()
  if (zone === undefined) delete process.env.TZ
  else process.env.TZ = zone
})

describe("an account's usage (#9585)", () => {
  const start = Date.parse('2026-12-21T09:00:00Z')
  const window = windowFrom(start)
  const here: UsagePlace = { hostId: null, agentId: 'codex' }
  const there: UsagePlace = { hostId: 'remote', agentId: 'codex' }

  beforeEach(() => {
    clockAt('UTC', '2026-12-21T12:00:00Z')
    used.set(null, [{ at: start + HOUR, agentId: 'codex', tokens: 100 }])
    used.set('remote', [{ at: start + HOUR, agentId: 'codex', tokens: 900 }])
  })

  it('leaves out another account under the same agent id on another computer', async () => {
    const a = await open([here], window)
    expect([a.tokens, a.models]).toEqual([100, [100]])
    expect(a.json.totals.tokens).toBe(100)
    expect(a.json.breakdowns.models.map((row) => row.tokens)).toEqual([100])
    expect(a.json.breakdowns.projects.map((row) => row.tokens)).toEqual([100])
    expect(a.json.series.points.reduce((sum, point) => sum + point.tokens, 0)).toBe(100)
    expect(a.json.timeOfDay.reduce((sum, hour) => sum + hour.tokens, 0)).toBe(100)
    expect(a.csv).toContain('summary,Computers')
    expect(a.csv).not.toContain('900')
    expect(a.csv).not.toContain('1000')

    const b = await open([there], windowFrom(start))
    expect([b.tokens, b.models]).toEqual([900, [900]])
  })

  it('counts every computer and agent the account is signed in on, and no others', async () => {
    used.get('remote')!.push({ at: start + HOUR, agentId: 'codex~work' as AgentId, tokens: 7 })
    used.get(null)!.push({ at: start + HOUR, agentId: 'codex~work' as AgentId, tokens: 5000 })
    expect((await open([here, there], window)).tokens).toBe(1000)

    // Both ids are used on both computers; only the pairs tell the accounts apart.
    moveUsageAccount([here, { hostId: 'remote', agentId: 'codex~work' as AgentId }])
    expect([shown().tokens, shown().json.totals.tokens]).toEqual([107, 107])
  })
})

describe('the days of a plan window (#9586)', () => {
  const here: UsagePlace = { hostId: null, agentId: 'codex' }
  const days = async (startsAt: string, usedAt: readonly string[], length?: number) => {
    used.set(
      null,
      usedAt.map((at) => ({ at: Date.parse(at), agentId: 'codex', tokens: 100 })),
    )
    const { json } = await open([here], windowFrom(Date.parse(startsAt), length))
    const { days, activeDays } = json.totals
    return { days, activeDays, unit: json.series.unit, points: json.series.points.length }
  }

  it('counts the local dates it touches, not its hours', async () => {
    clockAt('Asia/Shanghai', '2026-12-21T13:00:00+08:00')
    expect(
      await days('2026-12-21T09:00:00+08:00', [
        '2026-12-21T09:30:00+08:00',
        '2026-12-21T11:30:00+08:00',
      ]),
    ).toEqual({ days: 1, activeDays: 1, unit: 'hour', points: 5 })
  })

  it('counts both dates of one over midnight, by the clocks of this computer', async () => {
    const start = '2026-12-20T22:00:00+08:00'
    const usedAt = ['2026-12-20T23:30:00+08:00', '2026-12-21T01:30:00+08:00']
    clockAt('Asia/Shanghai', '2026-12-21T02:00:00+08:00')
    expect(await days(start, usedAt)).toMatchObject({ days: 2, activeDays: 2 })
    expect(await days(start, usedAt.slice(1))).toMatchObject({ days: 2, activeDays: 1 })
    // The same moments fall on one date where it is still the afternoon.
    clockAt('Europe/London', '2026-12-20T18:00:00Z')
    expect(await days(start, usedAt)).toMatchObject({ days: 1, activeDays: 1 })
    // One that resets at midnight has nothing of the next date.
    clockAt('Asia/Shanghai', '2026-12-20T23:00:00+08:00')
    expect(await days('2026-12-20T19:00:00+08:00', usedAt.slice(0, 1))).toMatchObject({ days: 1 })
  })

  it('counts a date once when the clocks change on it', async () => {
    clockAt('America/New_York', '2026-11-01T03:00:00-05:00')
    expect(
      await days('2026-11-01T00:00:00-04:00', [
        '2026-11-01T01:30:00-04:00',
        '2026-11-01T01:30:00-05:00',
      ]),
    ).toEqual({ days: 1, activeDays: 1, unit: 'hour', points: 5 })
    clockAt('America/New_York', '2026-03-08T04:00:00-04:00')
    expect(
      await days('2026-03-07T23:00:00-05:00', [
        '2026-03-07T23:30:00-05:00',
        '2026-03-08T03:30:00-04:00',
      ]),
    ).toEqual({ days: 2, activeDays: 2, unit: 'hour', points: 5 })
  })

  it('counts the dates of a week that starts within a day', async () => {
    clockAt('America/New_York', '2026-11-03T12:00:00-05:00')
    expect(
      await days('2026-10-28T10:00:00-04:00', ['2026-10-28T11:00:00-04:00'], 7 * 24 * HOUR),
    ).toEqual({ days: 8, activeDays: 1, unit: 'day', points: 8 })
  })
})
