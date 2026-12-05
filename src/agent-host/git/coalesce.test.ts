import { describe, expect, it } from 'vitest'
import { createCoalescer } from './coalesce'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('createCoalescer 双语义合并器', () => {
  it('joinOrRun 在无新失效时直接复用在途 Promise，不触发 followUp', async () => {
    const runs: ReturnType<typeof deferred<number>>[] = []
    const coalescer = createCoalescer(() => {
      const d = deferred<number>()
      runs.push(d)
      return d.promise
    })

    const first = coalescer.joinOrRun()
    const second = coalescer.joinOrRun()
    const third = coalescer.joinOrRun()

    expect(runs).toHaveLength(1)
    expect(second).toBe(first)
    expect(third).toBe(first)

    runs[0]!.resolve(42)
    await expect(Promise.all([first, second, third])).resolves.toEqual([42, 42, 42])
    // 确认结束后未安排额外跟进轮。
    await Promise.resolve()
    expect(runs).toHaveLength(1)
  })

  it('invalidateAndRun 推进版本后合并多次变更到单轮 followUp，且后续 joinOrRun 跟随新轮', async () => {
    const runs: ReturnType<typeof deferred<number>>[] = []
    const coalescer = createCoalescer(() => {
      const d = deferred<number>()
      runs.push(d)
      return d.promise
    })

    const initial = coalescer.joinOrRun()
    expect(runs).toHaveLength(1)

    // 在途期间连续两次变更失效，以及一次只读加入，应全部共享同一轮 followUp。
    const inv1 = coalescer.invalidateAndRun()
    const inv2 = coalescer.invalidateAndRun()
    const joinedAfterInv = coalescer.joinOrRun()
    expect(inv1).not.toBe(initial)
    expect(inv2).toBe(inv1)
    expect(joinedAfterInv).toBe(inv1)

    // 第一轮完成时同步衔接启动第二轮。
    runs[0]!.resolve(1)
    expect(await initial).toBe(1)
    expect(runs).toHaveLength(2)

    // 第二轮运行中且无新失效时，joinOrRun 直接复用第二轮。
    const joinedRun2 = coalescer.joinOrRun()
    runs[1]!.resolve(2)
    await expect(Promise.all([inv1, inv2, joinedAfterInv, joinedRun2])).resolves.toEqual([
      2, 2, 2, 2,
    ])
    expect(runs).toHaveLength(2)
  })

  it('在途轮失败时不阻塞已排队的跟进轮', async () => {
    const runs: ReturnType<typeof deferred<string>>[] = []
    const coalescer = createCoalescer(() => {
      const d = deferred<string>()
      runs.push(d)
      return d.promise
    })

    const first = coalescer.invalidateAndRun()
    const second = coalescer.invalidateAndRun()

    runs[0]!.reject(new Error('boom'))
    await expect(first).rejects.toThrow('boom')
    expect(runs).toHaveLength(2)

    runs[1]!.resolve('recovered')
    await expect(second).resolves.toBe('recovered')
  })
})
