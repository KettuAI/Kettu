import { describe, expect, it } from 'vitest'
import { createExec } from './exec'

describe('createExec 并发信号量与取消控制', () => {
  it('按 maxConcurrency 限制并发子进程数并在完成后释放槽位', async () => {
    const runner = createExec(() => process.env, { maxConcurrency: 2 })
    // 通过子进程打印起止时间戳验证峰值并发不超过上限，且全部正常结束。
    const script =
      'const s=Date.now(); setTimeout(() => { process.stdout.write(s + ":" + Date.now()); }, 80)'
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        runner.exec(process.execPath, ['-e', script], { timeoutMs: 5_000 }),
      ),
    )

    expect(results.every((r) => r.failure === null && r.code === 0)).toBe(true)
    const intervals = results.map((r) => {
      const [start, end] = r.stdout.split(':').map(Number)
      return { start: start!, end: end! }
    })
    // 检查任意时间点的重叠区间数不超过 2（给 10ms 进程启动/回收抖动容差，使用内部点判定）。
    for (const item of intervals) {
      const mid = (item.start + item.end) / 2
      const overlapping = intervals.filter((other) => other.start <= mid && other.end >= mid)
      expect(overlapping.length).toBeLessThanOrEqual(2)
    }
    runner.killAll()
  })

  it('支持排队中与运行中的 AbortSignal 取消，且不死锁后续任务', async () => {
    const runner = createExec(() => process.env, { maxConcurrency: 1 })
    const runningAbort = new AbortController()
    const queuedAbort = new AbortController()

    const first = runner.exec(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      timeoutMs: 5_000,
      signal: runningAbort.signal,
    })
    const second = runner.exec(process.execPath, ['-e', 'process.stdout.write("never")'], {
      timeoutMs: 5_000,
      signal: queuedAbort.signal,
    })
    const third = runner.exec(process.execPath, ['-e', 'process.stdout.write("ok")'], {
      timeoutMs: 5_000,
    })

    // 先取消排队中的任务，确认立刻以 killed 返回。
    queuedAbort.abort()
    expect((await second).failure).toBe('killed')

    // 再取消运行中的任务，确认释放槽位并让第三个任务顺利执行完毕。
    runningAbort.abort()
    expect((await first).failure).toBe('killed')
    const thirdResult = await third
    expect(thirdResult.failure).toBeNull()
    expect(thirdResult.code).toBe(0)
    expect(thirdResult.stdout).toBe('ok')
    runner.killAll()
  })

  it('排队期间超时不会泄漏槽位，killAll 能立刻终止排队任务', async () => {
    const runner = createExec(() => process.env, { maxConcurrency: 1 })
    const blocker = runner.exec(process.execPath, ['-e', 'setTimeout(() => {}, 250)'], {
      timeoutMs: 5_000,
    })
    const shortWait = runner.exec(process.execPath, ['-e', 'process.stdout.write("late")'], {
      timeoutMs: 40,
    })
    const afterTimeout = runner.exec(process.execPath, ['-e', 'process.stdout.write("after")'], {
      timeoutMs: 5_000,
    })

    expect((await shortWait).failure).toBe('timeout')
    expect((await blocker).code).toBe(0)
    const afterRes = await afterTimeout
    expect(afterRes.code).toBe(0)
    expect(afterRes.stdout).toBe('after')

    // killAll 必须立刻以 killed 结束排队与运行中的任务。
    const long1 = runner.exec(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      timeoutMs: 5_000,
    })
    const long2 = runner.exec(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      timeoutMs: 5_000,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    runner.killAll()
    expect((await long1).failure).toBe('killed')
    expect((await long2).failure).toBe('killed')
  })
})
