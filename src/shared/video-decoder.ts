// Safe WebCodecs VideoDecoder teardown shared across renderer streams without requiring DOM types.

/** Minimal VideoDecoder surface needed for safe teardown. */
export interface ClosableVideoDecoder {
  readonly state: 'unconfigured' | 'configured' | 'closed'
  close(): void
}

function isInvalidStateError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'InvalidStateError'
  )
}

/**
 * Closes a WebCodecs VideoDecoder without throwing when the codec is already closed or errored.
 * WebCodecs moves a decoder to `closed` before firing its `error` callback, and calling `close()`
 * on a closed codec throws `InvalidStateError`.
 */
export function closeVideoDecoder(decoder: ClosableVideoDecoder | null | undefined): void {
  if (!decoder || decoder.state === 'closed') return
  try {
    decoder.close()
  } catch (error) {
    if (isInvalidStateError(error)) return
    throw error
  }
}

export interface VideoStreamTeardown {
  unsubscribe: () => void
  stopConnection: () => void
  stopRestarted: () => void
  decoder: ClosableVideoDecoder | null | undefined
  unwatch: () => void
}

/**
 * Tears down a device video stream so listeners, decoder cleanup and `devices.unwatch` always run
 * even if an earlier cleanup step throws.
 */
export function teardownVideoStream(steps: VideoStreamTeardown): void {
  try {
    try {
      steps.unsubscribe()
    } finally {
      try {
        steps.stopConnection()
      } finally {
        try {
          steps.stopRestarted()
        } finally {
          closeVideoDecoder(steps.decoder)
        }
      }
    }
  } finally {
    steps.unwatch()
  }
}
