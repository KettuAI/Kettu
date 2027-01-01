// Pure types, manifest parsers, version comparison, target routing, dismissal keys, and
// bilingual release notes parsing for offline (unpacked) Kettu browser extension updates.

import {
  inferExternalBrowserIdFromName,
  normalizeExternalExtensionBrowserId,
  type ExternalExtensionBrowserId,
  type ExternalExtensionInstance,
} from './browser'
import { DEV_BROWSER_EXTENSION_ID } from './browser-host'

/** Supported offline browser extension package targets. */
export const BROWSER_EXTENSION_DOWNLOAD_TARGETS = ['chrome', 'edge'] as const
export type BrowserExtensionDownloadTarget = (typeof BROWSER_EXTENSION_DOWNLOAD_TARGETS)[number]

/** Canonical GitHub Releases page for the official Kettu browser extension repository. */
export const BROWSER_EXTENSION_RELEASES_URL =
  'https://github.com/KettuAI/browser-extension/releases'

/** GitHub Releases latest API endpoint for the official Kettu browser extension repository. */
export const BROWSER_EXTENSION_GITHUB_LATEST_API_URL =
  'https://api.github.com/repos/KettuAI/browser-extension/releases/latest'

/** Mirror manifest path appended to the configured download service base URL. */
export const BROWSER_EXTENSION_LATEST_MANIFEST_PATH = '/browser-extension/latest.json'

/** Maximum character length accepted for release notes text. */
const MAX_RELEASE_NOTES_CHARS = 128 * 1024
const MAX_URL_CHARS = 2_048
const MAX_ASSET_NAME_CHARS = 128
const MAX_RELEASE_NOTE_ITEMS = 8

const STRICT_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/i
const SHA256_HEX_RE = /^(?:sha256:)?([0-9a-f]{64})$/i
const SAFE_ZIP_ASSET_NAME_RE = /^[A-Za-z0-9._-]+\.zip$/

export interface BrowserExtensionAssetInfo {
  name: string
  url: string
  githubUrl: string
  size: number | null
  sha256: string | null
}

export interface BrowserExtensionReleaseInfo {
  version: string
  tag: string
  publishedAt: number | null
  notes: string | null
  releaseUrl: string
  assets: Partial<Record<BrowserExtensionDownloadTarget, BrowserExtensionAssetInfo>>
}

export interface BrowserExtensionOutdatedInstance {
  instanceId: string
  profileName: string
  browserId: ExternalExtensionBrowserId | null
  browserName: string
  extensionVersion: string
  target: BrowserExtensionDownloadTarget
}

export interface BrowserExtensionDownloadState {
  state: 'idle' | 'downloading' | 'downloaded' | 'error'
  version: string | null
  target: BrowserExtensionDownloadTarget | null
  fileName: string | null
  filePath: string | null
  sha256Verified: boolean
  source: 'mirror' | 'github' | null
  error: string | null
}

export interface BrowserExtensionUpdateStatus {
  checking: boolean
  checkedAt: number | null
  hasOfflineExtension: boolean
  latest: BrowserExtensionReleaseInfo | null
  /** Connected unpacked instances running the cached release or newer. Empty until a release is known. */
  currentInstances: Pick<BrowserExtensionOutdatedInstance, 'instanceId' | 'target'>[]
  outdatedInstances: BrowserExtensionOutdatedInstance[]
  dismissedVersion: string | null
  download: BrowserExtensionDownloadState
  error: string | null
}

export interface BrowserExtensionUpdateDialogState {
  status: BrowserExtensionUpdateStatus | null
  dialogOpen: boolean
  dialogTarget: BrowserExtensionDownloadTarget | null
  /** Minimum release version for completion, even if the latest release changes. */
  dialogInitialVersion: string | null
  /** Outdated instances seen at open or while their target was active, retained for the summary. */
  dialogInitialInstances: BrowserExtensionOutdatedInstance[]
  /** Release shown when the selected target completed, retained across status refreshes. */
  dialogCompletedVersion: string | null
}

export function getExtensionDialogCompletedVersion(
  state: BrowserExtensionUpdateDialogState,
  nextTarget = state.dialogTarget,
): string | null {
  if (state.dialogCompletedVersion !== null && nextTarget === state.dialogTarget)
    return state.dialogCompletedVersion
  const { status, dialogInitialVersion } = state
  if (!state.dialogOpen || dialogInitialVersion === null || !status?.latest) return null
  const selected = state.dialogInitialInstances.filter((inst) => inst.target === nextTarget)
  const completed =
    compareExtensionVersions(status.latest.version, dialogInitialVersion) >= 0 &&
    selected.length > 0 &&
    !status.outdatedInstances.some((inst) => inst.target === nextTarget) &&
    selected.every(({ instanceId, target }) =>
      status.currentInstances?.some(
        (inst) => inst.instanceId === instanceId && inst.target === target,
      ),
    )
  return completed ? status.latest.version : null
}

export type BrowserExtensionReleaseNoteTag = 'added' | 'improved' | 'fixed'

export interface BrowserExtensionReleaseNoteItem {
  tag: BrowserExtensionReleaseNoteTag | null
  title: string | null
  text: string
}

/** Creates a fresh idle download status snapshot. */
export function emptyBrowserExtensionDownloadState(): BrowserExtensionDownloadState {
  return {
    state: 'idle',
    version: null,
    target: null,
    fileName: null,
    filePath: null,
    sha256Verified: false,
    source: null,
    error: null,
  }
}

/** Creates an empty default browser extension update status snapshot. */
export function emptyBrowserExtensionUpdateStatus(): BrowserExtensionUpdateStatus {
  return {
    checking: false,
    checkedAt: null,
    hasOfflineExtension: false,
    currentInstances: [],
    latest: null,
    outdatedInstances: [],
    dismissedVersion: null,
    download: emptyBrowserExtensionDownloadState(),
    error: null,
  }
}

/** Type guard for supported browser extension download package targets. */
export function isBrowserExtensionDownloadTarget(
  value: unknown,
): value is BrowserExtensionDownloadTarget {
  return value === 'chrome' || value === 'edge'
}

/** Whether `extensionId` identifies the official unpacked offline browser extension build. */
export function isOfflineUnpackedExtension(extensionId: string | null | undefined): boolean {
  return extensionId === DEV_BROWSER_EXTENSION_ID
}

/**
 * Parses and normalizes a strict three-segment semver string (e.g. `v0.1.3` -> `0.1.3`).
 * Rejects malformed strings, extra segments, prereleases, control characters, and overflow.
 */
export function normalizeExtensionVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (/[\p{Cc}]/u.test(value)) return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 64) return null
  const match = STRICT_SEMVER_RE.exec(trimmed)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null
  }
  return `${major}.${minor}.${patch}`
}

/**
 * Compares two strict three-segment extension semver versions (stripping optional leading `v`).
 * Returns positive if `a > b`, negative if `a < b`, `0` if equal, or `NaN` if either is invalid.
 */
export function compareExtensionVersions(a: string, b: string): number {
  const left = normalizeExtensionVersion(a)
  const right = normalizeExtensionVersion(b)
  if (!left || !right) return Number.NaN
  const [la, lb, lc] = left.split('.').map(Number) as [number, number, number]
  const [ra, rb, rc] = right.split('.').map(Number) as [number, number, number]
  if (la !== ra) return la - ra
  if (lb !== rb) return lb - rb
  return lc - rc
}

/**
 * Infers which offline extension `.zip` package matches a browser instance:
 * Microsoft Edge uses `'edge'`, all other Chromium browsers use `'chrome'`.
 */
export function inferExtensionDownloadTarget(
  browserId: ExternalExtensionBrowserId | null | undefined,
  browserName?: string | null,
): BrowserExtensionDownloadTarget {
  const normalized = normalizeExternalExtensionBrowserId(browserId)
  if (normalized === 'edge') return 'edge'
  if (normalized && normalized !== 'unknown') return 'chrome'
  return inferExternalBrowserIdFromName(browserName) === 'edge' ? 'edge' : 'chrome'
}

/** Returns the browser extensions management URL for `target`. */
export function browserExtensionManageUrl(target: BrowserExtensionDownloadTarget): string {
  return target === 'edge' ? 'edge://extensions' : 'chrome://extensions'
}

/** Stable anti-bounce dismissal ID for a browser extension release version. */
export function browserExtensionDismissId(version: string): string {
  const normalized = normalizeExtensionVersion(version) ?? version.trim().replace(/^v/i, '')
  return `browser-extension:${normalized}`
}

/** Normalizes an optional SHA-256 digest (`sha256:<hex>` or `<hex>`) to lowercase 64-char hex. */
export function normalizeExtensionSha256(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = SHA256_HEX_RE.exec(value.trim())
  return match ? match[1]!.toLowerCase() : null
}

/** Validates a `.zip` release asset filename (strict basename without path traversal). */
export function isSafeExtensionAssetName(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > MAX_ASSET_NAME_CHARS) return false
  if (value.includes('..') || value.includes('/') || value.includes('\\')) return false
  return SAFE_ZIP_ASSET_NAME_RE.test(value)
}

/** Validates a strict HTTPS URL without whitespace, control characters, or inline credentials. */
export function isValidExtensionHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_CHARS) return false
  if (/[\s\p{Cc}]/u.test(value)) return false
  const parsed = URL.parse(value)
  if (!parsed || parsed.protocol !== 'https:' || !parsed.hostname) return false
  if (parsed.username || parsed.password) return false
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePublishedAt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value)
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null
  }
  return null
}

function parseOptionalSize(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  return null
}

function parseOptionalNotes(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  return trimmed.length > MAX_RELEASE_NOTES_CHARS
    ? trimmed.slice(0, MAX_RELEASE_NOTES_CHARS)
    : trimmed
}

function canonicalGitHubTagUrl(tag: string): string {
  return `${BROWSER_EXTENSION_RELEASES_URL}/tag/${encodeURIComponent(tag)}`
}

function canonicalGitHubAssetUrl(tag: string, name: string): string {
  return `${BROWSER_EXTENSION_RELEASES_URL}/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`
}

function isGitHubHostUrl(url: string): boolean {
  const parsed = URL.parse(url)
  if (!parsed || parsed.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase()
  return (
    host === 'github.com' ||
    host === 'objects.githubusercontent.com' ||
    host === 'release-assets.githubusercontent.com'
  )
}

/**
 * Validates and parses the JSON returned by `<DOWNLOADS_URL>/browser-extension/latest.json`.
 * Rejects malformed schemas, invalid versions, unsafe filenames, or non-HTTPS URLs.
 */
export function parseMirrorExtensionManifest(raw: unknown): BrowserExtensionReleaseInfo | null {
  if (!isRecord(raw)) return null
  const version = normalizeExtensionVersion(raw.version) ?? normalizeExtensionVersion(raw.tag)
  if (!version) return null
  const rawTag = typeof raw.tag === 'string' && raw.tag.trim().length > 0 ? raw.tag.trim() : null
  const tag = rawTag && normalizeExtensionVersion(rawTag) === version ? rawTag : `v${version}`

  let releaseUrl = canonicalGitHubTagUrl(tag)
  if (raw.releaseUrl !== undefined && raw.releaseUrl !== null) {
    if (!isValidExtensionHttpsUrl(raw.releaseUrl)) return null
    releaseUrl = raw.releaseUrl
  }

  if (!isRecord(raw.assets)) return null
  const assets: Partial<Record<BrowserExtensionDownloadTarget, BrowserExtensionAssetInfo>> = {}
  for (const target of BROWSER_EXTENSION_DOWNLOAD_TARGETS) {
    const entry = raw.assets[target]
    if (entry === undefined || entry === null) continue
    if (!isRecord(entry)) return null
    if (!isSafeExtensionAssetName(entry.name)) return null
    if (!isValidExtensionHttpsUrl(entry.url)) return null

    let githubUrl: string
    if (entry.githubUrl !== undefined && entry.githubUrl !== null) {
      if (!isValidExtensionHttpsUrl(entry.githubUrl) || !isGitHubHostUrl(entry.githubUrl)) {
        return null
      }
      githubUrl = entry.githubUrl
    } else {
      githubUrl = canonicalGitHubAssetUrl(tag, entry.name)
    }

    let sha256: string | null = null
    if (entry.sha256 !== undefined && entry.sha256 !== null) {
      sha256 = normalizeExtensionSha256(entry.sha256)
      if (!sha256) return null
    }

    assets[target] = {
      name: entry.name,
      url: entry.url,
      githubUrl,
      size: parseOptionalSize(entry.size),
      sha256,
    }
  }

  if (!assets.chrome && !assets.edge) return null

  return {
    version,
    tag,
    publishedAt: parsePublishedAt(raw.publishedAt),
    notes: parseOptionalNotes(raw.notes ?? raw.body),
    releaseUrl,
    assets,
  }
}

/**
 * Validates and parses the JSON returned by the GitHub Releases latest API for
 * `KettuAI/browser-extension`.
 */
export function parseGitHubExtensionRelease(raw: unknown): BrowserExtensionReleaseInfo | null {
  if (!isRecord(raw)) return null
  if (raw.draft === true || raw.prerelease === true) return null
  const rawTag = typeof raw.tag_name === 'string' ? raw.tag_name.trim() : ''
  const version = normalizeExtensionVersion(rawTag)
  if (!version) return null
  const tag = rawTag.startsWith('v') || rawTag.startsWith('V') ? `v${version}` : rawTag

  let releaseUrl = canonicalGitHubTagUrl(tag)
  if (raw.html_url !== undefined && raw.html_url !== null) {
    if (!isValidExtensionHttpsUrl(raw.html_url)) return null
    releaseUrl = raw.html_url
  }

  if (!Array.isArray(raw.assets)) return null
  const assets: Partial<Record<BrowserExtensionDownloadTarget, BrowserExtensionAssetInfo>> = {}
  for (const item of raw.assets) {
    if (!isRecord(item)) continue
    if (!isSafeExtensionAssetName(item.name)) continue
    if (!isValidExtensionHttpsUrl(item.browser_download_url)) continue
    const lowerName = item.name.toLowerCase()
    const target: BrowserExtensionDownloadTarget | null = lowerName.endsWith('-edge.zip')
      ? 'edge'
      : lowerName.endsWith('-chrome.zip')
        ? 'chrome'
        : null
    if (!target || assets[target]) continue

    const sha256 = normalizeExtensionSha256(item.digest)
    assets[target] = {
      name: item.name,
      url: item.browser_download_url,
      githubUrl: item.browser_download_url,
      size: parseOptionalSize(item.size),
      sha256,
    }
  }

  if (!assets.chrome && !assets.edge) return null

  return {
    version,
    tag,
    publishedAt: parsePublishedAt(raw.published_at),
    notes: parseOptionalNotes(raw.body),
    releaseUrl,
    assets,
  }
}

/**
 * Computes connected unpacked offline extension instances whose version is strictly older than
 * `latestVersion`. Store-installed extension IDs and up-to-date instances are automatically skipped.
 */
export function computeOutdatedExtensionInstances(
  instances: readonly Pick<
    ExternalExtensionInstance,
    'instanceId' | 'profileName' | 'browserId' | 'browserName' | 'extensionVersion' | 'extensionId'
  >[],
  latestVersion: string | null,
): BrowserExtensionOutdatedInstance[] {
  const normalizedLatest = latestVersion ? normalizeExtensionVersion(latestVersion) : null
  if (!normalizedLatest) return []
  const outdated: BrowserExtensionOutdatedInstance[] = []
  for (const inst of instances) {
    if (!isOfflineUnpackedExtension(inst.extensionId)) continue
    const cmp = compareExtensionVersions(normalizedLatest, inst.extensionVersion)
    if (!Number.isFinite(cmp) || cmp <= 0) continue
    const normalizedCurrent =
      normalizeExtensionVersion(inst.extensionVersion) ?? inst.extensionVersion.trim()
    outdated.push({
      instanceId: inst.instanceId,
      profileName: inst.profileName,
      browserId: inst.browserId ?? null,
      browserName: inst.browserName,
      extensionVersion: normalizedCurrent,
      target: inferExtensionDownloadTarget(inst.browserId, inst.browserName),
    })
  }
  return outdated
}

/** Returns the oldest installed extension version among outdated instances, or null if empty. */
export function lowestOutdatedExtensionVersion(
  instances: readonly Pick<BrowserExtensionOutdatedInstance, 'extensionVersion'>[],
): string | null {
  let lowest: string | null = null
  for (const inst of instances) {
    const version = normalizeExtensionVersion(inst.extensionVersion) ?? inst.extensionVersion.trim()
    if (!version) continue
    if (!lowest) {
      lowest = version
      continue
    }
    const cmp = compareExtensionVersions(version, lowest)
    if (Number.isFinite(cmp) && cmp < 0) {
      lowest = version
    }
  }
  return lowest
}

/** Whether `status` currently has at least one outdated connected offline extension instance. */
export function isBrowserExtensionUpdateAvailable(
  status: BrowserExtensionUpdateStatus | null | undefined,
): boolean {
  return Boolean(status?.latest && status.outdatedInstances.length > 0)
}

/** Whether the currently available extension update has been dismissed for this version. */
export function isBrowserExtensionUpdateDismissed(
  status: BrowserExtensionUpdateStatus | null | undefined,
  dismissedTaskIds?: readonly string[],
): boolean {
  if (!isBrowserExtensionUpdateAvailable(status) || !status?.latest) return false
  const latestVersion = status.latest.version
  if (status.dismissedVersion === latestVersion) return true
  if (dismissedTaskIds && dismissedTaskIds.includes(browserExtensionDismissId(latestVersion))) {
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Bilingual Markdown release notes parser
// ---------------------------------------------------------------------------

const HEADING_RE = /^(#{2,3})\s+(.+?)\s*$/
const BULLET_RE = /^\s*(?:[-*•]|\d+\.)\s+(.+)$/
const SKIP_SECTION_RE =
  /^(?:install|installation|download|checksums?|sha-?256|assets?|files?|安装|下载|校验和|校验|文件列表)\b/i
const ZH_HEADING_RE = /中文|更新内容|变更内容|更新日志|主要变更/i
const EN_HEADING_RE = /what(?:'|’)?s?\s+changed|changes|highlights|english|release\s+notes/i
const CJK_RE = /[\u4e00-\u9fff]/

function classifyNoteHeadingTag(heading: string): BrowserExtensionReleaseNoteTag | null {
  const lower = heading.trim().toLowerCase()
  if (/^(?:new|added|features?|新功能|新增)/.test(lower)) return 'added'
  if (/^(?:improved|improvements?|changed|changes|enhancements?|改进|优化)/.test(lower)) {
    return 'improved'
  }
  if (/^(?:fixed|fixes|bug\s*fixes|修复|问题修复)/.test(lower)) return 'fixed'
  return null
}

function classifyTagPrefix(raw: string): BrowserExtensionReleaseNoteTag | null {
  const sample = raw.trim().toLowerCase()
  if (!sample) return null
  if (/^(?:fix(?:ed|es)?|修复|解决)/.test(sample)) return 'fixed'
  if (/^(?:add(?:ed|s)?|new|support|新增|支持|补充|增加)/.test(sample)) return 'added'
  if (
    /^(?:improv(?:e|ed|es|ing)|enhanc(?:e|ed)|updat(?:e|ed)|改善|改进|优化|提升|升级)/.test(sample)
  ) {
    return 'improved'
  }
  return null
}

function inferTagFromText(
  title: string | null,
  text: string,
): BrowserExtensionReleaseNoteTag | null {
  return (title ? classifyTagPrefix(title) : null) ?? classifyTagPrefix(text)
}

function stripMarkdownFormatting(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\((?:https?:\/\/[^)\s]+)\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseBulletItem(
  rawLine: string,
  inheritedTag: BrowserExtensionReleaseNoteTag | null,
): BrowserExtensionReleaseNoteItem | null {
  const trimmed = rawLine.trim()
  if (!trimmed) return null

  // Match `- **Bold title**: detail` or `- **Bold title**：detail`
  const boldLead = /^\*\*([^*]+)\*\*\s*[:：—–-]\s*(.+)$/.exec(trimmed)
  if (boldLead) {
    const title = stripMarkdownFormatting(boldLead[1]!)
    const text = stripMarkdownFormatting(boldLead[2]!)
    if (!title && !text) return null
    return {
      tag: inheritedTag ?? inferTagFromText(title, text),
      title: title || null,
      text: text || title,
    }
  }

  const cleaned = stripMarkdownFormatting(trimmed)
  if (!cleaned) return null
  return {
    tag: inheritedTag ?? inferTagFromText(null, cleaned),
    title: null,
    text: cleaned,
  }
}

interface MarkdownSection {
  heading: string
  level: number
  lines: string[]
}

function splitTopSections(markdown: string): { preamble: string[]; sections: MarkdownSection[] } {
  const preamble: string[] = []
  const sections: MarkdownSection[] = []
  let current: MarkdownSection | null = null
  let inCodeBlock = false

  for (const rawLine of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock
      continue
    }
    if (inCodeBlock) continue

    const headingMatch = HEADING_RE.exec(trimmed)
    if (headingMatch && headingMatch[1] === '##') {
      current = { heading: headingMatch[2]!.trim(), level: 2, lines: [] }
      sections.push(current)
      continue
    }

    if (current) current.lines.push(rawLine)
    else preamble.push(rawLine)
  }

  return { preamble, sections }
}

function extractItemsFromLines(lines: readonly string[]): BrowserExtensionReleaseNoteItem[] {
  const items: BrowserExtensionReleaseNoteItem[] = []
  let activeSubTag: BrowserExtensionReleaseNoteTag | null = null
  let skipSubSection = false
  let inCodeBlock = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock
      continue
    }
    if (inCodeBlock || !trimmed) continue
    if (trimmed.startsWith('>') || trimmed.startsWith('<!--') || /^[-*_]{3,}$/.test(trimmed)) {
      continue
    }

    const headingMatch = HEADING_RE.exec(trimmed)
    if (headingMatch) {
      const heading = headingMatch[2]!.trim()
      skipSubSection = SKIP_SECTION_RE.test(heading)
      activeSubTag = skipSubSection ? null : classifyNoteHeadingTag(heading)
      continue
    }
    if (skipSubSection) continue

    const bulletMatch = BULLET_RE.exec(rawLine)
    if (bulletMatch) {
      const parsed = parseBulletItem(bulletMatch[1]!, activeSubTag)
      if (parsed) items.push(parsed)
      if (items.length >= MAX_RELEASE_NOTE_ITEMS) break
    }
  }

  if (items.length > 0) return items

  // Fallback: if the section has prose paragraphs instead of bullet points, extract concise lines.
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (
      !trimmed ||
      trimmed.startsWith('#') ||
      trimmed.startsWith('>') ||
      trimmed.startsWith('|') ||
      trimmed.startsWith('<!--') ||
      /^[-*_]{3,}$/.test(trimmed)
    ) {
      continue
    }
    const cleaned = stripMarkdownFormatting(trimmed)
    if (cleaned) {
      items.push({ tag: inferTagFromText(null, cleaned), title: null, text: cleaned })
      if (items.length >= 3) break
    }
  }

  return items
}

/**
 * Parses bilingual `KettuAI/browser-extension` GitHub Release Markdown (`## What changed` / `## 中文`)
 * into a concise list of items matching `language`, falling back gracefully if only one language exists.
 */
export function parseBrowserExtensionReleaseNotes(
  notes: string | null | undefined,
  language: string,
): BrowserExtensionReleaseNoteItem[] {
  if (!notes || notes.trim().length === 0) return []
  const wantZh = language.toLowerCase().startsWith('zh')
  const { preamble, sections } = splitTopSections(notes)

  const usableSections = sections.filter((section) => !SKIP_SECTION_RE.test(section.heading))
  const zhSection = usableSections.find(
    (section) => ZH_HEADING_RE.test(section.heading) || CJK_RE.test(section.heading),
  )
  const enSection = usableSections.find(
    (section) =>
      section !== zhSection &&
      (EN_HEADING_RE.test(section.heading) || !CJK_RE.test(section.heading)),
  )

  const orderedCandidates: string[][] = []
  if (wantZh) {
    if (zhSection) orderedCandidates.push(zhSection.lines)
    if (enSection) orderedCandidates.push(enSection.lines)
  } else {
    if (enSection) orderedCandidates.push(enSection.lines)
    if (zhSection) orderedCandidates.push(zhSection.lines)
  }
  for (const section of usableSections) {
    if (section !== zhSection && section !== enSection) {
      orderedCandidates.push(section.lines)
    }
  }
  if (preamble.length > 0) orderedCandidates.push(preamble)

  for (const lines of orderedCandidates) {
    const extracted = extractItemsFromLines(lines)
    if (extracted.length > 0) return extracted
  }
  return []
}

/** Normalized active update offer derived from a `BrowserExtensionUpdateStatus` snapshot. */
export interface BrowserExtensionUpdateOffer {
  version: string
  fromVersion: string
  versionsText: string
  skipped: boolean
  dismissId: string
  primaryTarget: BrowserExtensionDownloadTarget
  targets: BrowserExtensionDownloadTarget[]
  browsers: string[]
  instances: BrowserExtensionOutdatedInstance[]
  release: BrowserExtensionReleaseInfo
}

/**
 * Derives a single unified update offer when at least one connected offline extension instance
 * is behind `status.latest`. Returns `null` when up to date, unchecked, or no offline build is connected.
 */
export function deriveBrowserExtensionUpdateOffer(
  status: BrowserExtensionUpdateStatus | null | undefined,
): BrowserExtensionUpdateOffer | null {
  if (!status || !status.hasOfflineExtension || !status.latest) return null
  if (status.outdatedInstances.length === 0) return null

  const version = status.latest.version
  const instances = status.outdatedInstances
  const uniqueVersions = [...new Set(instances.map((inst) => inst.extensionVersion))].sort(
    (a, b) => {
      const cmp = compareExtensionVersions(a, b)
      return Number.isFinite(cmp) ? cmp : a.localeCompare(b)
    },
  )
  const fromVersion = uniqueVersions[0] ?? instances[0]!.extensionVersion
  const targets: BrowserExtensionDownloadTarget[] = []
  const browsers: string[] = []
  for (const inst of instances) {
    if (!targets.includes(inst.target)) targets.push(inst.target)
    if (!browsers.includes(inst.browserName)) browsers.push(inst.browserName)
  }
  const dismissedCmp =
    status.dismissedVersion !== null
      ? compareExtensionVersions(status.dismissedVersion, version)
      : Number.NaN
  const skipped = Number.isFinite(dismissedCmp) && dismissedCmp >= 0

  return {
    version,
    fromVersion,
    versionsText: `${fromVersion} → ${version}`,
    skipped,
    dismissId: browserExtensionDismissId(version),
    primaryTarget: targets[0] ?? 'chrome',
    targets,
    browsers,
    instances,
    release: status.latest,
  }
}
