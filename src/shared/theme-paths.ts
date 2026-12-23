// Pure path and line-offset helpers for theme packages; kept separate from theme-css.ts so
// consumers of themes.ts do not pull css-tree into lightweight overlay or tray bundles.

export type ThemeAssetKind = 'image' | 'svg' | 'video' | 'font' | 'audio' | 'code'

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/

/** What an asset of a package is by its extension, or null for a file no theme may hold. */
export function classifyAssetKind(relativePath: string): ThemeAssetKind | null {
  const slash = relativePath.lastIndexOf('/')
  const name = slash >= 0 ? relativePath.slice(slash + 1) : relativePath
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : ''
  if (
    ext === '.png' ||
    ext === '.jpg' ||
    ext === '.jpeg' ||
    ext === '.webp' ||
    ext === '.gif' ||
    ext === '.avif'
  ) {
    return 'image'
  }
  if (ext === '.svg') return 'svg'
  if (ext === '.mp4' || ext === '.webm') return 'video'
  if (ext === '.woff2' || ext === '.ttf' || ext === '.otf') return 'font'
  if (ext === '.wav' || ext === '.mp3' || ext === '.ogg' || ext === '.m4a' || ext === '.flac') {
    return 'audio'
  }
  if (ext === '.json') return 'code'
  return null
}

/** The kinds of a theme's assets, which the check of its CSS and its components looks them up in. */
export function themeAssetKinds(assets: readonly string[] = []): Map<string, ThemeAssetKind> {
  const kinds = new Map<string, ThemeAssetKind>()
  for (const asset of assets) {
    const kind = classifyAssetKind(asset)
    if (kind) kinds.set(asset, kind)
  }
  return kinds
}

/** 1-based line number for a 0-based character offset in `text`. */
export function lineAtOffset(text: string, offset: number): number {
  const limit = Math.max(0, Math.min(offset, text.length))
  let line = 1
  for (let i = 0; i < limit; i++) {
    const ch = text.charCodeAt(i)
    if (ch === 10) line++
    else if (ch === 13) {
      line++
      if (i + 1 < limit && text.charCodeAt(i + 1) === 10) i++
    }
  }
  return line
}

/** Whether a POSIX relative path stays inside a theme package on every operating system. */
export function safeThemePackagePath(file: string): boolean {
  if (file.length === 0 || file.length > 512) return false
  if (/[\\:*?"<>|]/.test(file) || /\p{Cc}/u.test(file)) return false
  return file
    .split('/')
    .every(
      (part) =>
        part !== '' &&
        part !== '.' &&
        part !== '..' &&
        !/[. ]$/.test(part) &&
        !WINDOWS_RESERVED.test(part),
    )
}

/** Valid XML NCName fragment identifier permitted on package-local `.svg#<id>` filter references. */
export const SVG_FILTER_FRAGMENT_ID = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/

export interface PackageAssetRef {
  /** Normalized package-relative POSIX path (`assets/...`). */
  asset: string
  /** Validated SVG fragment identifier without `#`, or null when absent. */
  fragment: string | null
}

/**
 * Normalizes a relative asset reference (`assets/...` or `./assets/...`) to its package-relative
 * path, rejecting absolute paths, URL schemes, queries, fragments, backslashes, or traversal.
 */
export function normalizePackageAssetPath(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  if (URL_SCHEME.test(trimmed)) return null
  if (trimmed.startsWith('//') || trimmed.startsWith('/') || trimmed.startsWith('\\')) return null
  if (trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('\\')) return null
  const withoutDot = trimmed.startsWith('./') ? trimmed.slice(2) : trimmed
  if (!withoutDot.startsWith('assets/')) return null
  return safeThemePackagePath(withoutDot) ? withoutDot : null
}

/**
 * Normalizes a relative package asset reference (`assets/...` or `./assets/...`), optionally
 * allowing a `#<valid-id>` fragment strictly on `.svg` assets.
 */
export function parsePackageAssetRef(
  raw: string,
  options: { allowSvgFragment?: boolean } = {},
): PackageAssetRef | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  const hashIndex = trimmed.indexOf('#')
  if (hashIndex < 0) {
    const asset = normalizePackageAssetPath(trimmed)
    return asset ? { asset, fragment: null } : null
  }
  if (!options.allowSvgFragment) return null
  const pathPart = trimmed.slice(0, hashIndex)
  const fragment = trimmed.slice(hashIndex + 1)
  if (pathPart.length === 0 || /\s$/.test(pathPart)) return null
  const asset = normalizePackageAssetPath(pathPart)
  if (!asset || !asset.toLowerCase().endsWith('.svg')) return null
  if (!SVG_FILTER_FRAGMENT_ID.test(fragment)) return null
  return { asset, fragment }
}
