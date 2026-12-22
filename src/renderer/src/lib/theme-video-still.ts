// The first frame of a theme's video background as an image, taken once per video and kept, so
// reduced motion shows a picture without a video in the page.

interface Still {
  url: string
  /** The picture's blob URL, null when the video gave none, undefined while it is being taken. */
  image: string | null | undefined
  taken: Promise<string | null>
}

const LOAD_TIMEOUT_MS = 15_000
const stills = new Map<string, Still>()

/** Frees the decoder and the buffered frames now instead of at the next garbage collection. */
export function releaseVideo(video: HTMLVideoElement): void {
  video.pause()
  video.removeAttribute('src')
  video.load()
}

function encode(video: HTMLVideoElement): Promise<Blob | null> {
  const canvas = document.createElement('canvas')
  canvas.width = video.videoWidth
  canvas.height = video.videoHeight
  const context = canvas.getContext('2d')
  if (!context || canvas.width === 0 || canvas.height === 0) return Promise.resolve(null)
  context.drawImage(video, 0, 0)
  // WebP keeps the transparency a WebM video may have.
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.92))
}

async function takeFirstFrame(url: string): Promise<string | null> {
  const video = document.createElement('video')
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      video.addEventListener('loadeddata', () => resolve(), { once: true })
      video.addEventListener('error', () => reject(new Error('unreadable video')), { once: true })
      timer = setTimeout(() => reject(new Error('video timed out')), LOAD_TIMEOUT_MS)
      video.crossOrigin = 'anonymous'
      video.muted = true
      video.preload = 'auto'
      video.src = url
    })
    const blob = await encode(video)
    return blob ? URL.createObjectURL(blob) : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    releaseVideo(video)
  }
}

/** The kept picture of the video at `url`: null when it gave none, undefined when not taken yet. */
export function keptVideoStill(asset: string, url: string): string | null | undefined {
  const still = stills.get(asset)
  return still?.url === url ? still.image : undefined
}

/**
 * The first frame of the video `asset` names. A failure is kept like a picture, so nothing tries
 * again until the video's URL changes, as it does when the theme is updated.
 */
export function videoStill(asset: string, url: string): Promise<string | null> {
  const kept = stills.get(asset)
  if (kept?.url === url) return kept.taken
  if (kept) {
    void kept.taken.then((image) => {
      if (image) URL.revokeObjectURL(image)
    })
  }
  const still: Still = { url, image: undefined, taken: takeFirstFrame(url) }
  stills.set(asset, still)
  void still.taken.then((image) => {
    still.image = image
  })
  return still.taken
}
