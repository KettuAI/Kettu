import { describe, expect, it } from 'vitest'
import { paced, ReplayGate } from './replay-pace'

const turnOfLoop = () => new Promise<void>((resolve) => setImmediate(resolve))
const numbers = (count: number) => Array.from({ length: count }, (_, i) => i)

describe('a paced replay', () => {
  it('takes every item in order and gives the loop turns between slices', async () => {
    const taken: number[] = []
    let turns = 0
    let done = false
    const count = (): void => {
      turns++
      if (!done) setImmediate(count)
    }
    setImmediate(count)
    await paced(numbers(2_000), async (n) => {
      taken.push(n)
      if (n % 7 === 0) await Promise.resolve()
    })
    done = true
    expect(taken).toEqual(numbers(2_000))
    expect(turns).toBeGreaterThanOrEqual(9)
  })

  it('takes no item more once its signal aborts or its check throws', async () => {
    for (const how of ['signal', 'check'] as const) {
      const abort = new AbortController()
      let gone = false
      let taken = 0
      const run = paced(numbers(5_000), () => void taken++, {
        signal: abort.signal,
        check: () => {
          if (gone) throw new Error('gone')
        },
      })
      const before = taken
      if (how === 'signal') abort.abort(new Error('stop'))
      else gone = true
      await expect(run).rejects.toThrow(how === 'signal' ? 'stop' : 'gone')
      expect(before).toBeGreaterThan(0)
      expect(taken).toBe(before)
    }
  })
})

describe('events held by a replay', () => {
  it('go out in order once whoever replayed has finished, a waiting request in its place', async () => {
    const failures: unknown[] = []
    const gate = new ReplayGate((error) => failures.push(error))
    const seen: string[] = []
    const send = (name: string, part = true): void => {
      if (!gate.keep('s', () => seen.push(name), part)) seen.push(name)
    }
    const replay = gate
      .run('s', async () => {
        send('usage', false)
        gate.seal('s')
        await turnOfLoop()
        send('first')
        gate.keep('s', () => {
          throw new Error('broken')
        })
        void gate.released('s')!.then(() => seen.push('request'))
        send('second', false)
        expect(gate.keep('other', () => {})).toBe(false)
      })
      .then(() => seen.push('replayed'))
    await replay
    // One that comes before the held ones went out waits behind them.
    send('third')
    await turnOfLoop()
    await turnOfLoop()
    expect(seen).toEqual(['usage', 'replayed', 'first', 'request', 'second', 'third'])
    expect(failures).toHaveLength(1)
    expect(gate.released('s')).toBeNull()
  })

  it('wait for a second replay that starts before they went out', async () => {
    const gate = new ReplayGate(() => {})
    const seen: string[] = []
    await gate.run('s', async () => void gate.keep('s', () => seen.push('event')))
    await gate.run('s', async () => {
      await turnOfLoop()
      await turnOfLoop()
      expect(seen).toEqual([])
    })
    await turnOfLoop()
    await turnOfLoop()
    expect(seen).toEqual(['event'])
  })
})
