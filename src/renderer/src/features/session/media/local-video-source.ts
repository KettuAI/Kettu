import { sameMediaGrant } from '@shared/media'
import { playedUrl, type PlayedMedia } from './carried'

export interface StableVideoSource {
  media: PlayedMedia
  src: string
}

/** Creates the initial stable source state for an inline video preview. */
export function createStableVideoSource(media: PlayedMedia): StableVideoSource {
  return { media, src: playedUrl(media) }
}

/**
 * Keeps the active `<video>` URL stable across unrelated re-renders and grant/token refreshes
 * when the underlying file or carried payload has not changed. Switches to the new URL when the
 * underlying content genuinely changed or when the previous URL failed to load (`failedSrc`).
 */
export function reconcileStableVideoSource(
  prev: StableVideoSource,
  next: PlayedMedia,
  failedSrc: string | null = null,
): StableVideoSource {
  if (prev.media.kind === 'file' && next.kind === 'file') {
    if (prev.media.path === next.path && prev.media.grant.url === next.grant.url) {
      return prev
    }
    if (
      failedSrc !== prev.src &&
      prev.media.path === next.path &&
      sameMediaGrant(prev.media.grant, next.grant)
    ) {
      return prev
    }
    return { media: next, src: next.grant.url }
  }
  if (
    prev.media.kind === 'carried' &&
    next.kind === 'carried' &&
    prev.media.mimeType === next.mimeType &&
    prev.media.data === next.data
  ) {
    return prev
  }
  const nextSrc = playedUrl(next)
  return prev.src === nextSrc ? prev : { media: next, src: nextSrc }
}
