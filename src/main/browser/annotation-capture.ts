import type { WebContents, WebContentsView } from 'electron'
import type { BrowserElementRect } from '@shared/browser'
import { createLogger } from '../log'
import { ANNOTATION_CAPTURE_TIMEOUT_MS, annotationCaptureBounds } from './annotate'

const log = createLogger('browser')
/** How long a still of a page may take; a page that draws no frame gets no cover. */
const STILL_MS = 500

/** How long a screenshot for a message may take before it gives up. */
export const CAPTURE_TIMEOUT_MS = ANNOTATION_CAPTURE_TIMEOUT_MS

/** What a page's view shows now, or null when it cannot be read in time. */
export function stillOf(contents: WebContents): Promise<Electron.NativeImage | null> {
  if (typeof contents.capturePage !== 'function') return Promise.resolve(null)
  return new Promise((resolve) => {
    let settled = false
    const finish = (image: Electron.NativeImage | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(image)
    }
    const timer = setTimeout(() => finish(null), STILL_MS)
    void contents
      .capturePage()
      .then((image) => finish(image))
      .catch(() => finish(null))
  })
}

export async function captureAnnotationRegion({
  contents,
  view,
  rect,
  pageScale,
  contextId,
  token,
  request,
  drawnScale,
  isSameOverlay,
  isCurrent,
}: {
  contents: WebContents
  view: WebContentsView
  rect: BrowserElementRect
  pageScale: number
  contextId: number
  token: string
  request: number
  drawnScale: () => number
  isSameOverlay: () => boolean
  isCurrent: () => boolean
}): Promise<Uint8Array | null> {
  const { width, height } = view.getBounds()
  const zoom = contents.getZoomFactor()
  const scale = drawnScale()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (!isCurrent()) return null
    const bounds = annotationCaptureBounds(rect, { width, height }, zoom * scale * pageScale)
    if (!bounds) return null
    // capturePage reads the visible view, not a CDP screenshot. Time out without
    // detaching the debugger so the retained overlay can be resumed.
    const image = await Promise.race([
      contents.capturePage(bounds),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), CAPTURE_TIMEOUT_MS)
      }),
    ])
    if (!isCurrent() || image.isEmpty()) return null
    const current = view.getBounds()
    if (width !== current.width || height !== current.height) return null
    if (zoom !== contents.getZoomFactor() || scale !== drawnScale()) return null
    return image.toPNG({ scaleFactor: Math.max(1, ...image.getScaleFactors()) })
  } catch (error) {
    log.warn(`Could not capture a browser region: ${(error as Error).message}`)
    return null
  } finally {
    clearTimeout(timer)
    if (isSameOverlay()) {
      void contents.debugger
        .sendCommand('Runtime.evaluate', {
          expression: `globalThis.__kettuRegionReady?.(${JSON.stringify(token)}, ${request})`,
          contextId,
        })
        .catch((error: unknown) => log.warn(`Could not resume region annotation: ${String(error)}`))
    }
  }
}
