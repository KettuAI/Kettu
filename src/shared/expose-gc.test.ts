import { expect, it } from 'vitest'
import { exposeGc } from './expose-gc'

it('lets a process started without the flag collect its garbage', async () => {
  const had = globalThis.gc
  try {
    // A process started with the flag keeps the property, so it is emptied rather than deleted.
    globalThis.gc = undefined
    exposeGc()
    expect(globalThis.gc).not.toBe(had)
    const gone = new WeakRef({ data: new Array(1000).fill(0) })
    await new Promise((resolve) => setImmediate(resolve))
    globalThis.gc!()
    expect(gone.deref()).toBeUndefined()
  } finally {
    globalThis.gc = had
  }
})
