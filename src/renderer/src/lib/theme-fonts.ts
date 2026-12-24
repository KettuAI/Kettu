// Lazy bundled font loader for format 2 theme packages with scoped family isolation and fallback.

import { isThemeFont, type Theme, type ThemeFontFace } from '@shared/themes'
import { isWeb } from './platform'
import { readThemeAssetBytes, resolveThemeAssetUrl } from './theme-assets'
import { applyThemeFontStyle } from './theme-style'

const activeFaces = new Set<FontFace>()
let loadGeneration = 0
let loadedFontSignature: string | null = null

function slugifyFamily(family: string): string {
  return family
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
}

function scopedFamilyName(themeId: string, family: string): string {
  return `kettu-tf-${themeId}-${slugifyFamily(family) || 'font'}`
}

function quoteCssFont(name: string): string {
  return `'${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function builtinStackForRole(
  role: 'ui' | 'prose' | 'code' | 'heading',
  face: string,
): string | null {
  if (role === 'code') {
    if (face === 'system') return 'var(--face-system-mono)'
    if (face === 'jetbrains-mono') return "'JetBrains Mono Variable', var(--face-system-mono)"
    return null
  }
  switch (face) {
    case 'system':
      return 'var(--face-system)'
    case 'inter':
      return 'var(--face-inter)'
    case 'source-serif-4':
      return 'var(--face-source-serif-4)'
    case 'jetbrains-mono':
      return 'var(--face-jetbrains-mono)'
    default:
      return null
  }
}

function fallbackStackForRole(role: 'ui' | 'prose' | 'code' | 'heading'): string {
  if (role === 'code') return 'var(--face-jetbrains-mono)'
  return 'var(--face-inter)'
}

function formatHintForAsset(asset: string): string {
  const lower = asset.toLowerCase()
  if (lower.endsWith('.woff2')) return 'woff2'
  if (lower.endsWith('.otf')) return 'opentype'
  return 'truetype'
}

function clearLoadedFaces(): void {
  if (typeof document === 'undefined' || !document.fonts) return
  for (const face of activeFaces) {
    try {
      document.fonts.delete(face)
    } catch {
      // Ignore faces already removed from the FontFaceSet.
    }
  }
  activeFaces.clear()
}

async function loadOneFace(
  themeId: string,
  spec: ThemeFontFace,
  scopedName: string,
  revision: number,
): Promise<FontFace | null> {
  if (typeof FontFace === 'undefined' || typeof document === 'undefined' || !document.fonts) {
    return null
  }
  const descriptors: FontFaceDescriptors = {
    weight: spec.weight !== undefined ? String(spec.weight) : '400',
    style: spec.style ?? 'normal',
    display: 'swap',
  }
  try {
    let face: FontFace
    if (isWeb) {
      const loaded = await readThemeAssetBytes(themeId, spec.src, revision)
      if (!loaded) return null
      // Load from binary buffer on web so no extra font-src origin or blob: directive is needed.
      face = new FontFace(scopedName, loaded.bytes.buffer as ArrayBuffer, descriptors)
    } else {
      const url = await resolveThemeAssetUrl(themeId, spec.src, revision)
      if (!url) return null
      face = new FontFace(
        scopedName,
        `url("${url}") format("${formatHintForAsset(spec.src)}")`,
        descriptors,
      )
    }
    const ready = await face.load()
    return ready
  } catch {
    // Rejected or corrupt fonts fall back silently to Kettu's built-in font stacks.
    return null
  }
}

function buildFontStyleCss(
  theme: Theme,
  loadedScopedFamilies: ReadonlyMap<string, string>,
): string {
  const fonts = theme.fonts
  if (!fonts) return ''
  const lines: string[] = []

  const applyRole = (
    role: 'ui' | 'prose' | 'code' | 'heading',
    value: string | undefined,
  ): void => {
    if (!value) return
    if (role === 'heading') {
      const builtin = builtinStackForRole('heading', value)
      if (builtin) {
        lines.push(`  --theme-heading-face: ${builtin};`)
        return
      }
      const scoped = loadedScopedFamilies.get(value)
      if (scoped) {
        lines.push(`  --theme-heading-face: ${quoteCssFont(scoped)}, var(--ui-face);`)
      }
      return
    }
    if (isThemeFont(role, value)) return
    const scoped = loadedScopedFamilies.get(value)
    if (!scoped) return
    const quoted = quoteCssFont(scoped)
    lines.push(`  --theme-${role}-face: ${quoted}, ${fallbackStackForRole(role)};`)
    lines.push(`  --theme-${role}-latin: ${quoted};`)
    if (role === 'ui') {
      lines.push('  --ui-features: normal;')
      lines.push('  --theme-reader-label-face: var(--theme-ui-face);')
    }
    if (role === 'prose') {
      lines.push('  --prose-features: normal;')
      lines.push('  --theme-reader-face: var(--theme-prose-face);')
    }
  }

  applyRole('ui', fonts.ui)
  applyRole('prose', fonts.prose)
  applyRole('code', fonts.code)
  applyRole('heading', fonts.heading)

  if (lines.length === 0) return ''
  // The doubled :root outranks the built-in faces; the built-in theme's own tweaks may set fonts too.
  return `html:root:root {\n${lines.join('\n')}\n}\n`
}

// Loads only the bundled faces referenced by the active theme's font roles and applies scoped CSS.
export async function syncThemeFonts(
  themeId: string | null,
  theme: Theme | null,
  revision: number,
): Promise<void> {
  const generation = ++loadGeneration

  if (!themeId || !theme?.fonts) {
    clearLoadedFaces()
    loadedFontSignature = null
    applyThemeFontStyle('')
    return
  }

  const fonts = theme.fonts
  const signature = JSON.stringify({ themeId, revision, fonts })
  if (signature === loadedFontSignature) return

  const requestedFamilies = new Set<string>()
  for (const role of ['ui', 'prose', 'code', 'heading'] as const) {
    const chosen = fonts[role]
    if (!chosen) continue
    if (role !== 'heading' && isThemeFont(role, chosen)) continue
    if (role === 'heading' && builtinStackForRole('heading', chosen)) continue
    requestedFamilies.add(chosen)
  }

  const facesToLoad = (fonts.faces ?? []).filter((face) => requestedFamilies.has(face.family))
  if (facesToLoad.length === 0) {
    clearLoadedFaces()
    loadedFontSignature = signature
    applyThemeFontStyle(buildFontStyleCss(theme, new Map()))
    return
  }

  // Keep existing bundled faces and CSS active until replacement faces finish loading so
  // updates and theme refreshes never flash back to default fonts mid-load.
  const loadedScopedFamilies = new Map<string, string>()
  const loadedFaces: FontFace[] = []

  await Promise.all(
    facesToLoad.map(async (spec) => {
      const scoped = scopedFamilyName(themeId, spec.family)
      const ready = await loadOneFace(themeId, spec, scoped, revision)
      if (!ready) return
      loadedFaces.push(ready)
      loadedScopedFamilies.set(spec.family, scoped)
    }),
  )

  if (generation !== loadGeneration) return

  const previousFaces = [...activeFaces]
  activeFaces.clear()
  for (const face of loadedFaces) {
    document.fonts.add(face)
    activeFaces.add(face)
  }
  for (const oldFace of previousFaces) {
    if (!activeFaces.has(oldFace)) {
      try {
        document.fonts.delete(oldFace)
      } catch {
        // Ignore faces already removed from the FontFaceSet.
      }
    }
  }

  loadedFontSignature = signature
  applyThemeFontStyle(buildFontStyleCss(theme, loadedScopedFamilies))
}
