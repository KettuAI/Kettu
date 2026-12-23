import { useEffect, useMemo, useState } from 'react'
import { playedUrl, samePlayed, type PlayedMedia } from './carried'
import { playerFailure } from './failure'
import { MediaCaption } from './media-caption'
import { playOneAtATime } from './playback'

/**
 * A sound a reply names or the thread carries, with Chromium's audio controls, as wide as the
 * column up to 420 px.
 */
export function LocalAudio({
  media,
  name,
  onFailed,
}: {
  media: PlayedMedia
  name: string
  onFailed: (message: string | null) => void
}) {
  // The length goes with what it was read from, so an overwritten file never shows its old one.
  const [read, setRead] = useState<{ media: PlayedMedia; seconds: number } | null>(null)
  const seconds = read && samePlayed(read.media, media) ? read.seconds : null
  const src = useMemo(() => playedUrl(media), [media])
  useEffect(playOneAtATime, [])
  return (
    <span className="group/media block w-full max-w-[calc(420px*var(--ui-scale))]">
      <audio
        src={src}
        controls
        preload="metadata"
        aria-label={name}
        onLoadedMetadata={(event) => setRead({ media, seconds: event.currentTarget.duration })}
        onError={(event) => onFailed(playerFailure(event.currentTarget))}
        className="block w-full"
      />
      <MediaCaption media={media} name={name} seconds={seconds} />
    </span>
  )
}
