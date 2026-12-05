import { describe, expect, it } from 'vitest'
import { occurrencesBetween } from './schedule'

describe('cron occurrencesBetween 跨日窗口 (#4050)', () => {
  it('跨过整个中间日且首尾日均无命中时，正确返回中间日的首次与末次运行而非 null', () => {
    // 每日 09:00，周一 10:00 -> 周三 08:00（错过周二 09:00）
    const span = occurrencesBetween(
      { kind: 'cron', expression: '0 9 * * *' },
      Date.UTC(2026, 0, 5, 10, 0),
      Date.UTC(2026, 0, 7, 8, 0),
      'UTC',
    )
    expect(span).not.toBeNull()
    expect(span!.count).toBe(1)
    expect(new Date(span!.first.at).toISOString()).toBe('2026-01-06T09:00:00.000Z')
    expect(new Date(span!.last.at).toISOString()).toBe('2026-01-06T09:00:00.000Z')
  })

  it('首日与中间日均有命中、尾日无命中时，last 推进到最后一个中间日且下一次评估不重复计数', () => {
    // 每日 09:00，周一 08:00 -> 周三 08:00（错过周一 + 周二）
    const firstSpan = occurrencesBetween(
      { kind: 'cron', expression: '0 9 * * *' },
      Date.UTC(2026, 0, 5, 8, 0),
      Date.UTC(2026, 0, 7, 8, 0),
      'UTC',
    )
    expect(firstSpan).not.toBeNull()
    expect(firstSpan!.count).toBe(2)
    expect(new Date(firstSpan!.first.at).toISOString()).toBe('2026-01-05T09:00:00.000Z')
    expect(new Date(firstSpan!.last.at).toISOString()).toBe('2026-01-06T09:00:00.000Z')

    // 使用上次 last.at 作为 checkedThrough，在周三 09:01 再次评估，只应命中周三这一次。
    const nextSpan = occurrencesBetween(
      { kind: 'cron', expression: '0 9 * * *' },
      firstSpan!.last.at,
      Date.UTC(2026, 0, 7, 9, 1),
      'UTC',
    )
    expect(nextSpan).not.toBeNull()
    expect(nextSpan!.count).toBe(1)
    expect(new Date(nextSpan!.first.at).toISOString()).toBe('2026-01-07T09:00:00.000Z')
    expect(new Date(nextSpan!.last.at).toISOString()).toBe('2026-01-07T09:00:00.000Z')
  })

  it('首日无命中、中间日与尾日均有命中时，first 指向首个中间日而 last 指向尾日（支持每日多次）', () => {
    // 每日 09:00 和 18:00，周一 20:00 -> 周三 10:00（错过周二 09:00、18:00 和周三 09:00）
    const span = occurrencesBetween(
      { kind: 'cron', expression: '0 9,18 * * *' },
      Date.UTC(2026, 0, 5, 20, 0),
      Date.UTC(2026, 0, 7, 10, 0),
      'UTC',
    )
    expect(span).not.toBeNull()
    expect(span!.count).toBe(3)
    expect(new Date(span!.first.at).toISOString()).toBe('2026-01-06T09:00:00.000Z')
    expect(new Date(span!.last.at).toISOString()).toBe('2026-01-07T09:00:00.000Z')
  })

  it('跨越多天且末日无命中时，last 指向最后匹配中间日的最后一次运行', () => {
    // 每周一与周三 09:00、18:00；从周日 20:00 -> 周四 08:00
    const span = occurrencesBetween(
      { kind: 'cron', expression: '0 9,18 * * 1,3' },
      Date.UTC(2026, 0, 4, 20, 0),
      Date.UTC(2026, 0, 8, 8, 0),
      'UTC',
    )
    expect(span).not.toBeNull()
    expect(span!.count).toBe(4)
    expect(new Date(span!.first.at).toISOString()).toBe('2026-01-05T09:00:00.000Z')
    expect(new Date(span!.last.at).toISOString()).toBe('2026-01-07T18:00:00.000Z')
  })
})
