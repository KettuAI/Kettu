import { afterEach, describe, expect, it, vi } from 'vitest'
import { BYTES_PER_FRAME } from './channel'
import type { Ack } from './protocol'
import { ACK_BYTES, ACK_EVERY, ACK_MS, Acknowledger } from './acks'

afterEach(() => {
  vi.useRealTimers()
})

describe('Acknowledger', () => {
  it('coalesces sparse messages for ACK_MS before flushing', () => {
    vi.useFakeTimers()
    expect(ACK_MS).toBe(40)
    expect(ACK_EVERY).toBe(32)
    expect(ACK_BYTES).toBe(4 * BYTES_PER_FRAME)

    const sent: Ack[] = []
    const acks = new Acknowledger((ack) => sent.push(ack))

    acks.counted()
    acks.counted()
    acks.counted()
    expect(acks.received).toBe(3)
    expect(sent).toEqual([])

    vi.advanceTimersByTime(ACK_MS - 1)
    expect(sent).toEqual([])

    vi.advanceTimersByTime(1)
    expect(sent).toEqual([{ type: 'ack', received: 3 }])
  })

  it('flushes immediately once a burst hits ACK_EVERY or 4 full stream frames (#11247)', () => {
    vi.useFakeTimers()
    const sent: Ack[] = []
    const acks = new Acknowledger((ack) => sent.push(ack))

    for (let i = 0; i < ACK_EVERY - 1; i++) acks.counted()
    expect(sent).toEqual([])

    acks.counted()
    expect(sent).toEqual([{ type: 'ack', received: ACK_EVERY }])

    // Exactly 4 full stream frames must trigger an immediate ACK without waiting for a 5th frame.
    for (let i = 0; i < 3; i++) acks.counted(BYTES_PER_FRAME)
    expect(sent).toHaveLength(1)
    acks.counted(BYTES_PER_FRAME)
    expect(sent).toEqual([
      { type: 'ack', received: ACK_EVERY },
      { type: 'ack', received: ACK_EVERY + 4 },
    ])

    // No dangling timer should fire after immediate flushes.
    vi.advanceTimersByTime(ACK_MS * 2)
    expect(sent).toHaveLength(2)
  })

  it('cancels pending ack timers on pause and clears count on reset', () => {
    vi.useFakeTimers()
    const sent: Ack[] = []
    const acks = new Acknowledger((ack) => sent.push(ack))

    acks.counted()
    acks.pause()
    vi.advanceTimersByTime(ACK_MS * 2)
    expect(sent).toEqual([])
    expect(acks.received).toBe(1)

    acks.reset()
    expect(acks.received).toBe(0)
  })
})
