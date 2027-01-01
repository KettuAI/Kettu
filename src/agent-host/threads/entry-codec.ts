// Transparent three-format codec for `entries` rows in threads.db:
// 1. Binary zstd in `entries.json_zstd` (with `entries.json = ''`), what new rows are written as.
// 2. Legacy gzip+base64 (`KTGZ:` prefix) in `entries.json` for entries without stored blob refs.
// 3. Plaintext UTF-8 JSON in `entries.json`.

import type { SQLOutputValue } from 'node:sqlite'
import {
  constants as zlibConstants,
  gunzipSync,
  gzipSync,
  zstdCompressSync,
  zstdDecompressSync,
} from 'node:zlib'
import { OUTLINE_TEXT } from '@shared/outline'
import { stripLegacyBotContext } from '@shared/thread'
import type { TurnCostSample } from '@shared/turn-usage'
import { cutText } from '@shared/whole-text'
import { titleWithoutAhead } from '../session-updates'
import { mapRefs, type OutlineRow } from './model'

/**
 * Minimum payload size (SQLite's 4 KB page size) before eligible settled tool, thought, and agent
 * entries are compressed.
 */
export const COMPRESS_ENTRY_MIN_CHARS = 4 * 1024
export const ENTRY_GZIP_PREFIX = 'KTGZ:'
export const ENTRY_ZSTD_LEVEL = 3
/** Compression is adopted only when the encoded size saves at least 15% over plaintext. */
export const ENTRY_COMPRESS_MAX_RATIO = 0.85

export type EntryStorageFormat = 'legacy' | 'zstd'
export type StoredEntryFormat = 'zstd' | 'ktgz' | 'plain'

export interface EntryCodecOptions {
  /** Storage format for newly encoded `entries` rows. Defaults to `'legacy'`. */
  format?: EntryStorageFormat
  /** Compression level for zstd when `format === 'zstd'`. Defaults to 3. */
  zstdLevel?: number
}

export interface EncodedEntryColumns {
  json: string
  jsonZstd: Uint8Array<ArrayBuffer> | null
}

export function isRefWithStoredBlob(ref: Record<string, unknown>): boolean {
  if (typeof ref.blob === 'string' && ref.blob !== '') return true
  if (ref.kind === 'attachment' && typeof ref.attachment === 'object' && ref.attachment !== null) {
    const blob = (ref.attachment as { blob?: unknown }).blob
    if (typeof blob === 'string' && blob !== '') return true
  }
  return false
}

export function hasStoredBlobRef(entry: Record<string, unknown>): boolean {
  let found = false
  mapRefs(entry, (ref) => {
    if (!found && isRefWithStoredBlob(ref)) found = true
    return ref
  })
  return found
}

export function isCompressibleEntry(entry: Record<string, unknown>): boolean {
  if (entry.kind === 'tool') return true
  if (entry.kind === 'agent' || entry.kind === 'thought') return entry.streaming === false
  return false
}

/**
 * Encodes an entry using the legacy TEXT-only format (`KTGZ:` gzip+base64 for >= 4 KB settled
 * tool/thought/agent rows without stored blob refs, plaintext otherwise). Also used for tables
 * without a `json_zstd` column such as `set_aside`.
 */
export function encodeLegacyEntryJson(
  entry: Record<string, unknown>,
  json: string,
  knownHasStoredBlob?: boolean,
): string {
  if (
    !isCompressibleEntry(entry) ||
    json.length < COMPRESS_ENTRY_MIN_CHARS ||
    (knownHasStoredBlob ?? hasStoredBlobRef(entry))
  ) {
    return json
  }
  const raw = Buffer.from(json, 'utf8')
  const compressed = gzipSync(raw, { level: 3 })
  const encoded = `${ENTRY_GZIP_PREFIX}${compressed.toString('base64')}`
  return encoded.length < json.length * ENTRY_COMPRESS_MAX_RATIO ? encoded : json
}

/**
 * Encodes an `entries` row according to `options.format`:
 * - `'legacy'` (default): delegates to `encodeLegacyEntryJson` and leaves `jsonZstd = null`.
 * - `'zstd'`: compresses settled tool/thought/agent rows >= 4 KB (including entries with stored
 *   blob refs) into `jsonZstd` with `json = ''` when compression saves at least 15%, otherwise
 *   stores plaintext JSON.
 */
export function encodeStoredEntry(
  entry: Record<string, unknown>,
  json: string,
  options?: EntryCodecOptions & { knownHasStoredBlob?: boolean },
): EncodedEntryColumns {
  if ((options?.format ?? 'legacy') !== 'zstd') {
    return {
      json: encodeLegacyEntryJson(entry, json, options?.knownHasStoredBlob),
      jsonZstd: null,
    }
  }
  if (!isCompressibleEntry(entry)) {
    return { json, jsonZstd: null }
  }
  const raw = Buffer.from(json, 'utf8')
  if (raw.byteLength < COMPRESS_ENTRY_MIN_CHARS) {
    return { json, jsonZstd: null }
  }
  const level = options?.zstdLevel ?? ENTRY_ZSTD_LEVEL
  const compressed = zstdCompressSync(raw, {
    params: { [zlibConstants.ZSTD_c_compressionLevel]: level },
  })
  if (compressed.byteLength <= raw.byteLength * ENTRY_COMPRESS_MAX_RATIO) {
    return {
      json: '',
      jsonZstd: new Uint8Array(compressed),
    }
  }
  return { json, jsonZstd: null }
}

/** Identifies which on-disk encoding a row uses, or null when malformed. */
export function detectStoredEntryFormat(
  json: SQLOutputValue | undefined,
  jsonZstd?: SQLOutputValue | Uint8Array | undefined,
): StoredEntryFormat | null {
  if (jsonZstd !== null && jsonZstd !== undefined) {
    return jsonZstd instanceof Uint8Array && jsonZstd.byteLength > 0 ? 'zstd' : null
  }
  if (typeof json !== 'string') return null
  return json.startsWith(ENTRY_GZIP_PREFIX) ? 'ktgz' : 'plain'
}

/** Decodes a legacy TEXT-only column (`KTGZ:` or plaintext JSON). */
export function decodeStoredEntryJson(value: SQLOutputValue | undefined): string | null {
  if (typeof value !== 'string') return null
  if (!value.startsWith(ENTRY_GZIP_PREFIX)) return value
  try {
    return gunzipSync(Buffer.from(value.slice(ENTRY_GZIP_PREFIX.length), 'base64')).toString('utf8')
  } catch {
    return null
  }
}

/**
 * Decodes an `entries` row across all three supported formats:
 * 1. `json_zstd` non-null BLOB -> zstd decompress to UTF-8 JSON string.
 * 2. `json` with `KTGZ:` prefix -> base64 decode + gunzip to UTF-8 JSON string.
 * 3. Plaintext UTF-8 JSON string.
 * Returns null if the row payload is corrupt or unreadable.
 */
export function decodeStoredEntryRow(
  json: SQLOutputValue | undefined,
  jsonZstd?: SQLOutputValue | Uint8Array | undefined,
): string | null {
  if (jsonZstd !== null && jsonZstd !== undefined) {
    if (!(jsonZstd instanceof Uint8Array) || jsonZstd.byteLength === 0) return null
    try {
      return zstdDecompressSync(jsonZstd).toString('utf8')
    } catch {
      return null
    }
  }
  return decodeStoredEntryJson(json)
}

/** Returns the stored payload size in bytes for either `json_zstd` or `json`. */
export function storedEntryByteLength(
  json: SQLOutputValue | undefined,
  jsonZstd?: SQLOutputValue | Uint8Array | undefined,
): number {
  if (jsonZstd instanceof Uint8Array && jsonZstd.byteLength > 0) return jsonZstd.byteLength
  return typeof json === 'string' ? Buffer.byteLength(json, 'utf8') : 0
}

/**
 * True when `text` contains no JSON string escape characters (`"`, `\`, or control chars < 0x20),
 * so SQLite `instr(entries.json, text) > 0` cannot miss a plaintext match.
 */
export function isJsonLiteralSafe(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x22 || code === 0x5c) return false
  }
  return true
}

/**
 * Evaluates whether a parsed `user`, `agent`, or `tool` entry authorizes `text`, mirroring the SQL
 * `mentions` query for rows compressed with `KTGZ:` or `json_zstd`.
 */
export function entryMentionsText(value: unknown, text: string): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  if (entry.kind === 'agent') {
    return typeof entry.markdown === 'string' && entry.markdown.includes(text)
  }
  if (entry.kind === 'user') {
    const content = Array.isArray(entry.content) ? entry.content : []
    for (const item of content) {
      if (
        typeof item === 'object' &&
        item !== null &&
        (item as { type?: unknown }).type === 'text' &&
        typeof (item as { text?: unknown }).text === 'string' &&
        (item as { text: string }).text.includes(text)
      ) {
        return true
      }
    }
    return false
  }
  if (entry.kind !== 'tool' || entry.toolKind === 'delete') return false
  const content = Array.isArray(entry.content) ? entry.content : []
  for (const item of content) {
    if (typeof item !== 'object' || item === null) continue
    const part = item as { type?: unknown; ref?: unknown }
    if (
      part.type === 'ref' &&
      typeof part.ref === 'object' &&
      part.ref !== null &&
      (part.ref as { kind?: unknown }).kind === 'image'
    ) {
      return false
    }
  }
  const locations = Array.isArray(entry.locations) ? entry.locations : []
  for (const loc of locations) {
    if (typeof loc === 'object' && loc !== null && (loc as { path?: unknown }).path === text) {
      return true
    }
  }
  for (const item of content) {
    if (
      typeof item === 'object' &&
      item !== null &&
      (item as { type?: unknown }).type === 'diff' &&
      (item as { path?: unknown }).path === text
    ) {
      return true
    }
  }
  return false
}

/** Schema v20 migration: nullable binary zstd column on `entries` plus `blob_refs` index table. */
export const STORAGE_V2_MIGRATION = `
  ALTER TABLE entries ADD COLUMN json_zstd BLOB;
  CREATE TABLE IF NOT EXISTS blob_refs (
    session_id TEXT NOT NULL REFERENCES threads (session_id) ON DELETE CASCADE,
    hash       TEXT NOT NULL,
    mime       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    PRIMARY KEY (session_id, hash)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS blob_refs_by_hash ON blob_refs (hash);
`

/** SQL statements on `entries` that guard `json_extract` / `json_each` against `json_zstd` rows. */
export const ENTRY_QUERY_SQL = {
  userMessages: `
    SELECT e.pos, e.entry_id, t.title, e.json_zstd,
      CASE WHEN e.json_zstd IS NULL THEN json_extract(e.json, '$.at') END AS at,
      CASE WHEN e.json_zstd IS NULL THEN json_extract(e.json, '$.steered') END AS steered,
      CASE WHEN e.json_zstd IS NOT NULL THEN NULL
        WHEN instr(e.json, '<kettu-bot-context>') > 0
        THEN (SELECT group_concat(json_extract(part.value, '$.text'), char(10))
          FROM json_each(e.json, '$.content') AS part
          WHERE json_extract(part.value, '$.type') = 'text')
        ELSE substr((SELECT group_concat(json_extract(part.value, '$.text'), char(10))
          FROM json_each(e.json, '$.content') AS part
          WHERE json_extract(part.value, '$.type') = 'text'), 1, ?)
      END AS text,
      CASE WHEN e.json_zstd IS NULL THEN (
        SELECT group_concat(COALESCE(
            json_extract(part.value, '$.ref.attachment.name'),
            json_extract(part.value, '$.ref.name')), ', ')
          FROM json_each(e.json, '$.content') AS part
          WHERE json_extract(part.value, '$.type') = 'ref'
      ) END AS names
    FROM entries e INDEXED BY entries_by_kind LEFT JOIN outline_titles t ON t.session_id = e.session_id AND t.pos = e.pos
    WHERE e.session_id = ? AND e.kind = 'user'
      AND (
        e.json_zstd IS NOT NULL
        OR (
          json_extract(e.json, '$.from') IS NULL
          AND json_extract(e.json, '$.approval') IS NULL
          AND json_extract(e.json, '$.kettu') IS NULL
        )
      )
    ORDER BY e.pos`,
  artifactWrites: `
    SELECT
      CASE WHEN json_zstd IS NULL THEN json_extract(json, '$.artifactId') END AS id,
      CASE WHEN json_zstd IS NULL THEN json_extract(json, '$.title') END AS title,
      CASE WHEN json_zstd IS NULL THEN json_extract(json, '$.action') END AS action,
      json_zstd
    FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'artifact' ORDER BY pos DESC`,
  linkingReplies: `
    SELECT
      CASE
        WHEN json_zstd IS NOT NULL OR substr(json, 1, 5) = 'KTGZ:' THEN NULL
        ELSE json_extract(json, '$.markdown')
      END AS markdown,
      CASE
        WHEN json_zstd IS NULL AND substr(json, 1, 5) = 'KTGZ:' THEN json
        ELSE NULL
      END AS compressed,
      json_zstd
    FROM entries INDEXED BY entries_by_kind
    WHERE session_id = ? AND kind = 'agent'
      AND (json_zstd IS NOT NULL OR substr(json, 1, 5) = 'KTGZ:' OR instr(json, 'github.com/') > 0)
    ORDER BY pos DESC`,
  lastReply: `
    SELECT
      CASE
        WHEN json_zstd IS NOT NULL OR substr(json, 1, 5) = 'KTGZ:' THEN NULL
        ELSE substr(json_extract(json, '$.markdown'), 1, ?)
      END AS markdown,
      CASE
        WHEN json_zstd IS NULL AND substr(json, 1, 5) = 'KTGZ:' THEN json
        ELSE NULL
      END AS compressed,
      json_zstd
    FROM entries INDEXED BY entries_by_kind
    WHERE session_id = ? AND kind = 'agent'
      AND (
        json_zstd IS NOT NULL
        OR substr(json, 1, 5) = 'KTGZ:'
        OR trim(json_extract(json, '$.markdown'), char(9, 10, 13, 32)) <> ''
      )
    ORDER BY pos DESC`,
  lastTurnMs: `
    SELECT
      CASE WHEN json_zstd IS NULL THEN json_extract(json, '$.durationMs') END AS ms,
      json_zstd
    FROM entries INDEXED BY entries_by_kind
    WHERE session_id = ? AND kind = 'turn_end' ORDER BY pos DESC LIMIT 1`,
  turnUsageCosts: `
    SELECT
      CASE WHEN json_zstd IS NULL THEN json_extract(json, '$.usage.costUsd') END AS cost_usd,
      CASE WHEN json_zstd IS NULL THEN json_extract(json, '$.usage.partialCost') END AS partial_cost,
      json_zstd
    FROM entries INDEXED BY entries_by_kind
    WHERE session_id = ? AND kind = 'turn_end'
      AND (json_zstd IS NOT NULL OR json_type(json, '$.usage') = 'object')`,
  mentionsFast: `SELECT 1 FROM entries WHERE session_id = ? AND entries.json_zstd IS NULL AND substr(entries.json, 1, 5) <> 'KTGZ:' AND instr(entries.json, ?) > 0 AND (
    (kind = 'agent' AND instr(json_extract(json, '$.markdown'), ?) > 0)
    OR (kind = 'user' AND EXISTS (
      SELECT 1 FROM json_each(entries.json, '$.content') AS part
      WHERE json_extract(part.value, '$.type') = 'text'
        AND instr(json_extract(part.value, '$.text'), ?) > 0
    ))
    OR (kind = 'tool'
      AND json_extract(entries.json, '$.toolKind') IS NOT 'delete'
      AND NOT EXISTS (
        SELECT 1 FROM json_each(entries.json, '$.content') AS part
        WHERE json_extract(part.value, '$.type') = 'ref'
          AND json_extract(part.value, '$.ref.kind') = 'image'
      )
      AND (
        EXISTS (
          SELECT 1 FROM json_each(entries.json, '$.locations') AS loc
          WHERE json_extract(loc.value, '$.path') = ?
        )
        OR EXISTS (
          SELECT 1 FROM json_each(entries.json, '$.content') AS part
          WHERE json_extract(part.value, '$.type') = 'diff'
            AND json_extract(part.value, '$.path') = ?
        )
      )
    )
  ) ORDER BY pos DESC LIMIT 1`,
  mentions: `SELECT 1 FROM entries WHERE session_id = ? AND entries.json_zstd IS NULL AND substr(entries.json, 1, 5) <> 'KTGZ:' AND (
    (kind = 'agent' AND instr(json_extract(json, '$.markdown'), ?) > 0)
    OR (kind = 'user' AND EXISTS (
      SELECT 1 FROM json_each(entries.json, '$.content') AS part
      WHERE json_extract(part.value, '$.type') = 'text'
        AND instr(json_extract(part.value, '$.text'), ?) > 0
    ))
    OR (kind = 'tool'
      AND json_extract(entries.json, '$.toolKind') IS NOT 'delete'
      AND NOT EXISTS (
        SELECT 1 FROM json_each(entries.json, '$.content') AS part
        WHERE json_extract(part.value, '$.type') = 'ref'
          AND json_extract(part.value, '$.ref.kind') = 'image'
      )
      AND (
        EXISTS (
          SELECT 1 FROM json_each(entries.json, '$.locations') AS loc
          WHERE json_extract(loc.value, '$.path') = ?
        )
        OR EXISTS (
          SELECT 1 FROM json_each(entries.json, '$.content') AS part
          WHERE json_extract(part.value, '$.type') = 'diff'
            AND json_extract(part.value, '$.path') = ?
        )
      )
    )
  ) ORDER BY pos DESC LIMIT 1`,
  compressedMentionCandidates: `
    SELECT json, json_zstd FROM entries
    WHERE session_id = ? AND kind IN ('user', 'agent', 'tool')
      AND (json_zstd IS NOT NULL OR substr(json, 1, 5) = 'KTGZ:')
    ORDER BY pos DESC`,
} as const

type SqlRow = Record<string, SQLOutputValue>

const optionalRowText = (value: SQLOutputValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value)

/** Extracts an outline row from a `userMessages` SQL row, supporting both plaintext and zstd. */
export function parseOutlineQueryRow(row: SqlRow): OutlineRow | null {
  const rawTitle = optionalRowText(row.title)
  const title = rawTitle === null ? null : titleWithoutAhead(rawTitle).trim() || null
  if (row.json_zstd !== null && row.json_zstd !== undefined) {
    const raw = decodeStoredEntryRow(undefined, row.json_zstd)
    if (!raw) return null
    let parsed: Record<string, unknown>
    try {
      const value: unknown = JSON.parse(raw)
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
      parsed = value as Record<string, unknown>
    } catch {
      return null
    }
    if (parsed.from != null || parsed.approval != null || parsed.kettu != null) return null
    const content = Array.isArray(parsed.content) ? parsed.content : []
    const textParts: string[] = []
    const nameParts: string[] = []
    for (const part of content) {
      if (typeof part !== 'object' || part === null) continue
      const p = part as Record<string, unknown>
      if (p.type === 'text' && typeof p.text === 'string') textParts.push(p.text)
      else if (p.type === 'ref' && typeof p.ref === 'object' && p.ref !== null) {
        const ref = p.ref as Record<string, unknown>
        const att =
          typeof ref.attachment === 'object' && ref.attachment !== null
            ? (ref.attachment as Record<string, unknown>)
            : null
        const name =
          typeof att?.name === 'string' ? att.name : typeof ref.name === 'string' ? ref.name : null
        if (name !== null) nameParts.push(name)
      }
    }
    const text =
      textParts.length > 0 ? cutText(stripLegacyBotContext(textParts.join('\n')), OUTLINE_TEXT) : ''
    const at = typeof parsed.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : undefined
    const steered = parsed.steered === true
    return {
      pos: Number(row.pos),
      entryId: String(row.entry_id),
      text: text || nameParts.join(', '),
      title,
      ...(at !== undefined && { at }),
      ...(steered && { steered: true }),
    }
  }
  const rawText = optionalRowText(row.text)
  const text = rawText !== null ? cutText(stripLegacyBotContext(rawText), OUTLINE_TEXT) : ''
  const at = typeof row.at === 'number' && Number.isFinite(row.at) ? row.at : undefined
  const steered = row.steered === 1
  return {
    pos: Number(row.pos),
    entryId: String(row.entry_id),
    text: text || (optionalRowText(row.names) ?? ''),
    title,
    ...(at !== undefined && { at }),
    ...(steered && { steered: true }),
  }
}

/** Extracts an artifact write summary from an `artifactWrites` row (plaintext or zstd). */
export function parseArtifactWriteRow(
  row: SqlRow,
): { id: string; title: string; action: string | null } | null {
  if (row.json_zstd !== null && row.json_zstd !== undefined) {
    const raw = decodeStoredEntryRow(undefined, row.json_zstd)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as {
        artifactId?: unknown
        title?: unknown
        action?: unknown
      }
      if (typeof parsed.artifactId !== 'string' || parsed.artifactId === '') return null
      return {
        id: parsed.artifactId,
        title: typeof parsed.title === 'string' ? parsed.title : '',
        action: typeof parsed.action === 'string' ? parsed.action : null,
      }
    } catch {
      return null
    }
  }
  const id = optionalRowText(row.id)
  if (!id) return null
  return { id, title: optionalRowText(row.title) ?? '', action: optionalRowText(row.action) }
}

/** Extracts an agent entry's markdown from a query row in plaintext, KTGZ, or zstd form. */
export function replyMarkdownOfRow(row: SqlRow, rawFilter?: string): string | null {
  const hasZstd = row.json_zstd !== null && row.json_zstd !== undefined
  if (!hasZstd && (row.compressed === null || row.compressed === undefined)) {
    return optionalRowText(row.markdown)
  }
  const raw = decodeStoredEntryRow(row.compressed, row.json_zstd)
  if (!raw || (rawFilter !== undefined && !raw.includes(rawFilter))) return null
  try {
    const parsed = JSON.parse(raw) as { markdown?: unknown } | null
    return typeof parsed?.markdown === 'string' ? parsed.markdown : null
  } catch {
    return null
  }
}

/** Extracts `durationMs` from a `lastTurnMs` row (plaintext or zstd). */
export function parseLastTurnMsRow(row: SqlRow | undefined): number | null {
  if (!row) return null
  if (row.json_zstd !== null && row.json_zstd !== undefined) {
    const raw = decodeStoredEntryRow(undefined, row.json_zstd)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as { durationMs?: unknown }
      return typeof parsed.durationMs === 'number' ? parsed.durationMs : null
    } catch {
      return null
    }
  }
  return typeof row.ms === 'number' || typeof row.ms === 'bigint' ? Number(row.ms) : null
}

/** Extracts a `TurnCostSample` from a `turnUsageCosts` row (plaintext or zstd). */
export function parseTurnUsageCostRow(row: SqlRow): TurnCostSample | null {
  if (row.json_zstd !== null && row.json_zstd !== undefined) {
    const raw = decodeStoredEntryRow(undefined, row.json_zstd)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as {
        usage?: { costUsd?: unknown; partialCost?: unknown } | null
      }
      const usage = parsed?.usage
      if (!usage || typeof usage !== 'object') return null
      const rawCost = usage.costUsd
      const costUsd = typeof rawCost === 'number' ? rawCost : rawCost === null ? null : undefined
      if (costUsd === undefined) return null
      return { costUsd, partialCost: usage.partialCost === true }
    } catch {
      return null
    }
  }
  const rawCost = row.cost_usd
  const costUsd = typeof rawCost === 'number' ? rawCost : rawCost === null ? null : undefined
  if (costUsd === undefined) return null
  return { costUsd, partialCost: row.partial_cost === 1 }
}
