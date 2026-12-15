import { describe, expect, it, vi } from 'vitest'
import { closeVideoDecoder, teardownVideoStream, type ClosableVideoDecoder } from './video-decoder'

describe('closeVideoDecoder', () => {
  it('ignores null and undefined decoders', () => {
    expect(() => closeVideoDecoder(null)).not.toThrow()
    expect(() => closeVideoDecoder(undefined)).not.toThrow()
  })

  it('closes an active configured or unconfigured decoder', () => {
    const configured: ClosableVideoDecoder = { state: 'configured', close: vi.fn() }
    const unconfigured: ClosableVideoDecoder = { state: 'unconfigured', close: vi.fn() }

    closeVideoDecoder(configured)
    closeVideoDecoder(unconfigured)

    expect(configured.close).toHaveBeenCalledTimes(1)
    expect(unconfigured.close).toHaveBeenCalledTimes(1)
  })

  it('skips close() when the decoder is already closed', () => {
    const close = vi.fn(() => {
      throw new DOMException(
        "Failed to execute 'close' on 'VideoDecoder': Cannot call 'close' on a closed codec.",
        'InvalidStateError',
      )
    })
    const decoder: ClosableVideoDecoder = { state: 'closed', close }

    expect(() => closeVideoDecoder(decoder)).not.toThrow()
    expect(close).not.toHaveBeenCalled()
  })

  it('swallows InvalidStateError if the decoder closes concurrently', () => {
    const close = vi.fn(() => {
      throw new DOMException(
        "Failed to execute 'close' on 'VideoDecoder': Cannot call 'close' on a closed codec.",
        'InvalidStateError',
      )
    })
    const decoder: ClosableVideoDecoder = { state: 'configured', close }

    expect(() => closeVideoDecoder(decoder)).not.toThrow()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('rethrows unexpected non-InvalidStateError failures', () => {
    const decoder: ClosableVideoDecoder = {
      state: 'configured',
      close: () => {
        throw new TypeError('unexpected close failure')
      },
    }

    expect(() => closeVideoDecoder(decoder)).toThrow(TypeError)
  })
})

describe('teardownVideoStream', () => {
  it('runs every cleanup step and unwatch when the decoder is already closed', () => {
    const calls: string[] = []
    const decoder: ClosableVideoDecoder = {
      state: 'closed',
      close: () => {
        calls.push('decoder.close')
        throw new DOMException("Cannot call 'close' on a closed codec.", 'InvalidStateError')
      },
    }

    teardownVideoStream({
      unsubscribe: () => calls.push('unsubscribe'),
      stopConnection: () => calls.push('stopConnection'),
      stopRestarted: () => calls.push('stopRestarted'),
      decoder,
      unwatch: () => calls.push('unwatch'),
    })

    expect(calls).toEqual(['unsubscribe', 'stopConnection', 'stopRestarted', 'unwatch'])
  })

  it('completes teardown and calls unwatch when decoder.close throws InvalidStateError', () => {
    const calls: string[] = []
    const decoder: ClosableVideoDecoder = {
      state: 'configured',
      close: () => {
        calls.push('decoder.close')
        throw new DOMException("Cannot call 'close' on a closed codec.", 'InvalidStateError')
      },
    }

    teardownVideoStream({
      unsubscribe: () => calls.push('unsubscribe'),
      stopConnection: () => calls.push('stopConnection'),
      stopRestarted: () => calls.push('stopRestarted'),
      decoder,
      unwatch: () => calls.push('unwatch'),
    })

    expect(calls).toEqual([
      'unsubscribe',
      'stopConnection',
      'stopRestarted',
      'decoder.close',
      'unwatch',
    ])
  })

  it('still executes unwatch and remaining cleanup via finally on unexpected errors', () => {
    const calls: string[] = []
    const decoder: ClosableVideoDecoder = {
      state: 'configured',
      close: () => {
        calls.push('decoder.close')
        throw new Error('decoder boom')
      },
    }

    expect(() =>
      teardownVideoStream({
        unsubscribe: () => calls.push('unsubscribe'),
        stopConnection: () => calls.push('stopConnection'),
        stopRestarted: () => calls.push('stopRestarted'),
        decoder,
        unwatch: () => calls.push('unwatch'),
      }),
    ).toThrow('decoder boom')

    expect(calls).toEqual([
      'unsubscribe',
      'stopConnection',
      'stopRestarted',
      'decoder.close',
      'unwatch',
    ])
  })

  it('still closes the decoder and calls unwatch if a listener unsubscribe throws', () => {
    const calls: string[] = []
    const decoder: ClosableVideoDecoder = {
      state: 'configured',
      close: () => calls.push('decoder.close'),
    }

    expect(() =>
      teardownVideoStream({
        unsubscribe: () => {
          calls.push('unsubscribe')
          throw new Error('unsubscribe failed')
        },
        stopConnection: () => calls.push('stopConnection'),
        stopRestarted: () => calls.push('stopRestarted'),
        decoder,
        unwatch: () => calls.push('unwatch'),
      }),
    ).toThrow('unsubscribe failed')

    expect(calls).toEqual([
      'unsubscribe',
      'stopConnection',
      'stopRestarted',
      'decoder.close',
      'unwatch',
    ])
  })
})
