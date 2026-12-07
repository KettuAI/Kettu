import { describe, expect, it } from 'vitest'
import { createConcurrencyQueue, QueueCancelledError } from './async-queue'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('createConcurrencyQueue 并发限流队列', () => {
  it('严格限制最大并发数并按入队顺序完成所有任务', async () => {
    const queue = createConcurrencyQueue(3)
    let running = 0
    let maxRunning = 0
    const gates: ReturnType<typeof deferred<number>>[] = []

    const tasks = Array.from({ length: 8 }, (_, index) =>
      queue.enqueue(async () => {
        running += 1
        maxRunning = Math.max(maxRunning, running)
        const gate = deferred<number>()
        gates[index] = gate
        try {
          return await gate.promise
        } finally {
          running -= 1
        }
      }),
    )

    // 给微任务一次调度机会
    await Promise.resolve()
    expect(maxRunning).toBe(3)
    expect(queue.stats()).toEqual({ active: 3, pending: 5 })

    for (let i = 0; i < 8; i++) {
      // 等待对应槽位启动
      while (!gates[i]) await Promise.resolve()
      gates[i]!.resolve(i * 10)
      await tasks[i]!.promise
    }

    const values = await Promise.all(tasks.map((t) => t.promise))
    expect(values).toEqual([0, 10, 20, 30, 40, 50, 60, 70])
    expect(maxRunning).toBe(3)
    expect(queue.stats()).toEqual({ active: 0, pending: 0 })
  })

  it('支持高优先级插队与对已排队任务调用 promote 提前调度', async () => {
    const queue = createConcurrencyQueue(1)
    const firstGate = deferred<void>()
    const order: string[] = []

    const t1 = queue.enqueue(async () => {
      order.push('t1')
      await firstGate.promise
    })
    const t2 = queue.enqueue(async () => {
      order.push('t2')
    })
    const t3 = queue.enqueue(async () => {
      order.push('t3')
    })
    const tHigh = queue.enqueue(
      async () => {
        order.push('high')
      },
      { priority: 'high' },
    )
    // 将仍在排队的 t3 提升至队首，应早于 tHigh 和 t2 执行
    t3.promote()

    firstGate.resolve()
    await Promise.all([t1.promise, t2.promise, t3.promise, tHigh.promise])
    expect(order).toEqual(['t1', 't3', 'high', 't2'])
  })

  it('支持启动前取消排队任务并返回 fallback，已启动任务不被中断', async () => {
    const queue = createConcurrencyQueue(1)
    const firstGate = deferred<string>()
    let cancelledRan = false

    const t1 = queue.enqueue(() => firstGate.promise, { hasFallback: true, fallback: 'none' })
    const t2 = queue.enqueue(
      async () => {
        cancelledRan = true
        return 'ran'
      },
      { hasFallback: true, fallback: 'cancelled' },
    )

    await Promise.resolve()
    expect(t1.isStarted()).toBe(true)
    expect(t2.isStarted()).toBe(false)
    expect(t1.cancelIfQueued()).toBe(false)
    expect(t2.cancelIfQueued()).toBe(true)
    expect(await t2.promise).toBe('cancelled')

    firstGate.resolve('ok')
    expect(await t1.promise).toBe('ok')
    expect(cancelledRan).toBe(false)
  })

  it('clearPending 清空所有尚未启动的任务，无 fallback 时抛出 QueueCancelledError', async () => {
    const queue = createConcurrencyQueue(1)
    const gate = deferred<string>()

    const running = queue.enqueue(() => gate.promise)
    const droppedWithFallback = queue.enqueue(async () => 'never', {
      hasFallback: true,
      fallback: 'empty',
    })
    const droppedWithoutFallback = queue.enqueue(async () => 'never')

    await Promise.resolve()
    queue.clearPending()

    expect(await droppedWithFallback.promise).toBe('empty')
    await expect(droppedWithoutFallback.promise).rejects.toBeInstanceOf(QueueCancelledError)

    gate.resolve('done')
    expect(await running.promise).toBe('done')
  })
})
