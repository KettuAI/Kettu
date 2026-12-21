import type { PrepareImageOptions } from '@shared/image-thumbnail'
import { i18n } from '@renderer/lib/i18n'
import ImageWorker from './image-worker?worker'

export interface ImageJob {
  id: number
  blob: Blob
  preserveAnimated?: boolean
}

export interface PreparedImage {
  /** The 448 px (2×) WebP thumbnail, as a data URL. */
  thumb: string
  width: number
  height: number
  /** What is sent: the original, or a copy scaled to fit 2,000 px and 3.75 MB. */
  bytes: ArrayBuffer
  mimeType: string
  scaled: { width: number; height: number } | null
  /** True when the image is a multi-frame animated GIF preserved without flattening. */
  animated: boolean
  ms: number
}

export type ImageResult = { id: number } & (
  PreparedImage | { error: 'unreadable' | 'too-large'; detail: string }
)

interface PendingJob {
  resolve: (result: PreparedImage) => void
  reject: (error: Error) => void
}

let worker: Worker | null = null
let nextId = 1
const pending = new Map<number, PendingJob>()

function cannotReadError(cause?: unknown): Error {
  const message = i18n.t('composer:attachments.cannotRead')
  return cause !== undefined ? new Error(message, { cause }) : new Error(message)
}

function isDataCloneError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'DataCloneError'
  )
}

function describeWorkerError(event: Event | ErrorEvent | unknown): {
  detail: string
  cause: unknown
} {
  if (event && typeof event === 'object') {
    const error = 'error' in event ? event.error : undefined
    const message = 'message' in event && typeof event.message === 'string' ? event.message : ''
    if (error instanceof Error) {
      return { detail: message || error.message || error.name, cause: error }
    }
    if (message) {
      return { detail: message, cause: error ?? event }
    }
    if (error !== undefined && error !== null) {
      return { detail: String(error), cause: error }
    }
  }
  return { detail: 'worker error', cause: event }
}

function failWorker(instance: Worker, detail: string, cause?: unknown): void {
  // Ignore late events from a worker that has already been torn down and replaced.
  if (worker !== instance) return
  worker = null
  instance.onmessage = null
  instance.onerror = null
  instance.onmessageerror = null

  const inFlight = [...pending.values()]
  pending.clear()

  try {
    instance.terminate()
  } catch (terminateError) {
    console.warn('Could not terminate the image worker', terminateError)
  }

  console.warn(`Image worker failed: ${detail}`)
  const failureCause = cause ?? new Error(detail)
  for (const job of inFlight) job.reject(cannotReadError(failureCause))
}

function ensureWorker(): Worker {
  if (worker) return worker
  const instance = new ImageWorker()
  instance.onmessage = (event: MessageEvent<ImageResult>) => {
    if (worker !== instance) return
    const data = event.data
    if (!data || typeof data.id !== 'number') {
      failWorker(instance, 'received an invalid message from the image worker')
      return
    }
    const job = pending.get(data.id)
    if (!job) return
    pending.delete(data.id)
    if (!('error' in data)) return job.resolve(data)
    console.warn(`Could not prepare an image: ${data.detail}`)
    const key = data.error === 'too-large' ? 'imageTooLarge' : 'cannotRead'
    job.reject(new Error(i18n.t(`composer:attachments.${key}`)))
  }
  instance.onerror = (event: ErrorEvent) => {
    event?.preventDefault?.()
    const { detail, cause } = describeWorkerError(event)
    failWorker(instance, detail, cause)
  }
  instance.onmessageerror = (event: MessageEvent) => {
    failWorker(instance, 'could not deserialize message from image worker', event)
  }
  worker = instance
  return instance
}

/** Reads an image in a worker: its thumbnail, its size, and the bytes to send. */
export function prepareImage(
  blob: Blob,
  options: PrepareImageOptions = {},
): Promise<PreparedImage> {
  const id = nextId++
  return new Promise((resolve, reject) => {
    let instance: Worker
    try {
      instance = ensureWorker()
    } catch (error) {
      console.warn('Could not start the image worker', error)
      reject(cannotReadError(error))
      return
    }

    pending.set(id, { resolve, reject })
    const job: ImageJob = {
      id,
      blob,
      ...(options.preserveAnimated !== undefined
        ? { preserveAnimated: options.preserveAnimated }
        : {}),
    }

    try {
      instance.postMessage(job)
    } catch (error) {
      // If postMessage triggered onerror synchronously, failWorker already settled this job.
      if (!pending.has(id)) return
      if (isDataCloneError(error)) {
        pending.delete(id)
        console.warn('Could not send an image to the image worker', error)
        reject(cannotReadError(error))
        return
      }
      if (worker === instance) {
        const detail = error instanceof Error ? error.message || error.name : String(error)
        failWorker(instance, `postMessage failed: ${detail}`, error)
      } else {
        pending.delete(id)
        reject(cannotReadError(error))
      }
    }
  })
}

/** Test-only handle for inspecting and resetting the module singleton worker. */
export const _imageWorkForTests = {
  hasWorker: () => worker !== null,
  pendingCount: () => pending.size,
  reset: () => {
    if (worker) {
      const current = worker
      worker = null
      current.onmessage = null
      current.onerror = null
      current.onmessageerror = null
      try {
        current.terminate()
      } catch {
        // Ignore termination failures during test cleanup.
      }
    }
    pending.clear()
    nextId = 1
  },
}
