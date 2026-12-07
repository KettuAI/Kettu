import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { Ring } from './ring'

setFlagsFromString('--expose-gc')
const gc = runInNewContext('gc') as () => void

describe('Ring', () => {
  it('keeps the latest items within its count and size', () => {
    const ring = new Ring<number>(3, 10)
    for (let i = 1; i <= 5; i++) ring.push(i, 2)
    expect(ring.toArray()).toEqual([3, 4, 5])
    ring.push(6, 6)
    expect(ring.toArray()).toEqual([4, 5, 6])
    expect(ring.size).toBe(10)
  })

  it('lets an evicted item be collected before the ring compacts', async () => {
    const ring = new Ring<{ payload: string }>(2)
    const ref = ((evicted: { payload: string }) => {
      ring.push(evicted)
      return new WeakRef(evicted)
    })({ payload: 'x'.repeat(1024) })
    ring.push({ payload: 'b' })
    ring.push({ payload: 'c' })
    // A WeakRef holds its target until the job that made it ends.
    await new Promise((resolve) => setTimeout(resolve, 0))
    gc()
    expect(ref.deref()).toBeUndefined()
    expect(ring.toArray().map((item) => item.payload)).toEqual(['b', 'c'])
  })
})
