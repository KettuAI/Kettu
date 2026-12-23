import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { LinkSquare02Icon, PlayIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Bar } from '@renderer/components/ui/bar'
import { ProjectPathContext } from '@renderer/features/files/file-refs'
import { useIsLocallyOpenablePath } from '@renderer/features/files/wsl-local'
import { bytes as formatBytes, clock, duration } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { VIDEO_BOX } from './boxes'
import type { PlayedMedia } from './carried'
import { playerFailure } from './failure'
import { FRAME, FrameCaption, FrameRing, MEDIA_MAX_WIDTH } from './frame'
import { createStableVideoSource, reconcileStableVideoSource } from './local-video-source'
import { playOneAtATime, playStopped } from './playback'

/** The tallest a clip shows in the thread; the viewer shows it larger. */
const MAX_HEIGHT = 480

/** The speeds the poster's speed button steps through. */
const RATES = [1, 1.5, 2] as const

/**
 * A clip a reply names or the thread carries, in the images' frame: its first frame under a play
 * button, with its time, length and speed along the bottom, at most 600 px wide and 480 px high.
 * It never plays by itself and starts muted; once it plays, Chromium's own controls take over.
 * The frame opens the viewer, which takes over the player's moment; without `onOpen` it opens
 * none. `onFailed` hears an error or a clip with no picture.
 */
export const LocalVideo = memo(function LocalVideo({
  media,
  name,
  viewerKey,
  onOpen,
  onFailed,
}: {
  media: PlayedMedia
  name: string
  viewerKey?: string
  onOpen?: (from: HTMLElement) => void
  onFailed: (message: string | null) => void
}) {
  const { t } = useTranslation('session')
  const projectPath = useContext(ProjectPathContext)
  const projectOpenable = useIsLocallyOpenablePath(projectPath)
  const frame = useRef<HTMLSpanElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const [source, setSource] = useState(() => createStableVideoSource(media))
  const [ratio, setRatio] = useState<{ width: number; height: number } | null>(null)
  const [seconds, setSeconds] = useState<number | null>(null)
  const [time, setTime] = useState(0)
  const [rate, setRate] = useState(1)
  const [started, setStarted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(playOneAtATime, [])

  const nextSource = reconcileStableVideoSource(source, media, failedSrc)
  if (nextSource !== source) {
    setFailedSrc(null)
    setSource(nextSource)
    setRatio(null)
    setSeconds(null)
    setTime(0)
    setStarted(false)
    setError(null)
  }
  const activeMedia = nextSource.media
  const src = nextSource.src

  const box = useMemo(
    () =>
      ratio
        ? {
            width: `min(100%, ${MEDIA_MAX_WIDTH}px, ${(MAX_HEIGHT * ratio.width) / ratio.height}px)`,
            aspectRatio: `${ratio.width} / ${ratio.height}`,
          }
        : { ...VIDEO_BOX, maxWidth: MEDIA_MAX_WIDTH },
    [ratio],
  )
  const length = seconds !== null && Number.isFinite(seconds) ? seconds : null
  // Another host's file has no app of this computer's to open it (except local WSL 2 on Windows),
  // nor carried bytes a file.
  const external =
    activeMedia.kind === 'file' &&
    !isWeb &&
    (projectPath === null || projectOpenable) &&
    activeMedia.grant.url
  const size = formatBytes(activeMedia.kind === 'file' ? activeMedia.grant.size : activeMedia.size)

  const play = useCallback(() => {
    const player = video.current
    if (!player) return
    player.muted = true
    setError(null)
    player.play().catch((e: unknown) => {
      if (!playStopped(e)) setError(t('media.playFailed', { message: errorMessage(e) }))
    })
  }, [t])
  const nextRate = useCallback(() => {
    setRate((current) => {
      const next = RATES[(RATES.indexOf(current as (typeof RATES)[number]) + 1) % RATES.length]!
      if (video.current) video.current.playbackRate = next
      return next
    })
  }, [])
  const openExternal = useCallback((url: string) => {
    setError(null)
    window.kettu.media.openExternal(url).catch((e: unknown) => setError(errorMessage(e)))
  }, [])

  return (
    <span className="block w-full">
      <span
        ref={frame}
        data-viewer-key={viewerKey}
        style={box}
        className={cn(FRAME, 'group/media block')}
      >
        <video
          ref={video}
          src={src}
          controls={started}
          preload="metadata"
          muted
          playsInline
          aria-label={name}
          onPlay={() => setStarted(true)}
          // The poster's time and bar show only until it plays.
          onTimeUpdate={(event) => !started && setTime(event.currentTarget.currentTime)}
          onRateChange={(event) => setRate(event.currentTarget.playbackRate)}
          onLoadedMetadata={(event) => {
            const { videoWidth, videoHeight, duration: mediaDuration } = event.currentTarget
            // Chromium loads some formats, such as ProRes, with sound and a picture of 0 x 0.
            if (videoWidth === 0 || videoHeight === 0) {
              setFailedSrc(src)
              onFailed(null)
              return
            }
            setRatio((prev) =>
              prev && prev.width === videoWidth && prev.height === videoHeight
                ? prev
                : { width: videoWidth, height: videoHeight },
            )
            setSeconds((prev) => (prev === mediaDuration ? prev : mediaDuration))
          }}
          onError={(event) => {
            setFailedSrc(src)
            onFailed(playerFailure(event.currentTarget))
          }}
          className="block size-full object-contain"
        />
        {!started && (
          <>
            {onOpen ? (
              <button
                type="button"
                aria-label={t('media.openLarger')}
                onClick={() => frame.current && onOpen(frame.current)}
                className="absolute inset-0 cursor-zoom-in rounded-[inherit] outline-none focus-visible:shadow-[inset_0_0_0_1.5px_var(--focus-ring-color)]"
              />
            ) : null}
            <span
              aria-hidden
              className="pointer-events-none absolute inset-0 bg-linear-to-b from-transparent from-60% to-(--media-shade)"
            />
            <button
              type="button"
              aria-label={t('media.play', { name })}
              onClick={play}
              className="absolute top-[45%] left-1/2 grid size-12 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-(--media-control) text-(color:--media-control-ink) shadow-media-control transition-transform duration-(--duration-fast) focus-ring motion-safe:hover:scale-105 motion-safe:active:scale-100"
            >
              <HugeiconsIcon icon={PlayIcon} strokeWidth={1.9} aria-hidden className="size-4.5" />
            </button>
            <span className="pointer-events-none absolute inset-x-3 bottom-2.5 flex items-center gap-2.5 text-caption text-(color:--media-foreground) tabular">
              <span>{clock(time)}</span>
              <Bar
                className="flex-1 [--bar-fill:var(--media-foreground)] [--bar-height:--spacing(0.75)] [--bar-track:var(--media-track)]"
                value={length ? (time / length) * 100 : 0}
              />
              {length !== null && <span>{clock(length)}</span>}
              <button
                type="button"
                aria-label={t('media.speed', { rate })}
                onClick={nextRate}
                className="pointer-events-auto rounded-sm opacity-85 focus-ring hover:opacity-100"
              >
                {t('media.rate', { rate })}
              </button>
              {external && (
                <button
                  type="button"
                  aria-label={t('media.openWithDefault')}
                  title={t('media.openWithDefault')}
                  onClick={() => openExternal(external)}
                  className="pointer-events-auto grid place-items-center rounded-sm opacity-85 focus-ring hover:opacity-100"
                >
                  <HugeiconsIcon
                    icon={LinkSquare02Icon}
                    strokeWidth={1.9}
                    aria-hidden
                    className="size-3.25"
                  />
                </button>
              )}
            </span>
          </>
        )}
        <FrameRing />
      </span>
      <FrameCaption title={activeMedia.kind === 'file' ? activeMedia.path : name}>
        {[name, length !== null && duration(length * 1000), size].filter(Boolean).join(' · ')}
      </FrameCaption>
      {error && <span className="mt-0.5 block truncate text-meta text-danger">{error}</span>}
    </span>
  )
})
