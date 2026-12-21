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

let worker: Worker | null = null
let nextId = 1
const pending = new Map<number, (result: ImageResult) => void>()

/** Reads an image in a worker: its thumbnail, its size, and the bytes to send. */
export function prepareImage(
  blob: Blob,
  options: PrepareImageOptions = {},
): Promise<PreparedImage> {
  if (!worker) {
    worker = new ImageWorker()
    worker.onmessage = (event: MessageEvent<ImageResult>) => {
      const settle = pending.get(event.data.id)
      pending.delete(event.data.id)
      settle?.(event.data)
    }
  }
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, (result) => {
      if (!('error' in result)) return resolve(result)
      console.warn(`Could not prepare an image: ${result.detail}`)
      const key = result.error === 'too-large' ? 'imageTooLarge' : 'cannotRead'
      reject(new Error(i18n.t(`composer:attachments.${key}`)))
    })
    const job: ImageJob = {
      id,
      blob,
      ...(options.preserveAnimated !== undefined
        ? { preserveAnimated: options.preserveAnimated }
        : {}),
    }
    worker!.postMessage(job)
  })
}
