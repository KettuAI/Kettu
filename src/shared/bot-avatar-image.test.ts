import { describe, expect, it } from 'vitest'
import {
  encodeSquareAvatar,
  sniffBotAvatarMime,
  type AvatarEncodeSurface,
} from './bot-avatar-image'

const SMALL_BASE64 = 'AQIDBA==' // 4 bytes
const OVERSIZED_BASE64 = 'A'.repeat(100_000) // ~75 KB

describe('sniffBotAvatarMime', () => {
  it('identifies PNG, WebP and JPEG magic bytes', () => {
    expect(
      sniffBotAvatarMime(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBe('image/png')
    expect(
      sniffBotAvatarMime(
        Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
      ),
    ).toBe('image/webp')
    expect(sniffBotAvatarMime(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
  })

  it('returns null for unsupported or truncated formats', () => {
    expect(sniffBotAvatarMime(new Uint8Array())).toBeNull()
    expect(sniffBotAvatarMime(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toBeNull()
    expect(
      sniffBotAvatarMime(
        Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]),
      ),
    ).toBeNull()
    expect(sniffBotAvatarMime(new TextEncoder().encode('GIF89a'))).toBeNull()
    expect(sniffBotAvatarMime(new TextEncoder().encode('<svg></svg>'))).toBeNull()
  })
})

describe('encodeSquareAvatar', () => {
  it('uses WebP when the browser supports encoding it', () => {
    const calls: string[] = []
    const surface: AvatarEncodeSurface = {
      hasTransparency: () => true,
      toDataURL: (size, mime, quality) => {
        calls.push(`${size}:${mime}:${quality ?? ''}`)
        return `data:${mime};base64,${SMALL_BASE64}`
      },
    }
    const result = encodeSquareAvatar(surface)
    expect(result).toEqual({
      mimeType: 'image/webp',
      dataBase64: SMALL_BASE64,
      previewUrl: `data:image/webp;base64,${SMALL_BASE64}`,
    })
    expect(calls).toEqual(['160:image/webp:0.85'])
  })

  it('skips Safari PNG fallback on WebP attempts and preserves transparency as PNG instead of JPEG', () => {
    const calls: string[] = []
    const surface: AvatarEncodeSurface = {
      hasTransparency: () => true,
      toDataURL: (size, mime, quality) => {
        calls.push(`${size}:${mime}:${quality ?? ''}`)
        // Safari returns PNG bytes when asked to encode WebP.
        if (mime === 'image/webp') return `data:image/png;base64,${SMALL_BASE64}`
        return `data:${mime};base64,${SMALL_BASE64}`
      },
    }
    const result = encodeSquareAvatar(surface)
    expect(result).toEqual({
      mimeType: 'image/png',
      dataBase64: SMALL_BASE64,
      previewUrl: `data:image/png;base64,${SMALL_BASE64}`,
    })
    expect(calls).toEqual(['160:image/webp:0.85', '160:image/webp:0.65', '160:image/png:'])
  })

  it('downscales transparent PNG on Safari instead of converting to opaque JPEG', () => {
    const calls: string[] = []
    const surface: AvatarEncodeSurface = {
      hasTransparency: () => true,
      toDataURL: (size, mime) => {
        calls.push(`${size}:${mime}`)
        if (mime === 'image/webp') return `data:image/png;base64,${SMALL_BASE64}`
        if (mime === 'image/png' && size > 96) return `data:image/png;base64,${OVERSIZED_BASE64}`
        return `data:${mime};base64,${SMALL_BASE64}`
      },
    }
    const result = encodeSquareAvatar(surface)
    expect(result?.mimeType).toBe('image/png')
    expect(calls).toEqual([
      '160:image/webp',
      '160:image/webp',
      '160:image/png',
      '128:image/png',
      '96:image/png',
    ])
  })

  it('falls back to JPEG for opaque images when WebP encoding is unavailable', () => {
    const calls: string[] = []
    const surface: AvatarEncodeSurface = {
      hasTransparency: () => false,
      toDataURL: (size, mime, quality) => {
        calls.push(`${size}:${mime}:${quality ?? ''}`)
        if (mime === 'image/webp') return `data:image/png;base64,${SMALL_BASE64}`
        return `data:${mime};base64,${SMALL_BASE64}`
      },
    }
    const result = encodeSquareAvatar(surface)
    expect(result).toEqual({
      mimeType: 'image/jpeg',
      dataBase64: SMALL_BASE64,
      previewUrl: `data:image/jpeg;base64,${SMALL_BASE64}`,
    })
    expect(calls).toEqual(['160:image/webp:0.85', '160:image/webp:0.65', '160:image/jpeg:0.75'])
  })
})
