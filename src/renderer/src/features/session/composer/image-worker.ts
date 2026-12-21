// Thumbnails and scaling for attached images, off the renderer's main thread.

import { ImageTooLargeError, prepareImageBlob } from '@shared/image-thumbnail'
import type { ImageJob, ImageResult } from './image-work'

const scope = self as unknown as Worker

scope.onmessage = async (event: MessageEvent<ImageJob>) => {
  const { id, blob, preserveAnimated } = event.data
  const started = performance.now()
  try {
    const result = await prepareImageBlob<ImageBitmap | OffscreenCanvas, OffscreenCanvas>(
      blob,
      {
        decode: (input) => createImageBitmap(input),
        createCanvas: (width, height) => new OffscreenCanvas(width, height),
        hasTransparency,
      },
      { preserveAnimated },
    )
    const message: ImageResult = { id, ...result, ms: performance.now() - started }
    scope.postMessage(message, [result.bytes])
  } catch (error) {
    const message: ImageResult = {
      id,
      error: error instanceof ImageTooLargeError ? 'too-large' : 'unreadable',
      detail: String((error as Error)?.message ?? error),
    }
    scope.postMessage(message)
  }
}

function hasTransparency(canvas: OffscreenCanvas): boolean {
  const context = canvas.getContext('2d')
  if (!context) return false
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
  for (let i = 3; i < data.length; i += 4) if (data[i]! < 255) return true
  return false
}
