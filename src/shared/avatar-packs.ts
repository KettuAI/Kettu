// Shared contracts and static Tier 1 validators for Bot avatar packs (`avatars.json` + `assets/`).
// Pure data only: PNG, WebP, or sanitized SVG with optional 5-state expressions
// (`idle`, `working`, `needs`, `paused`, `done`). Zero scripts, zero network access.

import { BOT_AVATAR_PALETTES, type BotAvatarPalette } from './bots'
import { validateAvatarRig, type AvatarRig } from './avatar-rig'

export const AVATAR_PACK_FORMAT = 1
export const AVATAR_PACK_MANIFEST = 'avatars.json'
export const AVATAR_PACK_MAX_BYTES = 5 * 1024 * 1024
export const AVATAR_PACK_MAX_FILES = 150
export const AVATAR_PACK_MAX_MANIFEST_BYTES = 128 * 1024
export const AVATAR_PACK_MAX_AVATARS = 24
export const AVATAR_PACK_MAX_IMAGE_BYTES = 128 * 1024
export const AVATAR_PACK_MIN_DIM = 128
export const AVATAR_PACK_MAX_DIM = 1024

export const AVATAR_PACK_STATES = ['idle', 'working', 'needs', 'paused', 'done'] as const
export type AvatarPackState = (typeof AVATAR_PACK_STATES)[number]

export const AVATAR_PACK_MODES = ['tinted', 'fullBleed'] as const
export type AvatarPackMode = (typeof AVATAR_PACK_MODES)[number]

export const AVATAR_PACK_IMAGE_MIMES = ['image/png', 'image/webp', 'image/svg+xml'] as const
export type AvatarPackImageMime = (typeof AVATAR_PACK_IMAGE_MIMES)[number]

export function isAvatarPackImageMime(value: unknown): value is AvatarPackImageMime {
  return (AVATAR_PACK_IMAGE_MIMES as readonly unknown[]).includes(value)
}

export type LocalizedString = string | Record<string, string>

export interface AvatarPackAvatar {
  id: string
  name: string
  locales?: Record<string, string>
  mode: AvatarPackMode
  defaultPalette?: BotAvatarPalette
  /** Relative asset paths inside `assets/` keyed by Bot state (`idle` is always present). */
  states: { idle: string } & Partial<Record<AvatarPackState, string>>
  /** Optional zero-script declarative motion rig for smooth 60fps continuous state transitions. */
  rig?: AvatarRig
}

export interface AvatarPackManifest {
  format: 1
  id: string
  version: string
  name: string
  description: string
  locales?: Record<string, { name?: string; description?: string }>
  license?: string
  avatars: AvatarPackAvatar[]
}

export type AvatarPackSource =
  | { kind: 'local'; path?: string }
  | { kind: 'github'; repo: string; subpath?: string; ref?: string }
  | { kind: 'marketplace'; listingId: string; handle: string; slug: string; version: string }

export interface InstalledAvatarPack {
  id: string
  name: string
  description: string
  locales?: Record<string, { name?: string; description?: string }>
  version: string
  license?: string
  source: AvatarPackSource
  avatars: AvatarPackAvatar[]
  states: AvatarPackState[]
  modes: AvatarPackMode[]
  installedAt: number
  /** Preloaded data URLs for each avatar's `idle` image (keyed by avatar id) for instant picker rendering. */
  previews?: Record<string, string>
}

export interface MarketAvatarPackAsset {
  url: string
  type: AvatarPackImageMime
  sha256: string
}

export interface MarketAvatarPackSample {
  id: string
  name: string
  mode: AvatarPackMode
  palette?: BotAvatarPalette
  states: Partial<Record<AvatarPackState, MarketAvatarPackAsset>>
}

export interface MarketAvatarPackSummary {
  count: number
  states: AvatarPackState[]
  modes: AvatarPackMode[]
  sample: MarketAvatarPackSample[]
}

export interface AvatarPackFileEntry {
  path: string
  bytes: Uint8Array
}

export interface AvatarPackProblem {
  path?: string
  message: string
}

export type AvatarPackValidationResult =
  | {
      ok: true
      manifest: AvatarPackManifest
      states: AvatarPackState[]
      modes: AvatarPackMode[]
      mimeByPath: Record<string, AvatarPackImageMime>
    }
  | { ok: false; problems: AvatarPackProblem[] }

const PACK_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/
const AVATAR_ID_RE = /^[a-z0-9](?:[a-z0-9_-]{0,46}[a-z0-9])?$/
const UTF8 = new TextDecoder('utf-8', { fatal: true })

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function cleanLine(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  const text = v.trim()
  if (text.length === 0 || text.length > max || /[\r\n\0]/.test(text)) return null
  return text
}

function readLocalized(
  v: unknown,
  max: number,
): { text: string | null; locales: Record<string, string> } {
  const locales: Record<string, string> = {}
  if (typeof v === 'string') return { text: cleanLine(v, max), locales }
  if (!isObject(v)) return { text: null, locales }
  let primary: string | null = null
  for (const [lang, raw] of Object.entries(v)) {
    const clean = cleanLine(raw, max)
    if (!clean) continue
    locales[lang] = clean
    if (lang.toLowerCase() === 'en' && !primary) primary = clean
  }
  if (!primary) primary = Object.values(locales)[0] ?? null
  return { text: primary, locales }
}

/** Normalizes a relative asset path under `assets/`, rejecting traversal or absolute paths. */
export function normalizeAvatarAssetPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/^\.\//, '')
  if (!trimmed || trimmed.includes('\\') || trimmed.startsWith('/')) return null
  const parts = trimmed.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null
  if (parts[0] !== 'assets') return null
  return parts.join('/')
}

/** Reads PNG or WebP pixel dimensions from header bytes alone, or returns null for invalid/other bytes. */
export function inspectAvatarBitmap(
  bytes: Uint8Array,
): { type: 'image/png' | 'image/webp'; width: number; height: number } | null {
  const ascii = (at: number, text: string) =>
    [...text].every((ch, i) => bytes[at + i] === ch.charCodeAt(0))
  const has = (end: number) => bytes.byteLength >= end
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  if (has(24) && ascii(0, '\x89PNG\r\n\x1a\n') && ascii(12, 'IHDR')) {
    return { type: 'image/png', width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (has(16) && ascii(0, 'RIFF') && ascii(8, 'WEBP')) {
    if (
      has(30) &&
      ascii(12, 'VP8 ') &&
      bytes[23] === 0x9d &&
      bytes[24] === 0x01 &&
      bytes[25] === 0x2a
    ) {
      return {
        type: 'image/webp',
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      }
    }
    if (has(25) && ascii(12, 'VP8L') && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true)
      return {
        type: 'image/webp',
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      }
    }
    if (has(30) && ascii(12, 'VP8X')) {
      const u24 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16)
      return { type: 'image/webp', width: u24(24) + 1, height: u24(27) + 1 }
    }
  }
  return null
}

/**
 * Static SVG safety validator: rejects scripts, event handlers, foreignObject, SMIL animations,
 * XML entities, and external network URLs while allowing standard W3C SVG/XLink xmlns declarations.
 */
export function validateAvatarSvg(bytes: Uint8Array): string | null {
  if (bytes.byteLength === 0) return 'SVG file is empty.'
  if (bytes.byteLength > AVATAR_PACK_MAX_IMAGE_BYTES) {
    return `SVG exceeds the ${AVATAR_PACK_MAX_IMAGE_BYTES / 1024} KB per-image limit.`
  }
  let text: string
  try {
    text = UTF8.decode(bytes)
  } catch {
    return 'SVG must be valid UTF-8 text.'
  }
  const trimmed = text.trim()
  if (!/<svg[\s>]/i.test(trimmed) || !/<\/svg>\s*$/i.test(trimmed)) {
    return 'File must contain a valid <svg> root element.'
  }
  if (/<!doctype|<!entity/i.test(trimmed)) {
    return 'SVG must not include DOCTYPE or XML ENTITY declarations.'
  }
  if (/<\s*(?:script|foreignobject|iframe|object|embed|audio|video|animate|set)\b/i.test(trimmed)) {
    return 'SVG must not contain scripts, foreignObject, embedded media, or SMIL animation elements.'
  }
  if (/\son[a-z]+\s*=/i.test(trimmed)) {
    return 'SVG must not contain inline event handlers.'
  }
  if (/(?:javascript|vbscript)\s*:/i.test(trimmed)) {
    return 'SVG must not contain javascript: or vbscript: URIs.'
  }
  if (/url\s*\(\s*['"]?\s*(?!#)/i.test(trimmed)) {
    return 'SVG url(...) references may only target local #ids.'
  }
  const withoutStdXmlns = trimmed.replace(
    /\bxmlns(?::[a-z0-9_-]+)?\s*=\s*["']https?:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink|XML\/1998\/namespace)["']/gi,
    '',
  )
  if (/https?:\/\/|file:\/\/|ftp:\/\//i.test(withoutStdXmlns)) {
    return 'SVG must not reference external network URLs.'
  }
  if (/\b(?:href|xlink:href)\s*=\s*["']\s*(?!#)/i.test(withoutStdXmlns)) {
    return 'SVG href attributes may only reference local #ids.'
  }
  return null
}

/** Validates raw image bytes against the declared avatar-pack MIME type, size, and safety rules. */
export function validateAvatarAssetBytes(
  bytes: Uint8Array,
  mime: AvatarPackImageMime,
): { ok: true } | { ok: false; message: string } {
  if (mime === 'image/svg+xml') {
    const err = validateAvatarSvg(bytes)
    return err ? { ok: false, message: err } : { ok: true }
  }
  if (bytes.byteLength === 0) return { ok: false, message: 'Image file is empty.' }
  if (bytes.byteLength > AVATAR_PACK_MAX_IMAGE_BYTES) {
    return {
      ok: false,
      message: `Image exceeds the ${AVATAR_PACK_MAX_IMAGE_BYTES / 1024} KB per-image limit.`,
    }
  }
  const info = inspectAvatarBitmap(bytes)
  if (!info || info.type !== mime) {
    return { ok: false, message: 'Image bytes do not match its declared PNG or WebP format.' }
  }
  if (info.width !== info.height) {
    return { ok: false, message: `Avatar image must be square (got ${info.width}x${info.height}).` }
  }
  if (info.width < AVATAR_PACK_MIN_DIM || info.width > AVATAR_PACK_MAX_DIM) {
    return {
      ok: false,
      message: `Avatar image dimensions must be between ${AVATAR_PACK_MIN_DIM} and ${AVATAR_PACK_MAX_DIM} px.`,
    }
  }
  return { ok: true }
}

function validateImageEntry(
  file: AvatarPackFileEntry,
): { ok: true; mime: AvatarPackImageMime } | { ok: false; message: string } {
  const lower = file.path.toLowerCase()
  const mime: AvatarPackImageMime | null = lower.endsWith('.svg')
    ? 'image/svg+xml'
    : lower.endsWith('.png')
      ? 'image/png'
      : lower.endsWith('.webp')
        ? 'image/webp'
        : null
  if (!mime) {
    return { ok: false, message: 'Avatar assets must be .png, .webp, or .svg files.' }
  }
  const checked = validateAvatarAssetBytes(file.bytes, mime)
  return checked.ok ? { ok: true, mime } : checked
}

export function avatarPackSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return PACK_ID_RE.test(slug) ? slug : 'avatar-pack'
}

/** Validates an entire avatar pack file list before anything is written to disk or uploaded. */
export function validateAvatarPackFiles(
  files: readonly AvatarPackFileEntry[],
  options: { expectedVersion?: string } = {},
): AvatarPackValidationResult {
  const problems: AvatarPackProblem[] = []
  const totalBytes = files.reduce((sum, f) => sum + f.bytes.byteLength, 0)
  if (files.length > AVATAR_PACK_MAX_FILES || totalBytes > AVATAR_PACK_MAX_BYTES) {
    return {
      ok: false,
      problems: [
        {
          path: AVATAR_PACK_MANIFEST,
          message: `An avatar pack is at most ${AVATAR_PACK_MAX_BYTES / (1024 * 1024)} MiB in ${AVATAR_PACK_MAX_FILES} files.`,
        },
      ],
    }
  }

  const byPath = new Map<string, AvatarPackFileEntry>()
  for (const file of files) {
    const clean = file.path.replace(/\\/g, '/')
    if (
      clean.startsWith('/') ||
      clean.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
    ) {
      problems.push({ path: file.path, message: 'Unsafe relative path inside avatar pack.' })
      continue
    }
    byPath.set(clean, file)
  }

  const manifestFile = byPath.get(AVATAR_PACK_MANIFEST)
  if (!manifestFile) {
    return {
      ok: false,
      problems: [
        ...problems,
        {
          path: AVATAR_PACK_MANIFEST,
          message: 'An avatar pack needs an avatars.json at its top level.',
        },
      ],
    }
  }
  if (manifestFile.bytes.byteLength > AVATAR_PACK_MAX_MANIFEST_BYTES) {
    return {
      ok: false,
      problems: [
        {
          path: AVATAR_PACK_MANIFEST,
          message: `avatars.json is at most ${AVATAR_PACK_MAX_MANIFEST_BYTES / 1024} KB.`,
        },
      ],
    }
  }

  let raw: unknown
  try {
    raw = JSON.parse(UTF8.decode(manifestFile.bytes))
  } catch {
    return {
      ok: false,
      problems: [{ path: AVATAR_PACK_MANIFEST, message: 'avatars.json must be valid UTF-8 JSON.' }],
    }
  }
  if (!isObject(raw)) {
    return {
      ok: false,
      problems: [{ path: AVATAR_PACK_MANIFEST, message: 'avatars.json must be a JSON object.' }],
    }
  }
  if (raw.format !== AVATAR_PACK_FORMAT) {
    problems.push({ path: AVATAR_PACK_MANIFEST, message: 'avatars.json must set `format: 1`.' })
  }

  const nameRead = readLocalized(raw.name, 80)
  if (!nameRead.text) {
    problems.push({ path: AVATAR_PACK_MANIFEST, message: 'avatars.json needs a `name`.' })
  }
  const descRead = readLocalized(raw.description, 120)
  const version = cleanLine(raw.version, 64) ?? '1.0.0'
  if (options.expectedVersion && version !== options.expectedVersion) {
    problems.push({
      path: AVATAR_PACK_MANIFEST,
      message: `avatars.json version (${version}) must match ${options.expectedVersion}.`,
    })
  }
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : ''
  const id = rawId ? rawId : avatarPackSlug(nameRead.text ?? 'avatar-pack')
  if (rawId && !PACK_ID_RE.test(rawId)) {
    problems.push({
      path: AVATAR_PACK_MANIFEST,
      message: 'avatars.json `id` must be 2 to 48 lowercase letters, digits and hyphens.',
    })
  }

  const mimeByPath: Record<string, AvatarPackImageMime> = {}
  for (const [filePath, file] of byPath.entries()) {
    const lower = filePath.toLowerCase()
    if (
      filePath === AVATAR_PACK_MANIFEST ||
      lower === 'readme.md' ||
      lower === 'license' ||
      lower === 'license.txt'
    ) {
      continue
    }
    if (!filePath.startsWith('assets/')) {
      problems.push({
        path: filePath,
        message: 'Avatar pack files outside avatars.json and README.md must live under assets/.',
      })
      continue
    }
    const checked = validateImageEntry(file)
    if (!checked.ok) {
      problems.push({ path: filePath, message: checked.message })
    } else {
      mimeByPath[filePath] = checked.mime
    }
  }

  if (!Array.isArray(raw.avatars) || raw.avatars.length === 0) {
    problems.push({
      path: AVATAR_PACK_MANIFEST,
      message: 'avatars.json `avatars` must list at least one avatar.',
    })
    return { ok: false, problems }
  }
  if (raw.avatars.length > AVATAR_PACK_MAX_AVATARS) {
    problems.push({
      path: AVATAR_PACK_MANIFEST,
      message: `An avatar pack may contain at most ${AVATAR_PACK_MAX_AVATARS} avatars.`,
    })
    return { ok: false, problems }
  }

  const avatars: AvatarPackAvatar[] = []
  const seenIds = new Set<string>()
  const stateSet = new Set<AvatarPackState>()
  const modeSet = new Set<AvatarPackMode>()

  for (let i = 0; i < raw.avatars.length; i++) {
    const entry: unknown = raw.avatars[i]
    const label = `avatars[${i}]`
    if (!isObject(entry)) {
      problems.push({ path: AVATAR_PACK_MANIFEST, message: `${label} must be an object.` })
      continue
    }
    const avId = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!AVATAR_ID_RE.test(avId)) {
      problems.push({
        path: AVATAR_PACK_MANIFEST,
        message: `${label}.id must be lowercase letters, digits, - or _.`,
      })
      continue
    }
    if (seenIds.has(avId)) {
      problems.push({ path: AVATAR_PACK_MANIFEST, message: `Duplicate avatar id \`${avId}\`.` })
      continue
    }
    seenIds.add(avId)

    const avName = readLocalized(entry.name, 48)
    if (!avName.text) {
      problems.push({ path: AVATAR_PACK_MANIFEST, message: `${label} needs a \`name\`.` })
      continue
    }
    const mode = AVATAR_PACK_MODES.find((m) => m === entry.mode)
    if (!mode) {
      problems.push({
        path: AVATAR_PACK_MANIFEST,
        message: `${label}.mode must be "tinted" or "fullBleed".`,
      })
      continue
    }
    modeSet.add(mode)

    let defaultPalette: BotAvatarPalette | undefined
    if (entry.defaultPalette !== undefined && entry.defaultPalette !== null) {
      const found = BOT_AVATAR_PALETTES.find((p) => p === entry.defaultPalette)
      if (!found) {
        problems.push({
          path: AVATAR_PACK_MANIFEST,
          message: `${label}.defaultPalette must be one of ${BOT_AVATAR_PALETTES.join(', ')}.`,
        })
      } else {
        defaultPalette = found
      }
    }

    if (!isObject(entry.states)) {
      problems.push({ path: AVATAR_PACK_MANIFEST, message: `${label}.states must be an object.` })
      continue
    }
    const states: Partial<Record<AvatarPackState, string>> = {}
    for (const [k, v] of Object.entries(entry.states) as [string, unknown][]) {
      const st = AVATAR_PACK_STATES.find((s) => s === k)
      if (!st) {
        problems.push({
          path: AVATAR_PACK_MANIFEST,
          message: `${label}.states.${k} is not a supported Bot state.`,
        })
        continue
      }
      if (typeof v !== 'string') {
        problems.push({
          path: AVATAR_PACK_MANIFEST,
          message: `${label}.states.${st} must be a relative asset path.`,
        })
        continue
      }
      const norm = normalizeAvatarAssetPath(v)
      if (!norm) {
        problems.push({
          path: AVATAR_PACK_MANIFEST,
          message: `${label}.states.${st} must point to a file under assets/.`,
        })
        continue
      }
      if (!byPath.has(norm)) {
        problems.push({
          path: norm,
          message: `${label}.states.${st} references missing file ${norm}.`,
        })
        continue
      }
      states[st] = norm
      stateSet.add(st)
    }
    if (!states.idle) {
      problems.push({ path: AVATAR_PACK_MANIFEST, message: `${label}.states.idle is required.` })
      continue
    }

    let rig: AvatarRig | undefined
    if (entry.rig !== undefined && entry.rig !== null) {
      const checkedRig = validateAvatarRig(entry.rig, { allowedPackAssets: byPath })
      if (!checkedRig.ok) {
        problems.push({
          path: AVATAR_PACK_MANIFEST,
          message: `${label}.rig: ${checkedRig.message}`,
        })
        continue
      }
      rig = checkedRig.rig
    }

    avatars.push({
      id: avId,
      name: avName.text,
      ...(Object.keys(avName.locales).length > 0 ? { locales: avName.locales } : {}),
      mode,
      ...(defaultPalette ? { defaultPalette } : {}),
      states: { ...states, idle: states.idle },
      ...(rig ? { rig } : {}),
    })
  }

  if (problems.length > 0) return { ok: false, problems }

  const locales: Record<string, { name?: string; description?: string }> = {}
  if (isObject(raw.locales)) {
    for (const [lang, entry] of Object.entries(raw.locales)) {
      if (!isObject(entry)) continue
      const n = cleanLine(entry.name, 80) ?? cleanLine(entry.title, 80)
      const d = cleanLine(entry.description, 120)
      if (n || d) {
        locales[lang] = {
          ...(n ? { name: n } : {}),
          ...(d ? { description: d } : {}),
        }
      }
    }
  }
  for (const [lang, n] of Object.entries(nameRead.locales)) {
    locales[lang] = { ...(locales[lang] ?? {}), name: n }
  }
  for (const [lang, d] of Object.entries(descRead.locales)) {
    locales[lang] = { ...(locales[lang] ?? {}), description: d }
  }
  const license = cleanLine(raw.license, 64) ?? undefined

  return {
    ok: true,
    manifest: {
      format: 1,
      id,
      version,
      name: nameRead.text!,
      description: descRead.text ?? '',
      ...(Object.keys(locales).length > 0 ? { locales } : {}),
      ...(license ? { license } : {}),
      avatars,
    },
    states: AVATAR_PACK_STATES.filter((s) => stateSet.has(s)),
    modes: AVATAR_PACK_MODES.filter((m) => modeSet.has(m)),
    mimeByPath,
  }
}

/** Resolves a pack or character display name for the current UI locale. */
export function resolveAvatarLocalizedName(
  fallback: string,
  locales: Record<string, string> | undefined,
  locale: string,
): string {
  if (!locales) return fallback
  const exact = locales[locale]
  if (exact) return exact
  const prefix = locale.split('-')[0]?.toLowerCase()
  if (prefix) {
    for (const [k, v] of Object.entries(locales)) {
      if (k.split('-')[0]?.toLowerCase() === prefix) return v
    }
  }
  return locales.en ?? fallback
}

/** Resolves a pack's localized name and description for the current UI locale. */
export function resolveAvatarPackLocaleText(
  pack: Pick<InstalledAvatarPack, 'name' | 'description' | 'locales'>,
  locale: string,
): { name: string; description: string } {
  const locales = pack.locales
  if (!locales) return { name: pack.name, description: pack.description }
  const normalized = locale.trim().replace(/_/g, '-')
  const prefix = normalized.split('-')[0]?.toLowerCase()
  let matched = locales[normalized]
  if (!matched) {
    const lower = normalized.toLowerCase()
    for (const [k, v] of Object.entries(locales)) {
      if (k.toLowerCase() === lower) {
        matched = v
        break
      }
    }
  }
  if (!matched && prefix) {
    for (const [k, v] of Object.entries(locales)) {
      if (k.split('-')[0]?.toLowerCase() === prefix) {
        matched = v
        break
      }
    }
  }
  return {
    name: matched?.name || locales.en?.name || pack.name,
    description: matched?.description || locales.en?.description || pack.description,
  }
}
