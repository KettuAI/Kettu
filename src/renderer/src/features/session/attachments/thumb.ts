// A replayed image has no thumbnail: the host cannot draw one, so the renderer makes it from the
// bytes the thread store keeps, the first time its tile shows, and uses it for the rest of the run.

import type { Attachment } from '@shared/thread'
import { host } from '@renderer/lib/host'
import { prepareImage } from '../composer/image-work'

// 图片缩略图 dataURL LRU 缓存，限制条数与总字符预算，防止长时运行堆内存无限增长。
const MAX_THUMBS = 120
const MAX_THUMB_CHARS = 16 * 1024 * 1024
const thumbs = new Map<string, string | null>()
let thumbChars = 0
const pending = new Map<string, Promise<string | null>>()

function rememberThumb(hash: string, thumb: string | null): void {
  const prev = thumbs.get(hash)
  if (prev !== undefined) {
    if (prev) thumbChars -= prev.length
    thumbs.delete(hash)
  }
  thumbs.set(hash, thumb)
  if (thumb) thumbChars += thumb.length
  while ((thumbs.size > MAX_THUMBS || thumbChars > MAX_THUMB_CHARS) && thumbs.size > 1) {
    const oldest = thumbs.keys().next().value
    if (oldest === undefined) break
    const value = thumbs.get(oldest)
    if (value) thumbChars -= value.length
    thumbs.delete(oldest)
  }
}

/** An image attachment's thumbnail, made once for its bytes and kept by their hash. */
export function replayThumb(
  sessionId: string,
  attachment: Pick<Attachment, 'type' | 'thumb' | 'blob'>,
): Promise<string | null> {
  if (attachment.thumb) return Promise.resolve(attachment.thumb)
  const hash = attachment.blob
  if (attachment.type !== 'image' || !hash) return Promise.resolve(null)
  if (thumbs.has(hash)) {
    const cached = thumbs.get(hash) ?? null
    // 命中时刷新 LRU 顺序。
    thumbs.delete(hash)
    thumbs.set(hash, cached)
    return Promise.resolve(cached)
  }
  const running = pending.get(hash)
  if (running) return running
  const request = host('sessions.blob', { sessionId, hash })
    .then(({ mimeType, bytes }) => prepareImage(new Blob([bytes], { type: mimeType })))
    .then((image) => image.thumb)
    .catch(() => null)
    .then((thumb) => {
      rememberThumb(hash, thumb)
      pending.delete(hash)
      return thumb
    })
  pending.set(hash, request)
  return request
}
