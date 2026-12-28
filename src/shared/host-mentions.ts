// Shared types and pure helpers for inline `@` computer (host) mention chips:
// token encoding (`[[host:<id>]]`), 8-chip per-message cap, keyword matching across computer
// display names/hostnames/aliases/platforms, structured prompt serialization so the primary agent
// or Bot can invoke `start_session`, `list_agents`, `list_sessions`, `send_message`, or
// `computer_*` with exact target `host` coordinates, lossless round-trip splitting for sent-message
// inline chip rendering and cancel-restore, and cross-host draft rebasing.

import {
  toClientHostId,
  toComposerHostId,
  type ComposerHostPerspective,
} from './bot-session-mentions'
import { platformName, type Platform } from './platform'

/** Maximum number of inline computer mention chips allowed in a single message. */
export const HOST_MENTION_LIMIT = 8

const TOKEN_ID_RE = /^[A-Za-z0-9_-]+$/
const HOST_TOKEN_RE = /\[\[host:([A-Za-z0-9_-]+)\]\]/g

const SINGLE_HEADER =
  'Referenced computer (pass the exact `host` value to `start_session`, `list_agents`, `list_sessions`, `send_message`, or `computer_*` tools; omit `host` for local):'
const PLURAL_HEADER =
  'Referenced computers (pass the exact `host` value to `start_session`, `list_agents`, `list_sessions`, `send_message`, or `computer_*` tools; omit `host` for local):'

/** The lines a block of referenced computers starts with. */
export const HOST_MENTION_HEADERS: readonly string[] = [SINGLE_HEADER, PLURAL_HEADER]

const KNOWN_PLATFORMS: ReadonlySet<string> = new Set([
  'aix',
  'android',
  'cygwin',
  'darwin',
  'freebsd',
  'haiku',
  'linux',
  'netbsd',
  'openbsd',
  'sunos',
  'win32',
])

const HOST_STATUSES: ReadonlySet<string> = new Set(['online', 'standby', 'offline', 'connecting'])

/** Connection state of a computer in the `@` mention menu and chip previews. */
export type HostMentionStatus = 'online' | 'standby' | 'offline' | 'connecting'

/**
 * An inline computer mention stored in a composer draft (`[[host:<id>]]`) and rendered as a
 * raised chip inside the editor and sent thread message.
 */
export interface HostMentionRef {
  kind: 'host'
  /** Short draft-local token id referenced by `[[host:<id>]]`. */
  id: string
  /**
   * Target host id from the active composer's perspective:
   * `null` when targeting the same computer as the active composer/session,
   * or the paired host id when targeting another computer.
   */
  hostId: string | null
  /** Client-perspective host id (`null` for this desktop/browser's own host, else paired id). */
  clientHostId?: string | null
  /** Display name shown on the chip and in the prompt. */
  name: string
  /** OS platform (`darwin`, `win32`, `linux`, etc.). */
  platform: Platform
  /** Optional original reported hostname when overridden by a custom display name. */
  hostName?: string | null
  /** Connection state captured when referenced (live state overrides in UI when available). */
  status?: HostMentionStatus
}

/** A computer candidate row shown in the `@` mention popover and host pickers. */
export interface MentionableHostRow {
  /** Stable list key (`local` for this computer, or paired host id). */
  key: string
  /** Target host id from the active composer's perspective (`null` for same computer). */
  hostId: string | null
  /** Client-perspective host id (`null` for this desktop/browser's home host, else paired id). */
  clientHostId: string | null
  /** Effective display name shown in the menu and inserted chip. */
  name: string
  /** Original reported hostname when distinct from `name`. */
  hostName?: string | null
  platform: Platform
  status: HostMentionStatus
  /** True when the row represents the active composer/session's own computer. */
  isCurrent: boolean
  /** True when the row represents this desktop/browser's local computer (`clientHostId === null`). */
  isLocal: boolean
  /** Whether the user can select this computer right now. */
  selectable: boolean
  /** Why the row is disabled when `selectable === false`. */
  disabledReason?: 'offline' | 'connecting' | 'unaddressable'
  /** Extra searchable keywords (SSH target, WSL distro, aliases). */
  aliases?: readonly string[]
}

export interface MatchedHostMentionToken {
  from: number
  to: number
  host: HostMentionRef
  label: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isOptionalStringOrNull(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string'
}

export function isHostPlatform(value: unknown): value is Platform {
  return typeof value === 'string' && KNOWN_PLATFORMS.has(value)
}

export function isHostMentionStatus(value: unknown): value is HostMentionStatus {
  return typeof value === 'string' && HOST_STATUSES.has(value)
}

function singleLineText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function sanitizeCodeValue(raw: string): string {
  return singleLineText(raw).replace(/`/g, "'")
}

function sanitizeMarkerPart(raw: string): string {
  return singleLineText(raw).replace(/[[\]]/g, '').replace(/`/g, "'")
}

/** Type guard for persisted composer draft `HostMentionRef` items. */
export function isHostMentionRef(value: unknown): value is HostMentionRef {
  return (
    isRecord(value) &&
    value.kind === 'host' &&
    typeof value.id === 'string' &&
    TOKEN_ID_RE.test(value.id) &&
    (value.hostId === null ||
      (typeof value.hostId === 'string' && value.hostId.trim().length > 0)) &&
    (value.clientHostId === undefined ||
      value.clientHostId === null ||
      typeof value.clientHostId === 'string') &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    isHostPlatform(value.platform) &&
    isOptionalStringOrNull(value.hostName) &&
    (value.status === undefined || isHostMentionStatus(value.status))
  )
}

/** Encodes a draft-local computer mention id as its inline editor token. */
export function hostMentionToken(id: string): string {
  return `[[host:${id}]]`
}

/** Inline marker written into serialized prompts for `[[host:<id>]]`. */
export function formatHostMentionInlineMarker(ref: Pick<HostMentionRef, 'name'>): string {
  return `[@${sanitizeMarkerPart(ref.name)}]`
}

/** Finds every resolved inline computer mention token in `text`, in order. */
export function findHostMentionTokens(
  text: string,
  resolve: (id: string) => HostMentionRef | null,
): MatchedHostMentionToken[] {
  if (!text.includes('[[host:')) return []
  const matches: MatchedHostMentionToken[] = []
  HOST_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(HOST_TOKEN_RE)) {
    const id = match[1]!
    const host = resolve(id)
    if (!host) continue
    matches.push({
      from: match.index,
      to: match.index + match[0].length,
      host,
      label: sanitizeMarkerPart(host.name),
    })
  }
  return matches
}

/** Counts how many active inline computer mention occurrences appear in `text`. */
export function countHostMentionTokens(
  text: string,
  resolve?: (id: string) => HostMentionRef | null,
): number {
  if (!text.includes('[[host:')) return 0
  let count = 0
  HOST_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(HOST_TOKEN_RE)) {
    if (!resolve || resolve(match[1]!) !== null) count++
  }
  return count
}

/**
 * Deduplicated list of draft `HostMentionRef` items referenced by `[[host:<id>]]` tokens in
 * `text`, in order of appearance, bounded by `HOST_MENTION_LIMIT`.
 */
export function referencedHostMentions(
  text: string,
  refs: readonly HostMentionRef[],
): HostMentionRef[] {
  if (refs.length === 0 || !text.includes('[[host:')) return []
  const byId = new Map<string, HostMentionRef>()
  for (const ref of refs) {
    if (!byId.has(ref.id)) byId.set(ref.id, ref)
  }
  const seen = new Set<string>()
  const out: HostMentionRef[] = []
  HOST_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(HOST_TOKEN_RE)) {
    const id = match[1]!
    if (seen.has(id)) continue
    const ref = byId.get(id)
    if (!ref) continue
    seen.add(id)
    out.push(ref)
    if (out.length >= HOST_MENTION_LIMIT) break
  }
  return out
}

function hostCoordKey(ref: HostMentionRef): string {
  return ref.hostId ?? '__local__'
}

function formatHostMentionLine(ref: HostMentionRef, marker: string): string {
  const hostValue = ref.hostId ?? 'local'
  const fields: string[] = [
    `\`host\`: \`${sanitizeCodeValue(hostValue)}\``,
    `\`name\`: \`${sanitizeCodeValue(ref.name)}\``,
    `\`platform\`: \`${sanitizeCodeValue(ref.platform)}\``,
  ]
  if (
    ref.hostName &&
    singleLineText(ref.hostName) &&
    singleLineText(ref.hostName) !== singleLineText(ref.name)
  ) {
    fields.push(`\`hostName\`: \`${sanitizeCodeValue(ref.hostName)}\``)
  }
  if (ref.status && isHostMentionStatus(ref.status)) {
    fields.push(`\`status\`: \`${ref.status}\``)
  }
  return `- ${marker} (${fields.join(', ')})`
}

/**
 * Expands inline `[[host:<id>]]` tokens into readable inline markers (`[@ComputerName]`)
 * and appends a structured target-computer block so the primary agent or Bot can pass exact
 * `host` parameters to `start_session`, `list_agents`, `list_sessions`, `send_message`, or
 * `computer_*` tools.
 */
export function serializeHostMentionsPrompt(text: string, refs: readonly HostMentionRef[]): string {
  if (refs.length === 0 || !text.includes('[[host:')) return text
  const byId = new Map(refs.map((ref) => [ref.id, ref]))
  const tokens = findHostMentionTokens(text, (id) => byId.get(id) ?? null)
  if (tokens.length === 0) return text

  const coordToMarker = new Map<string, string>()
  const usedMarkers = new Set<string>()
  const uniqueEntries: { ref: HostMentionRef; marker: string }[] = []

  const markerFor = (ref: HostMentionRef): string => {
    const key = hostCoordKey(ref)
    const existing = coordToMarker.get(key)
    if (existing) return existing

    const baseLabel = sanitizeMarkerPart(ref.name)
    let candidate = `[@${baseLabel}]`
    if (usedMarkers.has(candidate)) {
      let n = 2
      while (usedMarkers.has(`[@${baseLabel} #${n}]`)) n++
      candidate = `[@${baseLabel} #${n}]`
    }
    usedMarkers.add(candidate)
    coordToMarker.set(key, candidate)
    uniqueEntries.push({ ref, marker: candidate })
    return candidate
  }

  let cursor = 0
  let body = ''
  for (const token of tokens) {
    body += text.slice(cursor, token.from)
    body += markerFor(token.host)
    cursor = token.to
  }
  body += text.slice(cursor)

  const header = uniqueEntries.length === 1 ? SINGLE_HEADER : PLURAL_HEADER
  const block = [
    header,
    ...uniqueEntries.map(({ ref, marker }) => formatHostMentionLine(ref, marker)),
  ].join('\n')
  const trimmedBody = body.trimEnd()
  return trimmedBody.trim().length > 0 ? `${trimmedBody}\n\n${block}` : block
}

export interface ParsedHostMentionsPrompt {
  /** Message body with inline markers restored to `[[host:<id>]]` tokens for chip rendering. */
  text: string
  /** Structured computer references parsed from the trailing reference block. */
  hosts: HostMentionRef[]
}

const HOST_LINE_RE = /^- (\[@[^\]]+\]) \((.+)\)$/
const FIELD_RE = /`([A-Za-z]+)`:\s*`([^`]*)`/g

function parseHostMentionLine(
  line: string,
  id: string,
  perspective?: ComposerHostPerspective,
): { marker: string; ref: HostMentionRef } | null {
  const match = HOST_LINE_RE.exec(line)
  if (!match) return null
  const marker = match[1]!
  const body = match[2]!
  const fields = new Map<string, string>()
  let consumed = 0
  FIELD_RE.lastIndex = 0
  let fieldMatch: RegExpExecArray | null
  while ((fieldMatch = FIELD_RE.exec(body)) !== null) {
    const between = body.slice(consumed, fieldMatch.index)
    if (consumed > 0 && between !== ', ') return null
    if (consumed === 0 && between !== '') return null
    fields.set(fieldMatch[1]!, fieldMatch[2]!)
    consumed = fieldMatch.index + fieldMatch[0].length
  }
  if (consumed !== body.length) return null

  const rawHost = fields.get('host')
  const name = fields.get('name')
  const rawPlatform = fields.get('platform')
  if (!rawHost || !name || !rawPlatform || !isHostPlatform(rawPlatform)) return null

  const hostId = rawHost === 'local' ? null : rawHost
  const hostName = fields.get('hostName') ?? null
  const rawStatus = fields.get('status')
  const status = rawStatus && isHostMentionStatus(rawStatus) ? rawStatus : undefined
  const clientHostId = perspective ? toClientHostId(hostId, perspective) : undefined

  return {
    marker,
    ref: {
      kind: 'host',
      id,
      hostId,
      ...(clientHostId !== undefined ? { clientHostId } : {}),
      name,
      platform: rawPlatform,
      ...(hostName ? { hostName } : {}),
      ...(status ? { status } : {}),
    },
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Splits a prompt produced by `serializeHostMentionsPrompt` back into the user's message text
 * (with inline markers restored to `[[host:<id>]]` tokens so `SentText` renders them as inline
 * read-only chips) and the parsed `HostMentionRef[]`. Returns null when the prompt does not end
 * with a valid referenced-computer block.
 */
export function splitHostMentionsPrompt(
  text: string,
  idPrefix = 'h',
  perspective?: ComposerHostPerspective,
): ParsedHostMentionsPrompt | null {
  const normalized = text.replace(/\r\n/g, '\n')
  const trimmedEnd = normalized.trimEnd()
  const lines = trimmedEnd.split('\n')

  let headerIndex = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (line === SINGLE_HEADER || line === PLURAL_HEADER) {
      headerIndex = i
      break
    }
  }
  if (headerIndex < 0) return null
  if (headerIndex > 0 && lines[headerIndex - 1] !== '') return null

  const itemLines = lines.slice(headerIndex + 1)
  if (itemLines.length === 0) return null

  const parsed: { marker: string; ref: HostMentionRef }[] = []
  for (let i = 0; i < itemLines.length; i++) {
    const entry = parseHostMentionLine(itemLines[i]!, `${idPrefix}${i + 1}`, perspective)
    if (!entry) return null
    parsed.push(entry)
  }

  let body = lines.slice(0, headerIndex).join('\n').trimEnd()
  if (body.length > 0 && parsed.length > 0) {
    const byMarker = new Map<string, string>()
    const markers = [...parsed]
      .sort((a, b) => b.marker.length - a.marker.length)
      .map((entry) => {
        byMarker.set(entry.marker, hostMentionToken(entry.ref.id))
        return escapeRegExp(entry.marker)
      })
    const markerRe = new RegExp(markers.join('|'), 'g')
    body = body.replace(markerRe, (hit) => byMarker.get(hit) ?? hit)
  }

  return {
    text: body,
    hosts: parsed.map((entry) => entry.ref),
  }
}

/**
 * Rebases draft `HostMentionRef` items from one composer host perspective to another (for example,
 * when switching the target host on the New session page). Drops references whose target computer
 * cannot be addressed from the new host (e.g. local computer without Remote Access enabled).
 */
export function rebaseHostMentions(
  text: string,
  refs: readonly HostMentionRef[],
  from: ComposerHostPerspective,
  to: ComposerHostPerspective,
): { text: string; refs: HostMentionRef[] } {
  if (refs.length === 0) return { text, refs: [] }
  const rebased: HostMentionRef[] = []
  const droppedIds = new Set<string>()
  for (const ref of refs) {
    const clientHostId =
      ref.clientHostId !== undefined ? ref.clientHostId : toClientHostId(ref.hostId, from)
    const nextHostId = toComposerHostId(clientHostId, to)
    if (nextHostId === undefined) {
      droppedIds.add(ref.id)
      continue
    }
    rebased.push({
      ...ref,
      hostId: nextHostId,
      clientHostId,
    })
  }
  if (droppedIds.size === 0) return { text, refs: rebased }
  const nextText = text.replace(HOST_TOKEN_RE, (full, id: string) =>
    droppedIds.has(id) ? '' : full,
  )
  return { text: nextText, refs: rebased }
}

const STATUS_RANK: Record<HostMentionStatus, number> = {
  online: 0,
  standby: 1,
  connecting: 2,
  offline: 3,
}

function compareHostRows(a: MentionableHostRow, b: MentionableHostRow): number {
  if (a.selectable !== b.selectable) return a.selectable ? -1 : 1
  const rankDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status]
  if (rankDiff !== 0) return rankDiff
  if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
  return a.name.localeCompare(b.name)
}

function foldSearch(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

function hostSearchFields(row: MentionableHostRow): { text: string; weight: number }[] {
  const fields: { text: string; weight: number }[] = [
    { text: foldSearch(row.name), weight: 40 },
    { text: foldSearch(row.hostName ?? ''), weight: 30 },
    { text: foldSearch(row.hostId ?? ''), weight: 22 },
    { text: foldSearch(platformName(row.platform)), weight: 16 },
    { text: foldSearch(row.platform), weight: 14 },
  ]
  if (row.platform === 'darwin') fields.push({ text: 'mac', weight: 14 })
  if (row.platform === 'win32') fields.push({ text: 'win', weight: 14 })
  if (row.isLocal) {
    fields.push(
      { text: 'local', weight: 18 },
      { text: '本机', weight: 18 },
      { text: 'this computer', weight: 16 },
    )
  }
  if (row.isCurrent) {
    fields.push({ text: 'current', weight: 14 }, { text: '当前', weight: 14 })
  }
  for (const alias of row.aliases ?? []) {
    fields.push({ text: foldSearch(alias), weight: 24 })
  }
  return fields.filter((field) => field.text.length > 0)
}

function hostMatchScore(row: MentionableHostRow, terms: readonly string[]): number {
  const fields = hostSearchFields(row)
  let total = 0
  for (const term of terms) {
    let best = 0
    for (const field of fields) {
      if (field.text === term) best = Math.max(best, field.weight + 30)
      else if (field.text.startsWith(term)) best = Math.max(best, field.weight + 16)
      else if (field.text.includes(term)) best = Math.max(best, field.weight)
    }
    if (best === 0) return 0
    total += best
  }
  return total
}

/**
 * Sorts and filters mentionable computer rows for the `@` popover.
 * When `query` is empty, returns all rows ordered selectable -> status -> current -> name.
 * When `query` is non-empty, matches multi-term keywords against name, hostname, aliases,
 * platform, and local/current hints, ranking selectable computers above offline ones.
 */
export function filterMentionableHosts(
  rows: readonly MentionableHostRow[],
  query: string,
  limit?: number,
): MentionableHostRow[] {
  const folded = foldSearch(query)
  if (!folded) {
    const sorted = [...rows].sort(compareHostRows)
    return limit !== undefined ? sorted.slice(0, Math.max(0, limit)) : sorted
  }
  const terms = folded.split(/\s+/).filter(Boolean)
  if (terms.length === 0) {
    const sorted = [...rows].sort(compareHostRows)
    return limit !== undefined ? sorted.slice(0, Math.max(0, limit)) : sorted
  }

  const scored: { row: MentionableHostRow; score: number }[] = []
  for (const row of rows) {
    const score = hostMatchScore(row, terms)
    if (score > 0) scored.push({ row, score })
  }
  scored.sort((a, b) => {
    if (a.row.selectable !== b.row.selectable) return a.row.selectable ? -1 : 1
    if (b.score !== a.score) return b.score - a.score
    return compareHostRows(a.row, b.row)
  })
  const matched = scored.map((entry) => entry.row)
  return limit !== undefined ? matched.slice(0, Math.max(0, limit)) : matched
}
