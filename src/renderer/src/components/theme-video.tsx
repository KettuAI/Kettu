// A theme's video background. The video is in the page only while it plays: reduced motion shows
// its first frame as an image, and a hidden or minimized window keeps the frame it stopped at until it is back.

import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { keptVideoStill, releaseVideo, videoStill } from '@renderer/lib/theme-video-still'

interface ThemeVideoProps {
  /** Names the video across updates of its theme, whose `url` changes with each. */
  asset: string
  url: string
  /** Shows the first frame instead of playing. */
  still: boolean
  className: string
  style: CSSProperties
  blurred?: boolean
}

function PlayingVideo({
  url,
  startAt,
  className,
  style,
  blurred,
  onPlaying,
  onRelease,
}: {
  url: string
  startAt: () => number
  className: string
  style: CSSProperties
  blurred?: boolean
  onPlaying: () => void
  onRelease: (video: HTMLVideoElement) => void
}) {
  const ref = useRef<HTMLVideoElement>(null)
  const start = useEffectEvent((video: HTMLVideoElement) => {
    const from = startAt()
    video.src = url
    if (from > 0) video.currentTime = from
    void video.play().catch(() => {})
  })
  const release = useEffectEvent((video: HTMLVideoElement) => {
    onRelease(video)
    releaseVideo(video)
  })
  useLayoutEffect(() => {
    const video = ref.current
    if (!video) return
    start(video)
    return () => release(video)
  }, [])
  return (
    <video
      ref={ref}
      muted
      loop
      playsInline
      preload="auto"
      disablePictureInPicture
      disableRemotePlayback
      aria-hidden
      onPlaying={onPlaying}
      className={className}
      data-blur={blurred ? 'true' : undefined}
      style={style}
    />
  )
}

export function ThemeVideo(props: ThemeVideoProps) {
  return <ThemeVideoOf key={`${props.asset} ${props.url}`} {...props} />
}

function ThemeVideoOf({ asset, url, still, className, style, blurred }: ThemeVideoProps) {
  const hidden = useSyncExternalStore(subscribePageVisibility, isPageHidden, () => false)
  const playing = !still && !hidden
  const [image, setImage] = useState(() => keptVideoStill(asset, url))
  // Whether the canvas holds the frame the video was released at.
  const [held, setHeld] = useState(false)
  const [moving, setMoving] = useState(false)
  const canvas = useRef<HTMLCanvasElement>(null)
  const resumeAt = useRef(0)

  const wanted = still && !hidden && image === undefined
  useEffect(() => {
    if (!wanted) return
    let cancelled = false
    void videoStill(asset, url).then((next) => {
      if (!cancelled) setImage(next)
    })
    return () => {
      cancelled = true
    }
  }, [wanted, asset, url])

  const hold = (video: HTMLVideoElement): void => {
    setMoving(false)
    const box = canvas.current
    const context = box?.getContext('2d')
    if (!box || !context || video.readyState < 2) return
    box.width = video.videoWidth
    box.height = video.videoHeight
    context.drawImage(video, 0, 0)
    resumeAt.current = video.currentTime
    setHeld(true)
  }
  const letGo = (): void => {
    if (canvas.current) canvas.current.width = canvas.current.height = 0
    setHeld(false)
  }

  const showsHeld = held && !(still && image === null)
  const showsImage = typeof image === 'string' && (still || !moving)
  const blur = blurred ? 'true' : undefined
  return (
    <>
      {playing && (
        <PlayingVideo
          url={url}
          startAt={() => (held ? resumeAt.current : 0)}
          className={className}
          // The picture stays until a frame is there. Drawn together, translucent ones add up.
          style={!moving && (showsHeld || showsImage) ? { ...style, opacity: 0 } : style}
          blurred={blurred}
          onPlaying={() => {
            setMoving(true)
            letGo()
          }}
          onRelease={hold}
        />
      )}
      {showsImage && (
        <img
          src={image}
          alt=""
          aria-hidden
          draggable={false}
          decoding="sync"
          onLoad={() => {
            if (still) letGo()
          }}
          className={className}
          data-blur={blur}
          style={showsHeld ? { ...style, opacity: 0 } : style}
        />
      )}
      <canvas
        ref={canvas}
        aria-hidden
        className={className}
        data-blur={blur}
        style={showsHeld ? style : { ...style, display: 'none' }}
      />
    </>
  )
}
