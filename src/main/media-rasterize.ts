// Offscreen sandboxed image-to-PNG rasterizer for copying images that Electron's nativeImage
// cannot decode directly (such as SVG containing <foreignObject>, WebP, AVIF, or GIF).
// Renders the image inside an isolated, offline Electron session via <img> so scripts never run
// and external subresources never load, then captures the compositor surface directly to PNG
// without relying on 2D canvas readback.

import { randomBytes } from 'node:crypto'
import { BrowserWindow, session, type Session, type WebContents } from 'electron'
import { MEDIA_SCHEME, MEDIA_TOKEN } from '@shared/media'
import { encodeNativeImageToPng } from './browser/png-encoder'
import { limitBroadcasts } from './events'
import { restrictPermissions } from './permissions'

export interface RasterSize {
  width: number
  height: number
}

export interface MediaRenderJob {
  bytes: Uint8Array
  mimeType: string
  initialSize: RasterSize
}

const PARTITION = 'kettu-media-render'
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'
const LOAD_TIMEOUT_MS = 10_000
const DECODE_TIMEOUT_MS = 5_000
const PAINT_SETTLE_MS = 200

const MIN_DIM = 1
export const MAX_RASTER_DIM = 4_096
export const MAX_RASTER_PIXELS = 16_777_216
export const MAX_RASTER_INPUT_BYTES = 32 * 1024 * 1024
export const DEFAULT_RASTER_SIZE: RasterSize = { width: 300, height: 150 }

const FRAME_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'"
const IMAGE_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox"

let renderSession: Session | null = null
const activeJobs = new Map<string, MediaRenderJob>()
let queue: Promise<unknown> = Promise.resolve()

function randomToken(): string {
  const bytes = randomBytes(16)
  let out = ''
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}

/** Clamps target raster dimensions within safe bounds while preserving aspect ratio. */
export function clampRasterSize(size: RasterSize): RasterSize {
  let width = Number.isFinite(size.width) && size.width > 0 ? size.width : DEFAULT_RASTER_SIZE.width
  let height =
    Number.isFinite(size.height) && size.height > 0 ? size.height : DEFAULT_RASTER_SIZE.height
  const maxEdge = Math.max(width, height)
  if (maxEdge > MAX_RASTER_DIM) {
    const scale = MAX_RASTER_DIM / maxEdge
    width *= scale
    height *= scale
  }
  const pixels = width * height
  if (pixels > MAX_RASTER_PIXELS) {
    const scale = Math.sqrt(MAX_RASTER_PIXELS / pixels)
    width *= scale
    height *= scale
  }
  return {
    width: Math.max(MIN_DIM, Math.round(width)),
    height: Math.max(MIN_DIM, Math.round(height)),
  }
}

/**
 * Only inline `data:` URLs (for embedded subresources inside an SVG) and the active ephemeral
 * `kettu-media://<token>/frame.html` or `/image` endpoints may load in the offscreen session.
 */
export function mayLoadMediaRenderUrl(url: string, jobs: ReadonlyMap<string, unknown>): boolean {
  if (url.startsWith('data:')) return true
  const parsed = URL.parse(url)
  if (!parsed || parsed.protocol !== `${MEDIA_SCHEME}:` || parsed.search !== '') return false
  if (!MEDIA_TOKEN.test(parsed.hostname) || !jobs.has(parsed.hostname)) return false
  return parsed.pathname === '/frame.html' || parsed.pathname === '/image'
}

/** Answers requests on the isolated offscreen render session's `kettu-media:` handler. */
export function respondMediaRenderRequest(
  request: Request,
  jobs: ReadonlyMap<string, MediaRenderJob>,
): Response {
  if (request.method !== 'GET') return new Response(null, { status: 405 })
  const parsed = URL.parse(request.url)
  if (!parsed || parsed.protocol !== `${MEDIA_SCHEME}:` || parsed.search !== '') {
    return new Response(null, { status: 404 })
  }
  const token = parsed.hostname
  const job = MEDIA_TOKEN.test(token) ? jobs.get(token) : undefined
  if (!job) return new Response(null, { status: 404 })

  if (parsed.pathname === '/frame.html') {
    const { width, height } = job.initialSize
    const html =
      '<!doctype html><html><head><meta charset="utf-8">' +
      `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">` +
      '<style>' +
      'html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}' +
      'img{position:fixed;top:0;left:0;display:block;object-fit:contain}' +
      '</style></head><body>' +
      `<img src="${MEDIA_SCHEME}://${token}/image" style="width:${width}px;height:${height}px" alt="">` +
      '</body></html>'
    return new Response(html, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': FRAME_CSP,
      },
    })
  }

  if (parsed.pathname === '/image') {
    return new Response(new Uint8Array(job.bytes), {
      status: 200,
      headers: {
        'Content-Type': job.mimeType,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': IMAGE_CSP,
      },
    })
  }

  return new Response(null, { status: 404 })
}

function getRenderSession(): Session {
  if (renderSession) return renderSession
  const ses = session.fromPartition(PARTITION, { cache: false })
  restrictPermissions(
    ses,
    () => false,
    () => true,
  )
  ses.on('will-download', (_, item) => item.cancel())
  ses.protocol.handle(MEDIA_SCHEME, (request) => respondMediaRenderRequest(request, activeJobs))
  ses.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !mayLoadMediaRenderUrl(details.url, activeJobs) })
  })
  renderSession = ses
  return ses
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function waitForPaintedFrame(contents: WebContents, timeoutMs = PAINT_SETTLE_MS): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      contents.removeListener('paint', done)
      resolve()
    }
    const timer = setTimeout(done, timeoutMs)
    contents.once('paint', done)
    if (!contents.isDestroyed()) contents.invalidate()
  })
}

async function captureImage(
  bytes: Uint8Array,
  mimeType: string,
  requestedSize: RasterSize | null,
): Promise<Uint8Array | null> {
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_RASTER_INPUT_BYTES ||
    !mimeType.startsWith('image/')
  ) {
    return null
  }
  const initialSize = requestedSize ? clampRasterSize(requestedSize) : DEFAULT_RASTER_SIZE
  const token = randomToken()
  let win: BrowserWindow | null = null

  try {
    activeJobs.set(token, { bytes, mimeType, initialSize })
    win = new BrowserWindow({
      show: false,
      width: initialSize.width,
      height: initialSize.height,
      minWidth: MIN_DIM,
      minHeight: MIN_DIM,
      useContentSize: true,
      enableLargerThanScreen: true,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      webPreferences: {
        offscreen: true,
        session: getRenderSession(),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        disableDialogs: true,
        spellcheck: false,
        backgroundThrottling: false,
      },
    })
    const contents = win.webContents
    limitBroadcasts(contents, [])
    contents.setAudioMuted(true)
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', (event) => event.preventDefault())
    contents.setZoomFactor(1)

    const loaded = await withTimeout(
      contents.loadURL(`${MEDIA_SCHEME}://${token}/frame.html`).then(
        () => true,
        () => false,
      ),
      LOAD_TIMEOUT_MS,
    )
    if (!loaded || win.isDestroyed()) return null

    const decoded = await withTimeout(
      contents
        .executeJavaScript(
          `(async () => {
            const img = document.querySelector('img')
            if (!img) return null
            try { await img.decode() } catch { return null }
            return {
              width: Number.isFinite(img.naturalWidth) ? img.naturalWidth : 0,
              height: Number.isFinite(img.naturalHeight) ? img.naturalHeight : 0,
            }
          })()`,
        )
        .catch(() => null) as Promise<{ width: number; height: number } | null>,
      DECODE_TIMEOUT_MS,
    )
    if (!decoded || win.isDestroyed()) return null

    let target = initialSize
    if (!requestedSize) {
      target = clampRasterSize({
        width: decoded.width > 0 ? decoded.width : DEFAULT_RASTER_SIZE.width,
        height: decoded.height > 0 ? decoded.height : DEFAULT_RASTER_SIZE.height,
      })
      if (target.width !== initialSize.width || target.height !== initialSize.height) {
        win.setContentSize(target.width, target.height)
        const resized = await withTimeout(
          contents
            .executeJavaScript(
              `(() => {
                const img = document.querySelector('img')
                if (!img) return false
                img.style.width = '${target.width}px'
                img.style.height = '${target.height}px'
                return true
              })()`,
            )
            .catch(() => false),
          DECODE_TIMEOUT_MS,
        )
        if (!resized || win.isDestroyed()) return null
      }
    }

    // Wait two animation frames and one offscreen paint cycle so the decoded image is committed.
    await withTimeout(
      contents
        .executeJavaScript(
          'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))',
        )
        .catch(() => false),
      DECODE_TIMEOUT_MS,
    )
    if (win.isDestroyed()) return null
    await waitForPaintedFrame(contents)
    if (win.isDestroyed()) return null

    const captured = await contents.capturePage({
      x: 0,
      y: 0,
      width: target.width,
      height: target.height,
    })
    if (captured.isEmpty()) return null
    const png = await encodeNativeImageToPng(captured)
    return png.byteLength > 0 ? new Uint8Array(png.buffer, png.byteOffset, png.byteLength) : null
  } catch {
    return null
  } finally {
    activeJobs.delete(token)
    if (win && !win.isDestroyed()) win.destroy()
  }
}

/**
 * Serializes offscreen image-to-PNG renders to avoid memory spikes when copying multiple images.
 */
export function rasterizeImageToPng(
  bytes: Uint8Array,
  mimeType: string,
  size: RasterSize | null,
): Promise<Uint8Array | null> {
  const run = queue.then(() => captureImage(bytes, mimeType, size))
  queue = run.catch(() => {})
  return run
}
