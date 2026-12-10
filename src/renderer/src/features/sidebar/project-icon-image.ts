// Client-side image validation, SVG sanitization, and <= 64px canvas downscaling for project icons.
// Runs in both Desktop and Web renderers so oversized PNG/WebP/ICO/SVG files are reduced to crisp
// lightweight icons before ever being sent to `projects.update`.

import {
  PROJECT_ICON_IMAGE_MAX_BYTES,
  PROJECT_ICON_IMAGE_MAX_PX,
  PROJECT_ICON_SOURCE_MAX_BYTES,
  PROJECT_ICON_SVG_MAX_BYTES,
  sanitizeSvgMarkup,
  type DetectedProjectIcon,
  type ProjectIcon,
  type ProjectIconSourceMimeType,
} from '@shared/project-icon'

export type ProjectIconImageError = 'tooLarge' | 'unsupportedFormat' | 'invalidImage'

export type ProjectIconImageResult =
  | { ok: true; icon: Extract<ProjectIcon, { kind: 'image' }> }
  | { ok: false; error: ProjectIconImageError }

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const utf8Strict = new TextDecoder('utf-8', { fatal: true })
const utf8Encoder = new TextEncoder()

function ascii(bytes: Uint8Array, at: number, len: number): string {
  let out = ''
  for (let i = 0; i < len; i++) out += String.fromCharCode(bytes[at + i]!)
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, Math.min(i + chunk, bytes.length))
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

function base64DecodedLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
}

function sniffSourceMime(bytes: Uint8Array): ProjectIconSourceMimeType | null {
  if (bytes.length >= 24 && PNG_MAGIC.every((b, i) => bytes[i] === b)) {
    return 'image/png'
  }
  if (bytes.length >= 16 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    return 'image/webp'
  }
  if (
    bytes.length >= 22 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x01 &&
    bytes[3] === 0x00
  ) {
    const count = bytes[4]! | (bytes[5]! << 8)
    if (count >= 1 && count <= 64 && 6 + count * 16 <= bytes.length) {
      return 'image/x-icon'
    }
  }
  if (!bytes.includes(0)) {
    try {
      const head = utf8Strict.decode(bytes.subarray(0, Math.min(bytes.length, 1024)))
      const trimmed = head
        .replace(/^\uFEFF/, '')
        .trimStart()
        .toLowerCase()
      if (
        trimmed.startsWith('<svg') ||
        trimmed.startsWith('<?xml') ||
        trimmed.startsWith('<!doctype svg') ||
        trimmed.startsWith('<!--')
      ) {
        return 'image/svg+xml'
      }
    } catch {
      return null
    }
  }
  return null
}

function loadHtmlImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => {
      resolve(img.naturalWidth > 0 && img.naturalHeight > 0 ? img : null)
    }
    img.onerror = () => resolve(null)
    img.src = src
  })
}

function encodeCanvasAt(img: HTMLImageElement, width: number, height: number): string | null {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.clearRect(0, 0, width, height)
  ctx.drawImage(img, 0, 0, width, height)

  const attempts: Array<{ mime: 'image/png' | 'image/webp'; quality?: number }> = [
    { mime: 'image/png' },
    { mime: 'image/webp', quality: 0.9 },
    { mime: 'image/webp', quality: 0.75 },
  ]
  for (const attempt of attempts) {
    const dataUrl =
      attempt.quality === undefined
        ? canvas.toDataURL(attempt.mime)
        : canvas.toDataURL(attempt.mime, attempt.quality)
    const prefix = `data:${attempt.mime};base64,`
    if (!dataUrl.startsWith(prefix)) continue
    const base64 = dataUrl.slice(prefix.length)
    const byteLen = base64DecodedLength(base64)
    if (byteLen > 0 && byteLen <= PROJECT_ICON_IMAGE_MAX_BYTES) {
      return dataUrl
    }
  }
  return null
}

function rasterizeImage(img: HTMLImageElement, allowUpscale: boolean): string | null {
  const maxSide = Math.max(img.naturalWidth, img.naturalHeight)
  if (maxSide <= 0) return null
  const scale = allowUpscale
    ? PROJECT_ICON_IMAGE_MAX_PX / maxSide
    : Math.min(1, PROJECT_ICON_IMAGE_MAX_PX / maxSide)
  const width = Math.max(1, Math.round(img.naturalWidth * scale))
  const height = Math.max(1, Math.round(img.naturalHeight * scale))
  const primary = encodeCanvasAt(img, width, height)
  if (primary) return primary

  // If a noisy 64px PNG exceeds 32 KB on a browser lacking WebP encode, retry at 48px.
  if (Math.max(width, height) > 48) {
    const fallbackScale = 48 / maxSide
    return encodeCanvasAt(
      img,
      Math.max(1, Math.round(img.naturalWidth * fallbackScale)),
      Math.max(1, Math.round(img.naturalHeight * fallbackScale)),
    )
  }
  return null
}

async function prepareSanitizedSvg(rawText: string): Promise<ProjectIconImageResult> {
  const sanitizedForRaster = sanitizeSvgMarkup(rawText, {
    maxBytes: 256 * 1024,
    maxPx: PROJECT_ICON_IMAGE_MAX_PX,
  })
  if (!sanitizedForRaster) return { ok: false, error: 'invalidImage' }

  const previewBytes = utf8Encoder.encode(sanitizedForRaster)
  const previewDataUrl = `data:image/svg+xml;base64,${bytesToBase64(previewBytes)}`
  const img = await loadHtmlImage(previewDataUrl)
  if (img) {
    const rasterized = rasterizeImage(img, true)
    if (rasterized) {
      return { ok: true, icon: { kind: 'image', value: '', dataUrl: rasterized } }
    }
  }

  // Fallback to storing compact sanitized SVG if canvas rasterization is unavailable.
  const compactSvg = sanitizeSvgMarkup(rawText, {
    maxBytes: PROJECT_ICON_SVG_MAX_BYTES,
    maxPx: PROJECT_ICON_IMAGE_MAX_PX,
  })
  if (!compactSvg) return { ok: false, error: 'invalidImage' }
  const compactBytes = utf8Encoder.encode(compactSvg)
  return {
    ok: true,
    icon: {
      kind: 'image',
      value: '',
      dataUrl: `data:image/svg+xml;base64,${bytesToBase64(compactBytes)}`,
    },
  }
}

/** Validates, sanitizes, and scales a user-selected image File to a <= 64px ProjectIcon draft. */
export async function prepareProjectIconFromFile(file: File): Promise<ProjectIconImageResult> {
  if (file.size === 0) return { ok: false, error: 'invalidImage' }
  if (file.size > PROJECT_ICON_SOURCE_MAX_BYTES) return { ok: false, error: 'tooLarge' }

  const buffer = await file.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  if (bytes.byteLength === 0) return { ok: false, error: 'invalidImage' }
  if (bytes.byteLength > PROJECT_ICON_SOURCE_MAX_BYTES) return { ok: false, error: 'tooLarge' }

  const mime = sniffSourceMime(bytes)
  if (!mime) return { ok: false, error: 'unsupportedFormat' }

  if (mime === 'image/svg+xml') {
    let text: string
    try {
      text = utf8Strict.decode(bytes)
    } catch {
      return { ok: false, error: 'invalidImage' }
    }
    return prepareSanitizedSvg(text)
  }

  const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }))
  try {
    const img = await loadHtmlImage(blobUrl)
    if (!img) return { ok: false, error: 'invalidImage' }
    const dataUrl = rasterizeImage(img, false)
    if (!dataUrl) return { ok: false, error: 'invalidImage' }
    return { ok: true, icon: { kind: 'image', value: '', dataUrl } }
  } finally {
    URL.revokeObjectURL(blobUrl)
  }
}

/** Scales and sanitizes an auto-detected repository icon candidate into a <= 64px ProjectIcon draft. */
export async function prepareProjectIconFromDetected(
  candidate: DetectedProjectIcon,
): Promise<ProjectIconImageResult> {
  if (candidate.mimeType === 'image/svg+xml') {
    const prefix = 'data:image/svg+xml;base64,'
    if (!candidate.dataUrl.startsWith(prefix)) return { ok: false, error: 'invalidImage' }
    try {
      const binary = atob(candidate.dataUrl.slice(prefix.length))
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      const text = utf8Strict.decode(bytes)
      return prepareSanitizedSvg(text)
    } catch {
      return { ok: false, error: 'invalidImage' }
    }
  }

  const img = await loadHtmlImage(candidate.dataUrl)
  if (!img) return { ok: false, error: 'invalidImage' }
  const dataUrl = rasterizeImage(img, false)
  if (!dataUrl) return { ok: false, error: 'invalidImage' }
  return { ok: true, icon: { kind: 'image', value: '', dataUrl } }
}
