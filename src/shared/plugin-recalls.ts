// Recalls of plugins that turned out to be malicious, what names a package that no listing names,
// and why a plugin is reported. The list of recalls is public and the same for everyone; each host
// matches it against what it has installed and tells nobody the answer.

import { sha256 } from '@noble/hashes/sha2.js'
import type { PluginReportEntry } from './plugin-activity'

/** A text the list carries in both languages. */
export interface PluginRecallText {
  en: string
  'zh-CN': string
}

export interface PluginRecall {
  id: string
  /** The Marketplace listing it names, by its id; a native plugin by its own id. */
  listingId?: string
  /** The versions it covers, as a semver range; every version without one. */
  versions?: string
  /** `https://github.com/<owner>/<repo>` in lower case: whatever was installed from there. */
  repository?: string
  /** The fingerprints of packages, however they were installed (`packageFingerprint`). */
  fingerprints?: string[]
  reason: PluginRecallText
  /** What the user should do; Kettu has a default without it. */
  advice?: PluginRecallText
  recalledAt: number
}

export interface PluginRecallList {
  version: 1
  updatedAt: number
  recalls: PluginRecall[]
}

/** A recall that names an installed plugin, as clients show it. */
export interface PluginRecallNotice {
  id: string
  reason: PluginRecallText
  advice?: PluginRecallText
  recalledAt: number
}

/** A recall on an installed plugin, and what became of the plugin. */
export interface PluginRecallState extends PluginRecallNotice {
  /** Off because of it; false once the user turned the plugin back on knowing the risk. */
  stopped: boolean
  /** Whether the plugin was enabled before the recall turned it off; omitted on older hosts. */
  wasEnabled?: boolean
  /** Its program could not be stopped, so it may still run; Kettu tries again. */
  stopFailed?: boolean
}

/** True when a recall actively stopped a plugin that was previously enabled (or unknown on older hosts). */
export function isActiveRecall(recall: PluginRecallState | null | undefined): boolean {
  return Boolean(recall?.stopped && recall.wasEnabled !== false)
}

export function recallText(text: PluginRecallText, language: string): string {
  return language.startsWith('zh') ? text['zh-CN'] : text.en
}

/** `https://github.com/<owner>/<repo>` in lower case for any address in it, or null elsewhere. */
export function repositoryAddress(url: string): string | null {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#]|$)/i.exec(url)
  return match ? `https://github.com/${match[1]}/${match[2]}`.toLowerCase() : null
}

export const FINGERPRINT = /^[0-9a-f]{64}$/

const hex = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * The fingerprint of a plugin's package, the same wherever it is computed:
 *
 * 1. Take every file of the package by its path from the package's root, with `/` between folders
 *    and no `./` before it. A `.git` folder is not part of a package; nor are empty folders, file
 *    modes and times.
 * 2. Sort the files by the UTF-8 bytes of their paths.
 * 3. Write one line for each: the SHA-256 of its content in lower-case hex, two spaces, its path,
 *    and a line feed. This is what `sha256sum` prints for the files in that order.
 * 4. The fingerprint is the SHA-256 of those lines as UTF-8, in lower-case hex.
 *
 * To check another implementation: a package of the two files `a.txt`, which holds `A`, and
 * `b/c.txt`, which holds `C`, has the fingerprint
 * 52bc16a33272e97779c762a2518b75b2ee41ca06b320574c00a7a6f3003bb9d3.
 */
export function packageFingerprint(files: readonly { path: string; sha256: string }[]): string {
  const encoder = new TextEncoder()
  const sorted = files
    .map((file) => ({ ...file, bytes: encoder.encode(file.path) }))
    .sort((a, b) => compareBytes(a.bytes, b.bytes))
  const lines = sorted.map((file) => `${file.sha256.toLowerCase()}  ${file.path}\n`).join('')
  return hex(sha256(encoder.encode(lines)))
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i++) {
    const difference = a[i]! - b[i]!
    if (difference !== 0) return difference
  }
  return a.length - b.length
}

export const PLUGIN_REPORT_CATEGORIES = [
  'steals_data',
  'malicious',
  'not_as_described',
  'broken',
  'infringing',
  'other',
] as const
export type PluginReportCategory = (typeof PLUGIN_REPORT_CATEGORIES)[number]

export function isPluginReportCategory(value: unknown): value is PluginReportCategory {
  return PLUGIN_REPORT_CATEGORIES.includes(value as PluginReportCategory)
}

/** The most a report says in the user's own words. */
export const PLUGIN_REPORT_REASON_CHARS = 2_000

/** A report of a plugin that has no listing, as `plugins.report` takes it for an installed one. */
export interface PluginReportInput {
  category: PluginReportCategory
  reason: string
  activity?: PluginReportEntry[]
}

/** The report of a plugin from GitHub or a folder as the Marketplace receives it. */
export interface PluginReportBody extends PluginReportInput {
  source: 'github' | 'local'
  repository?: string
  fingerprint: string
  name: string
  version: string | null
}
