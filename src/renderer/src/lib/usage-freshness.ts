import type { UsageScope } from '@shared/usage'
import type { RangeChoice } from '@renderer/features/usage/model'

/** 用量页重复切入时复用内存聚合结果的新鲜期，避免短时间内重复触发多路 SQL 聚合。 */
export const USAGE_VISIT_FRESH_MS = 30_000
/** 用量页重复切入时跳过自动磁盘日志扫描的节流窗口（显式点击同步按钮不受此限制）。 */
export const USAGE_SYNC_FRESH_MS = 60_000

export interface UsageFilterSnapshot {
  range: RangeChoice
  scope: UsageScope
  model: string | null
  project: string | null
  provider?: string | 'all'
}

export interface UsagePageSnapshot {
  key: string
  filters: UsageFilterSnapshot
  generation: number
  today: number
  firstDay: number
}

export interface UsagePageFreshnessInput {
  page: UsagePageSnapshot | null
  error: string | null
  filters: UsageFilterSnapshot
  figuresGeneration: number
  key: string
  today: number
  firstDay: number
  readAt: number
  now: number
  dirty: boolean
  freshMs?: number
}

/** 判断缓存中的用量页聚合数据是否仍然新鲜，可直接复用而无需重新发起 IPC 查询。 */
export function isUsagePageFresh({
  page,
  error,
  filters,
  figuresGeneration,
  key,
  today,
  firstDay,
  readAt,
  now,
  dirty,
  freshMs = USAGE_VISIT_FRESH_MS,
}: UsagePageFreshnessInput): boolean {
  if (dirty || error !== null || !page || readAt <= 0) return false
  if (now - readAt >= freshMs) return false
  if (page.key !== key || page.today !== today || page.firstDay !== firstDay) return false
  if (page.generation !== figuresGeneration) return false
  return (
    page.filters.range === filters.range &&
    page.filters.scope === filters.scope &&
    page.filters.model === filters.model &&
    page.filters.project === filters.project &&
    (page.filters.provider ?? 'all') === (filters.provider ?? 'all')
  )
}

/** 判断切入用量页时某台主机是否需要自动触发一次后台日志扫描。 */
export function shouldAutoSyncHost(
  syncedAt: number | undefined,
  now: number,
  freshMs = USAGE_SYNC_FRESH_MS,
): boolean {
  if (syncedAt === undefined || syncedAt <= 0) return true
  return now - syncedAt >= freshMs
}
