// Read-only URL scheme contract for active theme package assets and strict MIME allowlist.

import { normalizePackageAssetPath, SVG_FILTER_FRAGMENT_ID } from './theme-paths'
import { BUILTIN_THEME_ID, THEME_ID, type Theme } from './themes'

export const THEME_SCHEME = 'kettu-theme'
export const THEME_TWEAK_ASSET_PREFIX = 'assets/tweaks/'

export function isThemeTweakAssetPath(assetPath: string): boolean {
  return assetPath.startsWith(THEME_TWEAK_ASSET_PREFIX)
}

/**
 * Whether `assetPath` is an image the theme's validated manifest names as its preview: the only
 * files of a theme that is not in use that may be read, so its card can show its cover.
 */
export function isThemePreviewAsset(theme: Theme | null | undefined, assetPath: string): boolean {
  if (!theme || isThemeTweakAssetPath(assetPath)) return false
  return (
    assetPath === theme.preview ||
    assetPath === theme.previews?.light ||
    assetPath === theme.previews?.dark
  )
}

const MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
}

const VIDEO_EXTS = new Set(['.mp4', '.webm'])
const ANIMATED_IMAGE_EXTS = new Set(['.gif', '.webp', '.avif'])
const FONT_EXTS = new Set(['.woff2', '.ttf', '.otf'])
const AUDIO_EXTS = new Set(['.wav', '.mp3', '.ogg', '.m4a', '.flac'])
const RAW_TRAVERSAL = /(?:^|\/)\.\.?(?:\/|$)|%2e|%2f|%5c|%00|\\|\0/i
const VALID_REVISION_SEARCH = /^\?v=[0-9]{1,16}$/

function assetExtension(assetPath: string): string {
  const slash = assetPath.lastIndexOf('/')
  const name = slash >= 0 ? assetPath.slice(slash + 1) : assetPath
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot).toLowerCase() : ''
}

/** Strict MIME type for a validated package asset, excluding code JSON on the browser scheme. */
export function themeAssetMimeType(
  assetPath: string,
  options: { allowCode?: boolean } = {},
): string | null {
  const ext = assetExtension(assetPath)
  if (options.allowCode && ext === '.json') return 'application/json'
  return MEDIA_MIME_BY_EXT[ext] ?? null
}

export function isThemeVideoAsset(assetPath: string): boolean {
  return VIDEO_EXTS.has(assetExtension(assetPath))
}

export function isThemeAnimatedImageAsset(assetPath: string): boolean {
  return ANIMATED_IMAGE_EXTS.has(assetExtension(assetPath))
}

export function isThemeFontAsset(assetPath: string): boolean {
  return FONT_EXTS.has(assetExtension(assetPath))
}

export function isThemeAudioAsset(assetPath: string): boolean {
  return AUDIO_EXTS.has(assetExtension(assetPath))
}

/** Builds a `kettu-theme://` URL for an active theme's asset, or null when invalid. */
export function themeAssetUrl(
  themeId: string,
  assetPath: string,
  revision?: number,
  fragment?: string,
): string | null {
  if (!THEME_ID.test(themeId)) return null
  const normalized = normalizePackageAssetPath(assetPath)
  if (!normalized) return null
  if (themeId === BUILTIN_THEME_ID && !isThemeTweakAssetPath(normalized)) return null
  const mimeType = themeAssetMimeType(normalized, { allowCode: false })
  if (!mimeType) return null
  if (fragment !== undefined) {
    if (mimeType !== 'image/svg+xml' || !SVG_FILTER_FRAGMENT_ID.test(fragment)) return null
  }
  const encodedPath = normalized
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  const rev =
    typeof revision === 'number' && Number.isInteger(revision) && revision > 0
      ? `?v=${revision}`
      : ''
  const hash = fragment !== undefined ? `#${fragment}` : ''
  return `${THEME_SCHEME}://${themeId}/${encodedPath}${rev}${hash}`
}

export interface ParsedThemeAssetUrl {
  themeId: string
  assetPath: string
  mimeType: string
  fragment?: string
}

/** Parses and validates a `kettu-theme://` URL, rejecting traversal, wrong schemes, and non-assets. */
export function parseThemeAssetUrl(rawUrl: string): ParsedThemeAssetUrl | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) return null
  const prefix = `${THEME_SCHEME}://`
  if (!rawUrl.toLowerCase().startsWith(prefix)) return null
  const withoutScheme = rawUrl.slice(prefix.length)
  const hashStart = withoutScheme.indexOf('#')
  const beforeHash = hashStart >= 0 ? withoutScheme.slice(0, hashStart) : withoutScheme
  const rawFragment = hashStart >= 0 ? withoutScheme.slice(hashStart + 1) : null
  if (rawFragment !== null && !SVG_FILTER_FRAGMENT_ID.test(rawFragment)) return null
  const queryStart = beforeHash.indexOf('?')
  const rawAuthorityAndPath = queryStart >= 0 ? beforeHash.slice(0, queryStart) : beforeHash
  const slashIndex = rawAuthorityAndPath.indexOf('/')
  if (slashIndex <= 0) return null
  const rawPath = rawAuthorityAndPath.slice(slashIndex + 1)
  if (rawPath.length === 0 || RAW_TRAVERSAL.test(rawPath)) return null

  const parsed = URL.parse(rawUrl)
  if (!parsed || parsed.protocol !== `${THEME_SCHEME}:`) return null
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    (rawFragment === null ? parsed.hash !== '' : parsed.hash !== `#${rawFragment}`)
  ) {
    return null
  }
  if (parsed.search !== '' && !VALID_REVISION_SEARCH.test(parsed.search)) return null

  const themeId = parsed.hostname.toLowerCase()
  if (!THEME_ID.test(themeId)) return null

  const rawSegments = rawPath.split('/')
  const decodedSegments: string[] = []
  for (const segment of rawSegments) {
    if (segment.length === 0) return null
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return null
    }
    if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) return null
    decodedSegments.push(decoded)
  }
  const assetPath = decodedSegments.join('/')
  const normalized = normalizePackageAssetPath(assetPath)
  if (normalized !== assetPath) return null
  if (themeId === BUILTIN_THEME_ID && !isThemeTweakAssetPath(normalized)) return null

  const mimeType = themeAssetMimeType(normalized, { allowCode: false })
  if (!mimeType) return null
  if (rawFragment !== null && mimeType !== 'image/svg+xml') return null

  return {
    themeId,
    assetPath: normalized,
    mimeType,
    ...(rawFragment !== null ? { fragment: rawFragment } : {}),
  }
}
