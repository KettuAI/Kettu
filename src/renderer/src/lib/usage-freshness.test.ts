import { describe, expect, it } from 'vitest'
import {
  isUsagePageFresh,
  shouldAutoSyncHost,
  USAGE_SYNC_FRESH_MS,
  USAGE_VISIT_FRESH_MS,
  type UsageFilterSnapshot,
  type UsagePageSnapshot,
} from './usage-freshness'

const BASE_FILTERS: UsageFilterSnapshot = {
  range: { kind: '1' },
  scope: 'computer',
  model: null,
  project: null,
}

function makePage(overrides: Partial<UsagePageSnapshot> = {}): UsagePageSnapshot {
  return {
    key: '',
    filters: BASE_FILTERS,
    generation: 0,
    today: 1_700_000_000_000,
    firstDay: 1,
    ...overrides,
  }
}

describe('用量页切页缓存新鲜度判断', () => {
  it('在新鲜期内且主机、日期、语言与筛选均一致时直接复用缓存', () => {
    const page = makePage()
    const readAt = 100_000
    expect(
      isUsagePageFresh({
        page,
        error: null,
        filters: BASE_FILTERS,
        figuresGeneration: 0,
        key: '',
        today: page.today,
        firstDay: 1,
        readAt,
        now: readAt + USAGE_VISIT_FRESH_MS - 1,
        dirty: false,
      }),
    ).toBe(true)
  })

  it('超过新鲜期、存在错误、标脏或筛选/主机/跨日变化时均触发重载', () => {
    const page = makePage()
    const readAt = 100_000
    const base = {
      page,
      error: null,
      filters: BASE_FILTERS,
      figuresGeneration: 0,
      key: '',
      today: page.today,
      firstDay: 1,
      readAt,
      now: readAt + 5_000,
      dirty: false,
    }

    expect(isUsagePageFresh({ ...base, now: readAt + USAGE_VISIT_FRESH_MS })).toBe(false)
    expect(isUsagePageFresh({ ...base, dirty: true })).toBe(false)
    expect(isUsagePageFresh({ ...base, error: 'sqlite busy' })).toBe(false)
    expect(isUsagePageFresh({ ...base, page: null })).toBe(false)
    expect(isUsagePageFresh({ ...base, key: 'remote-host' })).toBe(false)
    expect(isUsagePageFresh({ ...base, today: page.today + 86_400_000 })).toBe(false)
    expect(isUsagePageFresh({ ...base, firstDay: 0 })).toBe(false)
    expect(isUsagePageFresh({ ...base, figuresGeneration: 1 })).toBe(false)
    expect(
      isUsagePageFresh({
        ...base,
        filters: { ...BASE_FILTERS, range: { kind: '7' } },
      }),
    ).toBe(false)
    expect(
      isUsagePageFresh({
        ...base,
        filters: { ...BASE_FILTERS, project: '/repo/kettu' },
      }),
    ).toBe(false)
  })

  it('切页自动日志同步在节流窗口内跳过重复扫盘，超时后恢复触发', () => {
    expect(shouldAutoSyncHost(undefined, 10_000)).toBe(true)
    expect(shouldAutoSyncHost(0, 10_000)).toBe(true)
    expect(shouldAutoSyncHost(10_000, 10_000 + USAGE_SYNC_FRESH_MS - 1)).toBe(false)
    expect(shouldAutoSyncHost(10_000, 10_000 + USAGE_SYNC_FRESH_MS)).toBe(true)
  })
})
