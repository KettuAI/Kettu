// Shared helpers for validating uploaded Bot avatar image headers and selecting a matching
// canvas-encoded representation without mislabeling Safari's PNG fallback or flattening alpha.

import { BOT_AVATAR_MAX_BYTES, type BotAvatarMimeType } from './bots'

/** Target square edge length in pixels for uploaded Bot avatars. */
export const BOT_AVATAR_TARGET_PX = 160

/** File extension matching each allowed Bot avatar MIME type. */
export const BOT_AVATAR_EXT: Readonly<Record<BotAvatarMimeType, string>> = {
  'image/webp': 'webp',
  'image/png': 'png',
  'image/jpeg': 'jpg',
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG_FALLBACK_SIZES = [BOT_AVATAR_TARGET_PX, 128, 96, 64] as const

export interface EncodedSquareAvatar {
  mimeType: BotAvatarMimeType
  dataBase64: string
  previewUrl: string
}

export interface AvatarEncodeSurface {
  /** Whether the square image contains any pixel with alpha < 255. */
  hasTransparency(): boolean
  /** Encodes the square image drawn at `size x size` for `mime` and optional `quality`. */
  toDataURL(size: number, mime: BotAvatarMimeType, quality?: number): string
}

/** Sniffs the actual image format of Bot avatar bytes from their leading magic bytes. */
export function sniffBotAvatarMime(bytes: Uint8Array): BotAvatarMimeType | null {
  if (bytes.length >= PNG_MAGIC.length && PNG_MAGIC.every((byte, i) => bytes[i] === byte)) {
    return 'image/png'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  return null
}

function base64DecodedLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
}

function tryEncode(
  surface: AvatarEncodeSurface,
  size: number,
  mime: BotAvatarMimeType,
  maxBytes: number,
  quality?: number,
): EncodedSquareAvatar | null {
  const dataUrl = surface.toDataURL(size, mime, quality)
  const prefix = `data:${mime};base64,`
  // Browsers without WebP canvas encoding (such as Safari) fall back to PNG per spec; skip
  // attempts whose emitted data URL does not match the requested MIME type.
  if (!dataUrl.startsWith(prefix)) return null
  const dataBase64 = dataUrl.slice(prefix.length)
  const byteLen = base64DecodedLength(dataBase64)
  if (byteLen <= 0 || byteLen > maxBytes) return null
  return { mimeType: mime, dataBase64, previewUrl: dataUrl }
}

/**
 * Picks a canvas-encoded Bot avatar within `maxBytes` whose data URL prefix matches the reported
 * MIME type. Images with transparency stay on alpha-capable formats (WebP or PNG, scaling down
 * PNG if needed) so transparent backgrounds never flatten to black in JPEG.
 */
export function encodeSquareAvatar(
  surface: AvatarEncodeSurface,
  maxBytes = BOT_AVATAR_MAX_BYTES,
): EncodedSquareAvatar | null {
  for (const quality of [0.85, 0.65]) {
    const encoded = tryEncode(surface, BOT_AVATAR_TARGET_PX, 'image/webp', maxBytes, quality)
    if (encoded) return encoded
  }

  if (surface.hasTransparency()) {
    for (const size of PNG_FALLBACK_SIZES) {
      const encoded = tryEncode(surface, size, 'image/png', maxBytes)
      if (encoded) return encoded
    }
    return null
  }

  for (const quality of [0.75, 0.5]) {
    const encoded = tryEncode(surface, BOT_AVATAR_TARGET_PX, 'image/jpeg', maxBytes, quality)
    if (encoded) return encoded
  }
  for (const size of PNG_FALLBACK_SIZES) {
    const encoded = tryEncode(surface, size, 'image/png', maxBytes)
    if (encoded) return encoded
  }
  return null
}
