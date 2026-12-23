// Shared data model for Tier 3 native desktop plugins: release manifest, install, and run state.

import type { Platform } from './platform'
import type { PluginRecallState } from './plugin-recalls'

/** Official Tier 3 native plugin for the macOS Dynamic Island. */
export const DYNAMIC_ISLAND_PLUGIN_ID = 'sh.kettu.dynamic-island' as const

/** Protocol conversion sidecar downloaded only when a provider needs conversion. */
export const PROTOCOL_BRIDGE_PLUGIN_ID = 'sh.kettu.protocol-bridge' as const

/** Official Tier 3 native plugin for cross-device Remote Desktop streaming and input. */
export const REMOTE_DESKTOP_PLUGIN_ID = 'sh.kettu.remote-desktop' as const

/** Built-in native plugin IDs recognized by the desktop app. */
export type KnownNativePluginId =
  | typeof DYNAMIC_ISLAND_PLUGIN_ID
  | typeof PROTOCOL_BRIDGE_PLUGIN_ID
  | typeof REMOTE_DESKTOP_PLUGIN_ID

/** Reverse-domain identifier for a native plugin (for example `sh.kettu.dynamic-island`). */
export type NativePluginId = KnownNativePluginId | (string & {})

/** Valid native plugin ID: lowercase alphanumeric segments separated by dots or hyphens. */
export const NATIVE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9.-]{1,126}[a-z0-9]$/

/** Target operating system supported by a native plugin. */
export type NativePluginPlatform = 'darwin' | 'win32' | 'linux'

/** Target CPU architecture supported by a native plugin. */
export type NativePluginArch = 'arm64' | 'x64'

/** Localized display text for a native plugin. */
export interface NativePluginLocaleText {
  title: string
  description: string
  /** Short one-line summary for list rows and headers. */
  summary?: string
}

/** Multi-source download URLs for a native plugin binary. */
export interface NativePluginDownloadUrls {
  /** Primary mirror download URL used first in auto mode. */
  mirror?: string
  /** GitHub Release URL used as fallback or in GitHub-only mode. */
  github?: string
  /** Optional direct HTTPS URL for community-signed releases. */
  direct?: string
}

/** Initial stdio handshake frame type sent by the host to a Tier 3 child process. */
export const NATIVE_PLUGIN_HANDSHAKE_TYPE = 'kettu.handshake' as const

/** Initial stdio handshake frame sent on startup (never passed via env or argv). */
export interface NativePluginHandshakeFrame {
  type: typeof NATIVE_PLUGIN_HANDSHAKE_TYPE
  protocolVersion: number
  pluginId: NativePluginId
  /** Local socket path and one-time token, sent only when stream bus or `remote.stream` is declared. */
  streamBus?: {
    socketPath: string
    /** Lowercase 64-char hex encoding of the 32-byte one-time session token. */
    tokenHex: string
    protocolVersion: number
  }
}

/** Single Tier 3 native plugin entry inside a signed release manifest. */
export interface NativePluginManifestEntry {
  id: NativePluginId
  name: string
  version: string
  /** Publisher handle, for example `@kettu-labs`. */
  publisher: string
  /** Whether this plugin is officially published. */
  official: boolean
  /** Runtime tier, always 3 for native desktop plugins. */
  runtimeTier: 3
  /** Plugin category, such as `desktop`, `hardware`, `automation`, or `voice`. */
  category: string
  /** Whether headless daemon execution is supported; defaults to desktop GUI only. */
  headless?: boolean
  /** Whether the plugin uses the local binary stream bus socket. */
  streamBus?: boolean
  /** Declared plugin permissions such as `remote.stream` or `remote.hosts`. */
  permissions?: string[]
  /** Supported operating systems; unsupported platforms are filtered out. */
  platforms: NativePluginPlatform[]
  /** Optional CPU architecture restriction; omitted means universal binary. */
  arches?: NativePluginArch[]
  /** Executable filename with no path separators or relative segments. */
  binaryName: string
  /** Exact binary byte size verified before writing to disk. */
  sizeBytes: number
  /** Full lowercase 64-char hex SHA-256 digest of the binary. */
  sha256: string
  /** Mirror and fallback download URLs. */
  urls: NativePluginDownloadUrls
  /** Minimum local IPC protocol version supported by the binary. */
  minProtocolVersion: number
  /** Maximum local IPC protocol version supported by the binary. */
  maxProtocolVersion: number
  /** Optional minimum Kettu app version required for this plugin release. */
  minKettuVersion?: string
  /** Optional entry-level Ed25519 signature (base64 or base64url). */
  signature?: string
  /** Optional code-signing identity label. */
  signingIdentity?: string
  /** Optional open-source license identifier such as `AGPL-3.0`. */
  license?: string
  /** Whether the binary is OS-notarized (for example Apple Notarized). */
  notarized?: boolean
  /** Localized title, description, and summary keyed by language tag. */
  locales?: Record<string, NativePluginLocaleText>
  /** Optional localized release notes for this plugin version. */
  releaseNotes?: Record<string, string>
}

/** Ed25519-signed native plugin manifest shipped alongside a Kettu release (legacy v1). */
export interface SignedReleaseManifest {
  /** Matching Kettu app version; only a manifest matching the running version is trusted. */
  kettuVersion: string
  /** Release timestamp in ISO-8601 format. */
  releasedAt: string
  /** Tier 3 native plugin entries available for this release. */
  plugins: NativePluginManifestEntry[]
  /** Ed25519 signature over the canonicalized manifest payload (base64 or base64url). */
  signature: string
}

/**
 * Ed25519-signed independent channel manifest for a single Tier 3 native plugin (schema v2).
 * Decoupled from Kettu's main app version; clients select the newest release matching their
 * supported IPC protocol window and `minKettuVersion`.
 */
export interface SignedNativePluginChannelManifest {
  schemaVersion: 2
  pluginId: NativePluginId
  /** Release timestamp in ISO-8601 format. */
  releasedAt: string
  /** Recent releases across compatible protocol windows, newest first. */
  releases: NativePluginManifestEntry[]
  /** Ed25519 signature over `kettu-native-plugin-channel-v1\n` + canonical JSON (base64 or base64url). */
  signature: string
}

/** Local installation state of a native plugin on this machine. */
export type NativePluginInstallState =
  'not-installed' | 'downloading' | 'verifying' | 'installed' | 'error'

/** Specific failure reason for a native plugin process. */
export type NativePluginFailureReason = 'crashed' | 'protocol' | 'missing' | 'untrusted'

/** Current process runtime state of a native plugin. */
export type NativePluginRunState =
  | { state: 'off' }
  | { state: 'starting' }
  | { state: 'running' }
  | { state: 'failed'; reason: NativePluginFailureReason; detail?: string }

/** Real-time progress payload during download and verification. */
export interface NativePluginInstallProgress {
  id: NativePluginId
  stage: 'downloading' | 'verifying'
  receivedBytes: number
  totalBytes: number
  /** Integer completion percentage from 0 to 100. */
  percent: number
}

/** Transport, OS permissions, and signature verification metadata for a native plugin. */
export interface NativePluginPermissionInfo {
  /** Restricted local stdio JSON-line IPC without opening local network ports. */
  transport: 'stdio-json'
  /** Required OS TCC permissions; empty when no sensitive OS grants are needed. */
  tccPermissions: string[]
  /** Whether the binary passed OS notarization (for example Apple Notarized). */
  notarized: boolean
  /** Whether the managed binary passed SHA-256 integrity verification. */
  sha256Verified: boolean
  /** Signing identity label, or null when unsigned. */
  signingIdentity: string | null
  /** Default English permission summary. */
  summary: string
  /** Localized permission titles and descriptions keyed by language tag. */
  locales?: Record<string, { title: string; description: string }>
}

/** Descriptor for where a native plugin appears in the desktop UI. */
export interface NativePluginWhereDescriptor {
  id: string
  icon: 'laptop' | 'bell' | 'device' | 'shield'
  title: string
  titles?: Record<string, string>
  description: string
  descriptions?: Record<string, string>
  badge: 'active' | 'off' | 'automatic'
}

/** Descriptor for a plugin-specific setting rendered on the native plugin home page. */
export interface NativePluginSettingDescriptor {
  key: string
  type: 'boolean' | 'select'
  value: boolean | string
  /** Whether the setting is display-only in the current version. */
  readOnly?: boolean
  options?: { value: string; label: string; labels?: Record<string, string> }[]
  title: string
  titles?: Record<string, string>
  description?: string
  descriptions?: Record<string, string>
}

/** Aggregated native plugin record sent to the renderer UI. */
export interface NativePluginRecord {
  id: NativePluginId
  manifest: NativePluginManifestEntry
  /** Whether the current OS and CPU architecture are compatible. */
  compatible: boolean
  /** Display platform label, such as `macOS`, `Windows`, or `Linux`. */
  platformLabel: string
  installState: NativePluginInstallState
  installProgress: NativePluginInstallProgress | null
  installError: string | null
  installedVersion: string | null
  /** Previous working version retained for rollback on upgrade failure. */
  previousVersion: string | null
  /** Epoch milliseconds when this native plugin was last updated on disk, or null. */
  updatedAt?: number | null
  /** True when the current version was restored via rollback rather than updated forward. */
  rolledBack?: boolean
  /** Latest protocol-compatible version published on this plugin's release channel. */
  latestVersion?: string | null
  /** True when `installedVersion` is older than `latestVersion`. */
  updateAvailable?: boolean
  /** Localized release notes for `latestVersion`, when available. */
  updateNotes?: Record<string, string> | null
  /** True while checking the remote channel manifest for updates. */
  checkingUpdate?: boolean
  /** True when an update is queued to run automatically once active sessions end. */
  updateDeferred?: boolean
  /** Error from the most recent failed update attempt while keeping the installed version active. */
  updateError?: string | null
  /** Number of live sessions currently using this native plugin (e.g. Remote Desktop viewers). */
  activeSessionCount?: number
  /** Human-readable label for the active session (e.g. connected device name), when any. */
  activeSessionLabel?: string | null
  /** Epoch milliseconds of the most recent completed update check, or null before any check. */
  lastCheckedAt?: number | null
  /** Managed binary path on disk, or null when not installed. */
  installedPath: string | null
  /** Disk usage in bytes on this machine, or null when not installed. */
  diskBytes: number | null
  enabled: boolean
  runState: NativePluginRunState
  /** Human-readable runtime detail such as attached display or exit info. */
  runDetail: string | null
  permissions: NativePluginPermissionInfo
  where: NativePluginWhereDescriptor[]
  settings: NativePluginSettingDescriptor[]
  /** The recall that names it, and whether it is off or not installed for it; null without one. */
  recall?: PluginRecallState | null
}

/** Full snapshot pushed to the renderer via `nativePlugins.onChanged`. */
export interface NativePluginsSnapshot {
  plugins: NativePluginRecord[]
  progress: NativePluginInstallProgress | null
}

/** Returns true when `value` is a valid native plugin ID with no path traversal. */
export function isNativePluginId(value: unknown): value is NativePluginId {
  return (
    typeof value === 'string' &&
    NATIVE_PLUGIN_ID_RE.test(value) &&
    !value.includes('..') &&
    !value.includes('/') &&
    !value.includes('\\')
  )
}

/** Returns true when `name` is a plain filename with no separators or control chars. */
export function isSafeNativeBinaryName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 128 &&
    name !== '.' &&
    name !== '..' &&
    !/[/\\:*?"<>|\s\p{Cc}]/u.test(name)
  )
}

/** Returns true when the entry explicitly supports headless daemon execution. */
export function isNativePluginHeadless(
  entry: Pick<NativePluginManifestEntry, 'headless'>,
): boolean {
  return entry.headless === true
}

/** Whether a native plugin lets others see and control this computer's screen. */
export function sharesScreen(plugin: { manifest: Pick<NativePluginManifestEntry, 'permissions'> }) {
  return plugin.manifest.permissions?.includes('desktop.control') === true
}

/** Returns true when the entry declares stream bus or `remote.stream` permission. */
export function nativePluginUsesStreamBus(
  entry: Pick<NativePluginManifestEntry, 'streamBus' | 'permissions'>,
): boolean {
  return entry.streamBus === true || Boolean(entry.permissions?.includes('remote.stream'))
}

/** Returns true when the entry supports the given OS, CPU arch, and execution mode. */
export function isNativePluginCompatible(
  entry: Pick<NativePluginManifestEntry, 'platforms' | 'arches' | 'headless'>,
  platform: Platform | string,
  arch?: string,
  options?: { headlessOnly?: boolean },
): boolean {
  if (options?.headlessOnly && !isNativePluginHeadless(entry)) return false
  if (!entry.platforms.includes(platform as NativePluginPlatform)) return false
  if (entry.arches && entry.arches.length > 0 && arch) {
    return entry.arches.includes(arch as NativePluginArch)
  }
  return true
}

/** Formats supported platforms as a human-readable label (for example `macOS`). */
export function nativePluginPlatformLabel(platforms: readonly NativePluginPlatform[]): string {
  const names = platforms.map((item) =>
    item === 'darwin' ? 'macOS' : item === 'win32' ? 'Windows' : 'Linux',
  )
  return names.join(' / ')
}

/** Resolves localized title, description, and summary for the given locale. */
export function nativePluginLocaleText(
  entry: Pick<NativePluginManifestEntry, 'name' | 'locales'>,
  locale: string,
): NativePluginLocaleText {
  const locales = entry.locales ?? {}
  const short = locale.split('-')[0] ?? locale
  const picked = locales[locale] ?? locales[short] ?? locales.en
  return {
    title: picked?.title ?? entry.name,
    description: picked?.description ?? '',
    ...(picked?.summary ? { summary: picked.summary } : {}),
  }
}

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]{1,64}))?$/

/**
 * Compares two semver strings (`a` vs `b`); returns `-1`, `0`, or `1`.
 * Falls back to lexicographical ordering if either string is non-semver.
 */
export function compareNativePluginVersions(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a.trim())
  const mb = SEMVER_RE.exec(b.trim())
  if (!ma || !mb) return a === b ? 0 : a < b ? -1 : 1
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i])
    if (diff !== 0) return Math.sign(diff)
  }
  const pa = ma[4]
  const pb = mb[4]
  if (pa === undefined && pb === undefined) return 0
  if (pa === undefined) return 1
  if (pb === undefined) return -1
  const ia = pa.split('.')
  const ib = pb.split('.')
  for (let i = 0; i < Math.max(ia.length, ib.length); i++) {
    const x = ia[i]
    const y = ib[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) return Math.sign(Number(x) - Number(y))
    if (nx !== ny) return nx ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

/** Formats a byte count as a compact label (for example `1.3 MB` or `840 KB`). */
export function formatNativePluginBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : Number(kb.toFixed(1))} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : Number(mb.toFixed(1))} MB`
  const gb = mb / 1024
  return `${Number(gb.toFixed(2))} GB`
}
