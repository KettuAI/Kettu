// What a script gets when the other side of a body it reads or writes goes away.

import { PassThrough, Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BodyReader, BodyWriter, PluginStreams, type StreamTimers } from './streams'

function trackTimers(): { timers: StreamTimers; pending(): number } {
  const live = new Set<ReturnType<typeof setTimeout>>()
  return {
    timers: {
      set(callback, ms) {
        const timer = setTimeout(() => {
          live.delete(timer)
          callback()
        }, ms)
        live.add(timer)
        return timer
      },
      clear(timer) {
        live.delete(timer)
        clearTimeout(timer)
      },
    },
    pending: () => live.size,
  }
}

let tracked = trackTimers()

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  tracked = trackTimers()
})
afterEach(() => {
  const left = tracked.pending()
  vi.useRealTimers()
  expect(left).toBe(0)
})

const explain = (error: unknown): Error => error as Error

/** Takes a first part and never asks for more; it fails without closing, as some streams do. */
const stuck = (): Writable =>
  new Writable({ highWaterMark: 1, autoDestroy: false, emitClose: false, write: () => {} })

const taking = (): Writable => new Writable({ write: (_chunk, _encoding, done) => done() })

/** Lets what is ready go on, with the clock standing still. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('a part that waits for the other side', () => {
  it('fails at once when the other side breaks off', async () => {
    const out = stuck()
    const streams = new PluginStreams()
    const handle = streams.hold('p', {
      kind: 'network',
      target: 'example.com',
      writer: new BodyWriter(out, () => null, null, tracked.timers),
      close: () => {},
    })
    const write = (data: string) =>
      streams.calls()['network.write']!.run({ pluginId: 'p', permissions: [] }, [handle, data])
    await write('one')
    const second = expect(write('two')).rejects.toThrow('connection reset')
    await settle()
    out.emit('error', new Error('connection reset'))
    await second
    await expect(write('three')).rejects.toThrow('connection reset')
  })

  it('fails when the connection closes without an error', async () => {
    const out = new Writable({ highWaterMark: 1, write: () => {} })
    const writer = new BodyWriter(out, () => null, null, tracked.timers)
    await writer.write(Buffer.from('one'))
    const second = expect(writer.write(Buffer.from('two'))).rejects.toThrow('cut off')
    await settle()
    out.destroy()
    await second
  })
})

describe('a body passed on whole', () => {
  it('can be read again after it was passed on', async () => {
    const from = new PassThrough()
    const reader = new BodyReader(from, explain, [], tracked.timers)
    from.end('all of it')
    expect(await reader.pipeTo(new BodyWriter(taking(), () => null, null, tracked.timers))).toBe(9)
    expect(await reader.read('text')).toEqual({ data: '', done: true, bytes: 0 })
  })

  it.each(['with a part waiting', 'with nothing coming in'])(
    'fails when the receiver breaks off %s, and lets go of the reader',
    async (when) => {
      const from = new PassThrough()
      const reader = new BodyReader(from, explain, [], tracked.timers)
      const out = stuck()
      if (when === 'with a part waiting') from.write('one')
      const passed = expect(
        reader.pipeTo(new BodyWriter(out, () => null, null, tracked.timers)),
      ).rejects.toThrow('reset')
      await settle()
      if (when === 'with a part waiting') from.write('two')
      await settle()
      out.emit('error', new Error('reset'))
      await passed
      from.write('three')
      await settle()
      expect(await reader.read('text')).toMatchObject({ data: 'three' })
      from.destroy()
    },
  )
})
