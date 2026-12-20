import { describe, expect, it, vi } from 'vitest'
import { FrameFanout, MAX_REPLAY_FRAMES, type StreamFrame } from './stream'

function payload(tag: number): Uint8Array {
  return new Uint8Array([tag & 0xff])
}

describe('FrameFanout', () => {
  it('replays a group of pictures up to MAX_REPLAY_FRAMES for a joining viewer', () => {
    const delivered = new Map<string, StreamFrame[]>()
    const wantKeyframe = vi.fn()
    const fanout = new FrameFanout((port, frame) => {
      const list = delivered.get(port) ?? []
      list.push(frame)
      delivered.set(port, list)
    }, wantKeyframe)

    fanout.push('description', payload(1))
    fanout.push('seed', payload(2))
    fanout.push('key', payload(3))
    for (let i = 0; i < MAX_REPLAY_FRAMES - 1; i++) {
      fanout.push('delta', payload(i))
    }

    expect(fanout.buffered).toBe(MAX_REPLAY_FRAMES)

    fanout.add('at-cap')

    const frames = delivered.get('at-cap') ?? []
    expect(frames.map((frame) => frame.kind)).toEqual([
      'description',
      'key',
      ...Array<StreamFrame['kind']>(MAX_REPLAY_FRAMES - 1).fill('delta'),
    ])
    expect(wantKeyframe).not.toHaveBeenCalled()
    expect(fanout.starved).toBe(false)
  })

  it('drops the replay buffer once a GOP exceeds MAX_REPLAY_FRAMES and keeps it bounded', () => {
    const delivered = new Map<string, StreamFrame[]>()
    const wantKeyframe = vi.fn()
    const fanout = new FrameFanout((port, frame) => {
      const list = delivered.get(port) ?? []
      list.push(frame)
      delivered.set(port, list)
      if (port === 'active') fanout.ack(port, frame.seq)
    }, wantKeyframe)

    fanout.add('active')
    fanout.push('description', payload(1))
    fanout.push('key', payload(2))
    wantKeyframe.mockClear()
    expect(fanout.buffered).toBe(1)

    for (let i = 1; i < MAX_REPLAY_FRAMES; i++) {
      fanout.push('delta', payload(i))
      expect(fanout.buffered).toBe(i + 1)
    }
    expect(fanout.buffered).toBe(MAX_REPLAY_FRAMES)

    // The next delta pushes the GOP past MAX_REPLAY_FRAMES; drop the group immediately.
    fanout.push('delta', payload(0xff))
    expect(fanout.buffered).toBe(0)

    // Hundreds of additional deltas must not refill the dropped buffer, while active viewers keep
    // receiving live frames uninterrupted.
    const extraDeltas = 500
    for (let i = 0; i < extraDeltas; i++) {
      fanout.push('delta', payload(i))
      expect(fanout.buffered).toBe(0)
    }

    const activeFrames = delivered.get('active') ?? []
    expect(activeFrames).toHaveLength(1 + 1 + (MAX_REPLAY_FRAMES - 1) + 1 + extraDeltas)
    expect(wantKeyframe).not.toHaveBeenCalled()
  })

  it('does not replay incomplete deltas to a viewer joining after the buffer was dropped', () => {
    const delivered = new Map<string, StreamFrame[]>()
    const wantKeyframe = vi.fn()
    const fanout = new FrameFanout((port, frame) => {
      const list = delivered.get(port) ?? []
      list.push(frame)
      delivered.set(port, list)
    }, wantKeyframe)

    fanout.push('description', payload(1))
    fanout.push('seed', payload(2))
    fanout.push('key', payload(3))
    for (let i = 0; i < MAX_REPLAY_FRAMES; i++) {
      fanout.push('delta', payload(i))
    }
    expect(fanout.buffered).toBe(0)

    fanout.add('late')

    expect(delivered.get('late')?.map((frame) => frame.kind)).toEqual(['description', 'seed'])
    expect(wantKeyframe).toHaveBeenCalledTimes(1)
    expect(fanout.starved).toBe(true)

    // Deltas arriving before the next keyframe are skipped for the waiting viewer.
    fanout.push('delta', payload(10))
    fanout.push('delta', payload(11))
    expect(delivered.get('late')?.map((frame) => frame.kind)).toEqual(['description', 'seed'])
    expect(fanout.buffered).toBe(0)
  })

  it('resumes buffering and replay after a new keyframe arrives', () => {
    const delivered = new Map<string, StreamFrame[]>()
    const wantKeyframe = vi.fn()
    const fanout = new FrameFanout((port, frame) => {
      const list = delivered.get(port) ?? []
      list.push(frame)
      delivered.set(port, list)
    }, wantKeyframe)

    fanout.push('description', payload(1))
    fanout.push('seed', payload(2))
    fanout.push('key', payload(3))
    for (let i = 0; i < MAX_REPLAY_FRAMES + 50; i++) {
      fanout.push('delta', payload(i))
    }
    expect(fanout.buffered).toBe(0)

    fanout.add('late')
    expect(wantKeyframe).toHaveBeenCalledTimes(1)
    expect(fanout.starved).toBe(true)

    // A new keyframe unlocks the waiting viewer and restarts the replay group.
    const nextKey = payload(42)
    const nextDelta1 = payload(43)
    const nextDelta2 = payload(44)
    fanout.push('key', nextKey)
    expect(fanout.buffered).toBe(1)
    expect(fanout.starved).toBe(false)

    fanout.push('delta', nextDelta1)
    fanout.push('delta', nextDelta2)
    expect(fanout.buffered).toBe(3)

    expect(delivered.get('late')?.map((frame) => frame.kind)).toEqual([
      'description',
      'seed',
      'key',
      'delta',
      'delta',
    ])

    // A viewer joining after recovery gets the fresh GOP replayed cleanly.
    wantKeyframe.mockClear()
    fanout.add('after-recovery')

    const recovered = delivered.get('after-recovery') ?? []
    expect(recovered.map((frame) => frame.kind)).toEqual(['description', 'key', 'delta', 'delta'])
    expect(recovered.slice(1).map((frame) => frame.data)).toEqual([nextKey, nextDelta1, nextDelta2])
    expect(wantKeyframe).not.toHaveBeenCalled()
    expect(fanout.starved).toBe(false)
  })

  it('ignores deltas before the first keyframe and after description or reset', () => {
    const fanout = new FrameFanout(
      () => undefined,
      () => undefined,
    )

    fanout.push('delta', payload(1))
    expect(fanout.buffered).toBe(0)

    fanout.push('key', payload(2))
    fanout.push('delta', payload(3))
    expect(fanout.buffered).toBe(2)

    fanout.push('description', payload(4))
    expect(fanout.buffered).toBe(0)
    fanout.push('delta', payload(5))
    expect(fanout.buffered).toBe(0)

    fanout.push('key', payload(6))
    expect(fanout.buffered).toBe(1)
    fanout.reset()
    expect(fanout.buffered).toBe(0)
    fanout.push('delta', payload(7))
    expect(fanout.buffered).toBe(0)
  })
})
