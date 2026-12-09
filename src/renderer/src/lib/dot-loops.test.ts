import { describe, expect, it } from 'vitest'
import { DotLoopScheduler, type DotLoopEntry } from '../features/session/dot-loops'
import {
  BY_PHASE,
  CELLS,
  DOT_FRAME_INTERVAL_MS,
  DOT_REST_OPACITY,
  dotPatternDurationMs,
  easeInOut,
  isDotCellStill,
  sampleDotOpacities,
  type DotPattern,
} from '../features/session/turn-dot-patterns'

function createFakeClock() {
  let currentNow = 0
  let nextId = 1
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let scheduledCount = 0
  let clearedCount = 0

  return {
    get nowMs() {
      return currentNow
    },
    get scheduledCount() {
      return scheduledCount
    },
    get clearedCount() {
      return clearedCount
    },
    get activeTimerCount() {
      return timers.size
    },
    now: () => currentNow,
    setInterval: (fn: () => void, ms: number) => {
      scheduledCount += 1
      const id = nextId++
      timers.set(id, { fn, ms })
      return id as unknown as ReturnType<typeof globalThis.setInterval>
    },
    clearInterval: (id: ReturnType<typeof globalThis.setInterval>) => {
      if (timers.delete(id as unknown as number)) clearedCount += 1
    },
    advance(ms: number) {
      currentNow += ms
      for (const timer of [...timers.values()]) {
        timer.fn()
      }
    },
    intervalMs(): number | undefined {
      return [...timers.values()][0]?.ms
    },
  }
}

function createEntry(pattern: DotPattern, slower = 1, paused = false) {
  const opacities: (number | null)[] = Array.from({ length: CELLS.length }, () => null)
  let writeCount = 0
  let resetCount = 0

  const entry: DotLoopEntry = {
    pattern,
    slower,
    paused,
    visible: true,
    elapsedMs: 0,
    lastTickAt: null,
    lastOpacities: Array.from({ length: CELLS.length }, () => null),
    applyCellOpacity: (index, opacity) => {
      writeCount += 1
      opacities[index] = opacity
    },
    resetCells: () => {
      resetCount += 1
      opacities.fill(null)
    },
  }

  return {
    entry,
    opacities,
    get writeCount() {
      return writeCount
    },
    get resetCount() {
      return resetCount
    },
  }
}

describe('turn-dot-patterns 限帧采样', () => {
  it('easeInOut 满足起止边界、中点对称与单调递增', () => {
    expect(easeInOut(-0.5)).toBe(0)
    expect(easeInOut(0)).toBe(0)
    expect(easeInOut(0.5)).toBeCloseTo(0.5, 4)
    expect(easeInOut(1)).toBe(1)
    expect(easeInOut(1.5)).toBe(1)

    let prev = 0
    for (let i = 1; i <= 20; i++) {
      const value = easeInOut(i / 20)
      expect(value).toBeGreaterThanOrEqual(prev)
      prev = value
    }
  })

  it('chase 模式保持中心静止并按顺时针 120ms 步进追逐，slower 倍速线性拉长周期', () => {
    const t0 = sampleDotOpacities('chase', 0)
    expect(t0).toHaveLength(9)
    // 左上角 (0,0) 在 t=0 点亮，中心格 (1,1) 为静止格返回 null（保留组件自身 CSS 透明度）
    expect(t0[0]).toBe(1)
    expect(t0[4]).toBeNull()
    expect(isDotCellStill('chase', 4)).toBe(true)
    expect(isDotCellStill('chase', 0)).toBe(false)
    expect(t0[1]).toBe(DOT_REST_OPACITY)

    // 120ms 后顺时针点亮 (1,0)
    const t120 = sampleDotOpacities('chase', 120)
    expect(t120[1]).toBe(1)
    expect(t120[4]).toBeNull()

    // 2 倍慢速（BackgroundDots）在 240ms 时才点亮 (1,0)
    const slow240 = sampleDotOpacities('chase', 240, 2)
    expect(slow240[1]).toBe(1)
    expect(dotPatternDurationMs('chase', 2)).toBe(1920)
  })

  it('全部模式在周期边界一致且每格透明度始终合法', () => {
    const patterns = new Set<DotPattern>(Object.values(BY_PHASE))
    for (const pattern of patterns) {
      const duration = dotPatternDurationMs(pattern)
      const start = sampleDotOpacities(pattern, 0)
      const end = sampleDotOpacities(pattern, duration)
      expect(end).toEqual(start)

      for (let t = 0; t < duration; t += DOT_FRAME_INTERVAL_MS) {
        const frame = sampleDotOpacities(pattern, t)
        expect(frame).toHaveLength(9)
        for (let i = 0; i < frame.length; i++) {
          const opacity = frame[i]
          if (isDotCellStill(pattern, i)) {
            expect(opacity).toBeNull()
            continue
          }
          expect(typeof opacity).toBe('number')
          expect(Number.isFinite(opacity)).toBe(true)
          expect(opacity!).toBeGreaterThanOrEqual(DOT_REST_OPACITY)
          expect(opacity!).toBeLessThanOrEqual(1)
        }
      }
    }
  })
})

describe('DotLoopScheduler 共享限帧时钟与按需停表', () => {
  it('多个活跃实例共用唯一一个 60ms 节拍定时器，并通过脏检查跳过未变化的圆点写入', () => {
    const clock = createFakeClock()
    const scheduler = new DotLoopScheduler({
      isHeld: () => false,
      now: clock.now,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
    })

    const first = createEntry('chase')
    const second = createEntry('think')
    scheduler.add(first.entry)
    scheduler.add(second.entry)

    expect(scheduler.isRunning()).toBe(true)
    expect(clock.activeTimerCount).toBe(1)
    expect(clock.scheduledCount).toBe(1)
    expect(clock.intervalMs()).toBe(DOT_FRAME_INTERVAL_MS)
    // 初始帧仅写入 8 个活动格（跳过 chase 中心静止格 4，不覆盖组件自身 CSS 样式）
    expect(first.writeCount).toBe(8)
    expect(first.opacities[0]).toBe(1)
    expect(first.opacities[4]).toBeNull()

    // 推进一个 60ms 帧：chase 静止区间和中心格值不变，写入次数明显少于 9
    const writesBefore = first.writeCount
    clock.advance(DOT_FRAME_INTERVAL_MS)
    const deltaWrites = first.writeCount - writesBefore
    expect(deltaWrites).toBeGreaterThan(0)
    expect(deltaWrites).toBeLessThan(9)
    expect(first.entry.elapsedMs).toBe(DOT_FRAME_INTERVAL_MS)
    expect(second.entry.elapsedMs).toBe(DOT_FRAME_INTERVAL_MS)

    // 再推进 60ms（累计 120ms）：chase 顺时针点亮下一格 (1,0)
    clock.advance(DOT_FRAME_INTERVAL_MS)
    expect(first.opacities[1]).toBe(1)
  })

  it('失焦/隐藏/减弱动效、滚出视口与手动暂停时立刻停表并冻结相位，恢复后无缝续播', () => {
    const clock = createFakeClock()
    let held = false
    const scheduler = new DotLoopScheduler({
      isHeld: () => held,
      now: clock.now,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
    })

    const item = createEntry('chase')
    scheduler.add(item.entry)
    clock.advance(60)
    expect(item.entry.elapsedMs).toBe(60)

    // 全局进入失焦/隐藏/减弱动效：立刻清掉定时器且不再推进相位
    held = true
    scheduler.refreshHeld()
    expect(scheduler.isRunning()).toBe(false)
    expect(clock.activeTimerCount).toBe(0)
    clock.advance(600)
    expect(item.entry.elapsedMs).toBe(60)

    // 恢复聚焦：重新启表并从 60ms 继续推进
    held = false
    scheduler.refreshHeld()
    expect(scheduler.isRunning()).toBe(true)
    clock.advance(60)
    expect(item.entry.elapsedMs).toBe(120)
    expect(item.opacities[1]).toBe(1)

    // 滚出视口：停表冻结
    scheduler.setVisible(item.entry, false)
    expect(scheduler.isRunning()).toBe(false)
    clock.advance(300)
    expect(item.entry.elapsedMs).toBe(120)

    // 重新进入视口并手动暂停：保持停表
    scheduler.setPaused(item.entry, true)
    scheduler.setVisible(item.entry, true)
    expect(scheduler.isRunning()).toBe(false)

    // 取消暂停：恢复运行
    scheduler.setPaused(item.entry, false)
    expect(scheduler.isRunning()).toBe(true)

    // 卸载移除：清空圆点内联样式并停表
    scheduler.remove(item.entry)
    expect(scheduler.isRunning()).toBe(false)
    expect(item.resetCount).toBe(1)
    expect(item.opacities.every((v) => v === null)).toBe(true)
  })
})
