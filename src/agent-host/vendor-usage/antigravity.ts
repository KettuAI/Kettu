// Google Antigravity's plan tier, sign-in metadata, and `/usage` quota parser.
//
// The plan: agy's ACP mode names it in the `_meta` of its answers to `authenticate`, `session/new`,
// `session/load` and `session/resume` when signed in with Google, and declares
// `_meta.antigravity.tier` in `initialize`:
// `{ antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri } } }`.
//
// The limits: agy 1.5.22+ provides a standalone `agy usage --json` subcommand (older versions use
// print mode `agy -p "/usage" --output-format json`), both returning `command.data.groups[]`, each
// with `{ name, description: 'Models within this group: ...', buckets }` where each bucket holds
// `{ window: 'weekly' | '5h', remaining_fraction, reset_time }`. agy 1.5.31+ also exposes `/usage`
// directly over `agy acp` (advertised in `available_commands_update`), returning live session
// context/token counts and refreshed quota markdown without a model call.

import path from 'node:path'
import type { PlanLimit } from '@shared/agent-host'
import { number, object, percentLimit, time, type VendorUsage } from './common'

/** The version the plan was checked on, as agy names it in `initialize`; later ones keep it. */
export const ANTIGRAVITY_TIER_VERSION = '1.5.9'

/** The version agy's `/usage` reply was checked on; later ones keep it. */
export const ANTIGRAVITY_USAGE_VERSION = '1.5.9'

/** The version that added the standalone `agy usage --json` subcommand. */
export const ANTIGRAVITY_USAGE_SUBCOMMAND_VERSION = '1.5.22'

/** The version that added the non-model `/usage` slash command directly over `agy acp`. */
export const ANTIGRAVITY_ACP_USAGE_VERSION = '1.5.31'

const answerTier = (meta: unknown) => object(object(object(meta)?.antigravity)?.tier)

/** The plan's name in an answer's `_meta`, or null when it names none. */
export function antigravityTier(meta: unknown): string | null {
  const tier = answerTier(meta)
  const name = typeof tier?.name === 'string' ? tier.name.trim() : ''
  return name || null
}

/**
 * Extracts the Ultra tier multiplier (`5x` / `20x`) from `_meta.antigravity.tier`, or null when
 * none matches. Populates `AgentAccount.tier` badges on account cards and menus.
 */
export function antigravityTierMultiple(meta: unknown): string | null {
  const tier = answerTier(meta)
  if (!tier) return null
  const id = typeof tier.id === 'string' ? tier.id.trim().toLowerCase() : ''
  const name = typeof tier.name === 'string' ? tier.name.trim() : ''
  const description = typeof tier.description === 'string' ? tier.description.trim() : ''
  const text = `${id} ${name} ${description}`
  if (/(?:^|[-_\s])5x(?:$|[-_\s])|ultra[-_]?lite/i.test(text)) return '5x'
  if (
    /(?:^|[-_\s])20x(?:$|[-_\s])/i.test(text) ||
    id === 'g1-ultra-tier' ||
    (/^g1-ultra(?:-[a-z0-9]+)?-tier$/i.test(id) && !/lite|5x/i.test(id))
  ) {
    return '20x'
  }
  return null
}

/**
 * The sign-in the plan in an answer's `_meta` shows, by its id: Google's personal plans (the free
 * tier and Google One's `g1-` AI plans) or Gemini Enterprise and Google Cloud ones (`gcp-`,
 * `business-`), the ids agy 1.5.9 knows. Null for an answer with no plan, which an API key or a
 * cloud project gives, or with one of an id Kettu does not know.
 */
export function antigravityTierSignIn(meta: unknown): 'oauth-personal' | 'oauth-business' | null {
  const id = answerTier(meta)?.id
  if (typeof id !== 'string') return null
  if (id === 'free-tier' || id.startsWith('g1-')) return 'oauth-personal'
  if (id.startsWith('gcp-') || id.startsWith('business-')) return 'oauth-business'
  return null
}

/** Sign-in methods backed by a Google or Gemini Enterprise plan rather than an API console. */
export const ANTIGRAVITY_PLAN_SIGN_INS: readonly string[] = ['oauth-personal', 'oauth-business']

/**
 * What a plan limits read does for a sign-in: run agy's `/usage` on a Google or Gemini Enterprise
 * sign-in; nothing on an API key or a cloud project, whose usage is in Google AI Studio or Google
 * Cloud; and on one Kettu does not know, find it out first, since a signed-out agy answers
 * `/usage` by opening a browser to sign in.
 */
export function antigravityLimitsRead(method: string | null): 'read' | 'none' | 'unknown' {
  if (method === null) return 'unknown'
  return ANTIGRAVITY_PLAN_SIGN_INS.includes(method) ? 'read' : 'none'
}

/** Where agy 1.5.9 keeps the sign-in method its ACP mode uses, under the home folder. */
export function antigravityAuthStateFile(home: string): string {
  return path.join(home, '.gemini', 'antigravity-cli', 'cache', 'acp-auth-state.json')
}

/**
 * The sign-in method agy last used, from the `methodId` of its
 * `~/.gemini/antigravity-cli/cache/acp-auth-state.json` (1.5.9); null when the file names none.
 * Only that field is read: the file holds no credential, and nothing else of it is kept.
 */
export function antigravitySignInMethod(text: string): string | null {
  try {
    const method = object(JSON.parse(text))?.methodId
    return typeof method === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(method) ? method : null
  } catch {
    return null
  }
}

/**
 * The method agy is signed in with: the Google sign-in its last answer's plan showed, since agy
 * names a plan only while signed in with Google; else Kettu's API key, which Kettu signs agy in
 * with; else the method its auth state file names, which only an ACP client's `authenticate`
 * writes. Null when none of them tells.
 */
export function antigravitySignIn(input: {
  answered: string | null
  file: string | null
  key: boolean
}): string | null {
  return input.answered ?? (input.key ? 'gemini-api-key' : input.file)
}

const WINDOWS: Readonly<Record<string, { window: string; label: string }>> = {
  '5h': { window: 'five_hour', label: '5-hour' },
  '5-hour': { window: 'five_hour', label: '5-hour' },
  five_hour: { window: 'five_hour', label: '5-hour' },
  weekly: { window: 'seven_day', label: 'Weekly' },
  '7d': { window: 'seven_day', label: 'Weekly' },
  '1w': { window: 'seven_day', label: 'Weekly' },
  seven_day: { window: 'seven_day', label: 'Weekly' },
}

const SIX_HOURS_MS = 6 * 60 * 60 * 1000

function inferBucketWindow(
  bucket: Record<string, unknown>,
  resetsAt: number | null,
  now: number,
): { window: string; label: string } | undefined {
  const rawWindow = typeof bucket.window === 'string' ? bucket.window.trim().toLowerCase() : ''
  if (rawWindow !== '') return WINDOWS[rawWindow]
  const hints = [bucket.id, bucket.name]
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    .join(' ')
  if (/\b(?:5h|five[\s_-]*hour|5[\s_-]*hour)\b/i.test(hints)) return WINDOWS['5h']
  if (/\b(?:weekly|7d|1w|seven[\s_-]*day)\b/i.test(hints)) return WINDOWS.weekly
  if (resetsAt !== null) return resetsAt <= now + SIX_HOURS_MS ? WINDOWS['5h'] : WINDOWS.weekly
  return undefined
}

function groupModels(group: Record<string, unknown>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (value: string): void => {
    const cleaned = value.trim().replace(/(?<=[a-z0-9)])\.+$/i, '')
    if (!cleaned || seen.has(cleaned)) return
    seen.add(cleaned)
    out.push(cleaned)
  }
  if (Array.isArray(group.models)) {
    for (const item of group.models) {
      if (typeof item === 'string') add(item)
      else {
        const entry = object(item)
        const name = typeof entry?.name === 'string' ? entry.name : entry?.id
        if (typeof name === 'string') add(name)
      }
    }
  }
  if (typeof group.description === 'string') {
    const listed = /(?:^|\r?\n)\s*Models within this group:\s*([^\r\n]+)/i.exec(
      group.description.trim(),
    )
    for (const model of (listed?.[1] ?? '').split(',')) add(model)
  }
  return out
}

const slug = (name: string): string =>
  name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join('_')

/** The `command.data` of a successful print-mode reply to `command`; null for any other reply. */
function commandData(reply: unknown, command: string): Record<string, unknown> | null {
  const body = object(reply)
  const ran = object(body?.command)
  if (body?.status !== 'SUCCESS' || ran?.name !== command) return null
  return object(ran.data)
}

/** The error of a failed print-mode reply, as agy words it; null for any other reply. */
export function replyError(reply: unknown): string | null {
  const body = object(reply)
  if (body?.status !== 'ERROR') return null
  return typeof body.error === 'string' && body.error.trim() ? body.error.trim() : 'failed'
}

/**
 * The quota groups' windows in agy's `/usage` reply, each window per group as
 * `five_hour_<group>` or `seven_day_<group>` with the group's models; null for a reply that is not
 * a successful `/usage`. No groups is no limits; a window or value Kettu does not know gives none.
 */
export function parseAntigravityUsage(reply: unknown, now: number): VendorUsage | null {
  const data = commandData(reply, 'usage')
  if (!data) return null
  const groups = Array.isArray(data.groups) ? data.groups : []
  const limits: PlanLimit[] = []
  for (const value of groups) {
    const group = object(value)
    const name = typeof group?.name === 'string' ? group.name.trim() : ''
    if (!group || !name) continue
    const models = groupModels(group)
    for (const item of Array.isArray(group.buckets) ? group.buckets : []) {
      const bucket = object(item)
      if (!bucket) continue
      const parsedReset = typeof bucket.reset_time === 'string' ? time(bucket.reset_time) : null
      // agy emits Unix epoch (`1970-01-01T00:00:00Z`) for untouched buckets that have no active
      // reset window yet; treat non-positive timestamps as unset so UI never treats them as expired.
      const resetsAt = parsedReset !== null && parsedReset > 0 ? parsedReset : null
      const kind = inferBucketWindow(bucket, resetsAt, now)
      if (!kind) continue

      const rawLeft = bucket.remaining_fraction
      let left = number(rawLeft)
      // Proto3 JSON omits zero-valued defaults; treat an explicitly disabled bucket or an omitted
      // fraction paired with a future reset timestamp as 0% remaining.
      if (left === null) {
        const omitted = rawLeft === undefined || rawLeft === null
        if (bucket.disabled === true || (omitted && resetsAt !== null && resetsAt > now)) {
          left = 0
        }
      }
      if (left === null || left < 0 || left > 1) continue

      const limit = percentLimit(
        `${kind.window}_${slug(name)}`,
        `${kind.label} · ${name}`,
        100 - left * 100,
        now,
        resetsAt,
      )
      limits.push(models.length > 0 ? { ...limit, models: [...models] } : limit)
    }
  }
  return { limits, balances: [] }
}

/** Parsed result of an `agy acp` 1.5.31+ `/usage` markdown response. */
export interface AntigravityAcpUsageReport {
  usage: VendorUsage
  context: { used: number; size: number } | null
  totalTokens: number | null
  /** Whether the reply included a `### Quota` section (false for session-only gateway replies). */
  hasQuotaSection: boolean
}

const ACP_CONTEXT_RE = /^-\s*Context:\s*([\d,]+)\s*\/\s*([\d,]+)\s*tokens\b/i
const ACP_TOTAL_TOKENS_RE = /^-\s*Total tokens:\s*([\d,]+)\b/i
const ACP_GROUP_RE = /^[-*]\s+\*\*(.+?)\*\*\s*$/
const ACP_BUCKET_RE = /^[-*]\s+([^:]+):\s*(.+)$/
const ACP_RESET_RE = /\(\s*resets?\s+([^)]+)\s*\)/i
const ACP_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\s+([^\s]+))?$/
const NUMERIC_OFFSET_RE = /^(?:(?:UTC|GMT))?([+-])(\d{1,2})(?::?(\d{2}))?$/i

const TZ_OFFSETS_MINUTES: Readonly<Record<string, number>> = {
  UTC: 0,
  GMT: 0,
  Z: 0,
  PST: -8 * 60,
  PDT: -7 * 60,
  MST: -7 * 60,
  MDT: -6 * 60,
  CST: -6 * 60,
  CDT: -5 * 60,
  EST: -5 * 60,
  EDT: -4 * 60,
  AST: -4 * 60,
  BST: 60,
  CET: 60,
  CEST: 2 * 60,
  EET: 2 * 60,
  EEST: 3 * 60,
  IST: 5 * 60 + 30,
  HKT: 8 * 60,
  SGT: 8 * 60,
  JST: 9 * 60,
  KST: 9 * 60,
  AEST: 10 * 60,
  AEDT: 11 * 60,
}

/**
 * Valid UTC offsets (in minutes) for ambiguous POSIX/tzdb abbreviations whose ICU `en-US` short
 * name is generic (`GMT+/-X`) rather than the abbreviation itself.
 */
const AMBIGUOUS_TZ_OFFSETS_MINUTES: Readonly<Record<string, readonly number[]>> = {
  CST: [-6 * 60, -5 * 60, 8 * 60], // North America Central, Cuba, China/Taipei/Macau
  CDT: [-5 * 60, -4 * 60], // North America Central Daylight, Cuba Daylight
  IST: [60, 2 * 60, 5 * 60 + 30], // Ireland, Israel, India
  BST: [60, 6 * 60, 11 * 60], // British Summer Time, Bangladesh, Bougainville
  AST: [-4 * 60, 3 * 60], // Atlantic Standard Time, Arabia Standard Time
}

/**
 * Explicit IANA time zones (lowercased) whose POSIX abbreviation collides with another region's
 * fallback in `TZ_OFFSETS_MINUTES` or shares an offset with unrelated zones (such as `PST` in
 * `Asia/Manila` vs `Asia/Shanghai`).
 */
const IANA_TZ_ABBREV_OFFSETS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  CST: {
    'asia/shanghai': 8 * 60,
    'asia/taipei': 8 * 60,
    'asia/macau': 8 * 60,
    'asia/macao': 8 * 60,
    'asia/chongqing': 8 * 60,
    'asia/chungking': 8 * 60,
    'asia/harbin': 8 * 60,
    'asia/urumqi': 8 * 60,
    prc: 8 * 60,
    roc: 8 * 60,
    'america/havana': -5 * 60,
    cuba: -5 * 60,
  },
  CDT: {
    'america/havana': -4 * 60,
    cuba: -4 * 60,
  },
  IST: {
    'asia/kolkata': 5 * 60 + 30,
    'asia/calcutta': 5 * 60 + 30,
    'asia/jerusalem': 2 * 60,
    'asia/tel_aviv': 2 * 60,
    israel: 2 * 60,
    'europe/dublin': 60,
    eire: 60,
  },
  BST: {
    'europe/london': 60,
    'europe/belfast': 60,
    gb: 60,
    'gb-eire': 60,
    'asia/dhaka': 6 * 60,
    'asia/dacca': 6 * 60,
    'pacific/bougainville': 11 * 60,
  },
  AST: {
    'asia/riyadh': 3 * 60,
    'asia/kuwait': 3 * 60,
    'asia/qatar': 3 * 60,
    'asia/bahrain': 3 * 60,
    'asia/baghdad': 3 * 60,
    'asia/aden': 3 * 60,
  },
  PST: {
    'asia/manila': 8 * 60,
  },
}

const GENERIC_SHORT_TZ_RE = /^(?:GMT|UTC)[+-]/i

/** Optional host time zone context for deterministic parsing of local `agy acp /usage` times. */
export interface AntigravityAcpTimeOptions {
  /** IANA time zone name to treat as the local host time zone (defaults to system time zone). */
  timeZone?: string
}

interface ResolvedLocalZone {
  localMs: number
  offsetMinutes: number
  short: string | null
  iana: string | null
}

interface ParsedResetTime {
  ms: number
  ambiguous: boolean
  candidateMs?: readonly number[]
}

function parseIntTokens(raw: string): number | null {
  const value = Number(raw.replaceAll(',', ''))
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : null
}

function shortTimeZoneAt(at: Date, timeZone?: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      ...(timeZone ? { timeZone } : {}),
      timeZoneName: 'short',
    }).formatToParts(at)
    const tz = parts.find((part) => part.type === 'timeZoneName')?.value.trim()
    return tz ? tz.toUpperCase() : null
  } catch {
    return null
  }
}

function offsetMinutesInTimeZone(at: Date, timeZone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'shortOffset',
    }).formatToParts(at)
    const value = parts.find((part) => part.type === 'timeZoneName')?.value.trim()
    if (!value) return null
    const upper = value.toUpperCase()
    if (upper === 'GMT' || upper === 'UTC') return 0
    const match = NUMERIC_OFFSET_RE.exec(upper)
    if (!match) return null
    const sign = match[1] === '-' ? -1 : 1
    const offsetH = Number(match[2])
    const offsetM = match[3] ? Number(match[3]) : 0
    if (offsetH > 14 || offsetM >= 60) return null
    const offset = sign * (offsetH * 60 + offsetM)
    return offset === 0 ? 0 : offset
  } catch {
    return null
  }
}

function localIanaTimeZone(): string | null {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone?.trim()
    return tz ? tz : null
  } catch {
    return null
  }
}

function resolveLocalZone(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone?: string,
): ResolvedLocalZone | null {
  if (timeZone) {
    const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, second)
    const firstOffset = offsetMinutesInTimeZone(new Date(wallUtcMs), timeZone)
    if (firstOffset === null) return null
    const refinedOffset =
      offsetMinutesInTimeZone(new Date(wallUtcMs - firstOffset * 60_000), timeZone) ?? firstOffset
    const localMs = wallUtcMs - refinedOffset * 60_000
    if (!Number.isFinite(localMs) || localMs <= 0) return null
    return {
      localMs,
      offsetMinutes: refinedOffset,
      short: shortTimeZoneAt(new Date(localMs), timeZone),
      iana: timeZone,
    }
  }
  const localCandidate = new Date(year, month - 1, day, hour, minute, second)
  const localMs = localCandidate.getTime()
  if (!Number.isFinite(localMs) || localMs <= 0) return null
  const rawOffset = -localCandidate.getTimezoneOffset()
  return {
    localMs,
    offsetMinutes: rawOffset === 0 ? 0 : rawOffset,
    short: shortTimeZoneAt(localCandidate),
    iana: localIanaTimeZone(),
  }
}

function parseAntigravityAcpResetTimeDetailed(
  raw: string,
  options?: AntigravityAcpTimeOptions,
): ParsedResetTime | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const parsed = time(trimmed)
    return parsed !== null && parsed > 0 ? { ms: parsed, ambiguous: false } : null
  }
  const match = ACP_DATETIME_RE.exec(trimmed)
  if (!match) {
    const parsed = time(trimmed)
    return parsed !== null && parsed > 0 ? { ms: parsed, ambiguous: false } : null
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] ? Number(match[6]) : 0
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null
  }
  const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, second)
  const tz = match[7]?.trim()
  if (!tz) {
    const local = resolveLocalZone(year, month, day, hour, minute, second, options?.timeZone)
    return local ? { ms: local.localMs, ambiguous: false } : null
  }
  const upper = tz.toUpperCase()
  if (upper === 'UTC' || upper === 'GMT' || upper === 'Z') {
    return Number.isFinite(wallUtcMs) && wallUtcMs > 0 ? { ms: wallUtcMs, ambiguous: false } : null
  }
  const numeric = NUMERIC_OFFSET_RE.exec(upper)
  if (numeric) {
    const sign = numeric[1] === '-' ? -1 : 1
    const offsetH = Number(numeric[2])
    const offsetM = numeric[3] ? Number(numeric[3]) : 0
    if (offsetH <= 14 && offsetM < 60) {
      const offsetMinutes = sign * (offsetH * 60 + offsetM)
      const utcMs = wallUtcMs - offsetMinutes * 60_000
      return Number.isFinite(utcMs) && utcMs > 0 ? { ms: utcMs, ambiguous: false } : null
    }
  }
  // Prefer the host's local timezone when `tz` matches its short name, IANA zone mapping, or
  // valid ambiguous-abbreviation offset set (ICU `en-US` returns `GMT+8` for `Asia/Shanghai`, so
  // `local.short === upper` alone fails for POSIX `CST`, `IST`, `BST`, `AST`, etc.).
  const local = resolveLocalZone(year, month, day, hour, minute, second, options?.timeZone)
  if (local) {
    if (local.short && local.short === upper) {
      return { ms: local.localMs, ambiguous: false }
    }
    const ianaKey = local.iana?.toLowerCase()
    const ianaOffset = ianaKey ? IANA_TZ_ABBREV_OFFSETS[upper]?.[ianaKey] : undefined
    if (ianaOffset !== undefined && ianaOffset === local.offsetMinutes) {
      return { ms: local.localMs, ambiguous: false }
    }
    const ambiguousOffsets = AMBIGUOUS_TZ_OFFSETS_MINUTES[upper]
    const shortIsGeneric = local.short === null || GENERIC_SHORT_TZ_RE.test(local.short)
    if (ambiguousOffsets && shortIsGeneric && ambiguousOffsets.includes(local.offsetMinutes)) {
      return { ms: local.localMs, ambiguous: false }
    }
  }
  const knownOffset = TZ_OFFSETS_MINUTES[upper]
  if (knownOffset !== undefined) {
    const utcMs = wallUtcMs - knownOffset * 60_000
    if (!Number.isFinite(utcMs) || utcMs <= 0) return null
    const ambiguousOffsets = AMBIGUOUS_TZ_OFFSETS_MINUTES[upper]
    if (ambiguousOffsets) {
      return {
        ms: utcMs,
        ambiguous: true,
        candidateMs: ambiguousOffsets.map((offset) => wallUtcMs - offset * 60_000),
      }
    }
    return { ms: utcMs, ambiguous: false }
  }
  const fallback = Date.parse(trimmed)
  return Number.isFinite(fallback) && fallback > 0 ? { ms: fallback, ambiguous: true } : null
}

/**
 * Parses `agy acp` `/usage` reset timestamps such as `2026-12-22 08:22 PST`, `2026-12-22 16:22 UTC`,
 * `2026-12-22 16:22 GMT+8`, `2026-12-16 18:51 CST`, or RFC 3339 strings into epoch milliseconds.
 */
export function parseAntigravityAcpResetTime(
  raw: string,
  options?: AntigravityAcpTimeOptions,
): number | null {
  return parseAntigravityAcpResetTimeDetailed(raw, options)?.ms ?? null
}

/**
 * Parses `agy acp` 1.5.31+ `/usage` markdown output into session context/token counts and
 * `VendorUsage` plan limits. When `existingLimits` is supplied, matching windows preserve their
 * cached `models` lists and accurate reset timestamps from `agy usage --json`.
 */
export function parseAntigravityAcpUsage(
  markdown: string,
  now: number,
  existingLimits?: readonly PlanLimit[],
  options?: AntigravityAcpTimeOptions,
): AntigravityAcpUsageReport | null {
  let section: 'session' | 'quota' | null = null
  let sawSessionHeading = false
  let sawQuotaHeading = false
  let context: { used: number; size: number } | null = null
  let totalTokens: number | null = null
  let currentGroup: string | null = null
  const limits: PlanLimit[] = []
  const existingByWindow = new Map<string, PlanLimit>()
  for (const item of existingLimits ?? []) existingByWindow.set(item.window, item)

  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const heading = /^#{2,4}\s+(.+)$/.exec(trimmed)
    if (heading) {
      const title = heading[1]!.trim().toLowerCase()
      if (title === 'session') {
        section = 'session'
        sawSessionHeading = true
      } else if (title === 'quota') {
        section = 'quota'
        sawQuotaHeading = true
        currentGroup = null
      } else {
        section = null
        currentGroup = null
      }
      continue
    }

    if (section === 'session') {
      const ctxMatch = ACP_CONTEXT_RE.exec(trimmed)
      if (ctxMatch) {
        const used = parseIntTokens(ctxMatch[1]!)
        const size = parseIntTokens(ctxMatch[2]!)
        if (used !== null && size !== null && size > 0) context = { used, size }
        continue
      }
      const totalMatch = ACP_TOTAL_TOKENS_RE.exec(trimmed)
      if (totalMatch) {
        const total = parseIntTokens(totalMatch[1]!)
        if (total !== null) totalTokens = total
      }
      continue
    }

    if (section !== 'quota') continue

    const groupMatch = ACP_GROUP_RE.exec(trimmed)
    if (groupMatch) {
      const name = groupMatch[1]!.trim()
      currentGroup = name || null
      continue
    }

    if (!currentGroup) continue
    const bucketMatch = ACP_BUCKET_RE.exec(trimmed)
    if (!bucketMatch) continue
    const labelPart = bucketMatch[1]!.trim()
    const detailPart = bucketMatch[2]!.trim()
    if (/unavailable/i.test(detailPart)) continue

    const resetMatch = ACP_RESET_RE.exec(detailPart)
    const parsedReset = resetMatch?.[1]
      ? parseAntigravityAcpResetTimeDetailed(resetMatch[1], options)
      : null
    let resetsAt = parsedReset?.ms ?? null
    const kind = inferBucketWindow({ name: labelPart }, resetsAt, now)
    if (!kind) continue

    let remainingPercent: number | null = null
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(detailPart)
    if (pctMatch) {
      const pct = Number(pctMatch[1])
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) remainingPercent = pct
    } else if (/exhausted/i.test(detailPart)) {
      remainingPercent = 0
    }
    if (remainingPercent === null) continue

    const window = `${kind.window}_${slug(currentGroup)}`
    const existing = existingByWindow.get(window)
    const existingReset =
      existing?.resetsAt !== null && existing?.resetsAt !== undefined ? existing.resetsAt : null
    // ACP `/usage` prints local minute-level strings; preserve accurate cached `agy usage --json`
    // timestamps when the minute matches or when an ambiguous/implausible parse would clobber an
    // active future reset window.
    if (resetsAt !== null && existingReset !== null) {
      const sameMinute = Math.abs(existingReset - resetsAt) < 60_000
      const matchesCandidate =
        parsedReset?.candidateMs?.some(
          (candidate) => Math.abs(existingReset - candidate) < 60_000,
        ) === true
      const activeExisting = existingReset > now
      const ambiguousCoarse = parsedReset?.ambiguous === true && activeExisting
      const implausibleFiveHour =
        kind.window === 'five_hour' &&
        activeExisting &&
        existingReset <= now + SIX_HOURS_MS &&
        resetsAt > now + SIX_HOURS_MS
      if (sameMinute || matchesCandidate || ambiguousCoarse || implausibleFiveHour) {
        resetsAt = existingReset
      }
    }

    const limit = percentLimit(
      window,
      `${kind.label} · ${currentGroup}`,
      100 - remainingPercent,
      now,
      resetsAt,
    )
    const models = existing?.models
    limits.push(models && models.length > 0 ? { ...limit, models: [...models] } : limit)
  }

  if (!sawSessionHeading && !sawQuotaHeading) return null
  if (limits.length === 0 && context === null && totalTokens === null) return null
  return {
    usage: { limits, balances: [] },
    context,
    totalTokens,
    hasQuotaSection: sawQuotaHeading,
  }
}

/** Extracts the normalized quota group key (e.g. `gemini_models`, `claude_and_gpt_models`) from a window id. */
export function antigravityQuotaGroupKey(window: string): string {
  return window
    .trim()
    .toLowerCase()
    .replace(/^(?:five_hour|seven_day)_/, '')
}

function antigravityQuotaGroupKeys(limits: readonly PlanLimit[]): string[] {
  const keys = new Set<string>()
  for (const limit of limits) {
    const key = antigravityQuotaGroupKey(limit.window)
    if (key) keys.add(key)
  }
  return [...keys].sort()
}

function antigravityQuotaModels(limits: readonly PlanLimit[]): string[] {
  const models = new Set<string>()
  for (const limit of limits) {
    for (const model of limit.models ?? []) {
      const normalized = model.trim().toLowerCase()
      if (normalized) models.add(normalized)
    }
  }
  return [...models].sort()
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/** Stable signature of an Antigravity account's quota groups and listed models. */
export function antigravityQuotaSignature(limits: readonly PlanLimit[]): string {
  const groups = antigravityQuotaGroupKeys(limits)
  const models = antigravityQuotaModels(limits)
  return `groups:${groups.join(',')}|models:${models.join(',')}`
}

/**
 * Returns true when Antigravity's reported quota groups or listed models changed between two
 * non-empty readings (for example, when upgrading adds a Claude/GPT group or expands Gemini models).
 */
export function antigravityQuotaGroupsChanged(
  before: readonly PlanLimit[],
  after: readonly PlanLimit[],
): boolean {
  if (before.length === 0 || after.length === 0) return false
  const beforeGroups = antigravityQuotaGroupKeys(before)
  const afterGroups = antigravityQuotaGroupKeys(after)
  if (!sameStringArray(beforeGroups, afterGroups)) return true
  const beforeModels = antigravityQuotaModels(before)
  const afterModels = antigravityQuotaModels(after)
  if (
    beforeModels.length > 0 &&
    afterModels.length > 0 &&
    !sameStringArray(beforeModels, afterModels)
  ) {
    return true
  }
  return false
}

/**
 * Returns true when Antigravity's reported quota shrank from a multi-group or multi-model tier
 * down to a single quota group with at most one listed model (indicating a plan downgrade).
 */
export function antigravityQuotaGroupsShrank(
  before: readonly PlanLimit[],
  after: readonly PlanLimit[],
): boolean {
  if (before.length === 0 || after.length === 0) return false
  const beforeGroups = antigravityQuotaGroupKeys(before)
  const afterGroups = antigravityQuotaGroupKeys(after)
  const beforeModels = antigravityQuotaModels(before)
  const afterModels = antigravityQuotaModels(after)
  if (beforeGroups.length >= 2 && afterGroups.length === 1 && afterModels.length <= 1) return true
  if (beforeModels.length >= 2 && afterModels.length === 1 && afterGroups.length <= 1) return true
  return false
}

/**
 * Returns true when Antigravity's quota limits prove the account has access to more than one model
 * (either 2+ distinct quota groups such as Gemini + Claude/GPT, or 2+ distinct listed model names).
 */
export function antigravityLimitsExpectMultipleModels(limits: readonly PlanLimit[]): boolean {
  return antigravityQuotaGroupKeys(limits).length >= 2 || antigravityQuotaModels(limits).length >= 2
}
