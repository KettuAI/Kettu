// Which sent copies of attachments (attachments/sent/) the stored threads refer to. A copy is named
// by the SHA-256 of its bytes, and a message holds its link or its path, so the names are found in
// the stored JSON without parsing it. Only messages hold them, so only those are read.

import type { DatabaseSync } from 'node:sqlite'
import { decodeStoredEntryRow } from './entry-codec'

/** The sent copies a stretch of the sessions refers to; `after` starts the next, null at the end. */
export interface SentRefsPage {
  /** The names' SHA-256 part. */
  hashes: string[]
  sessionIds: string[]
  after: string | null
}

/** In every reference, whatever its separators or escapes, so the rest is passed over quickly. */
const FOLDER = 'attachments'
const SENT_COPY = /attachments(?:[\\/]|%2F|%5C)+sent(?:[\\/]|%2F|%5C)+([0-9a-f]{64})/gi

const PAGE_SESSIONS = 500
/** A page ends after this long, so the reads of an open session never wait for the whole scan. */
const PAGE_MS = 15

/** Adds the sent copies `text`, or JSON holding it, names. */
export function addSentHashes(text: string, into: Set<string>): void {
  if (!text.includes(FOLDER)) return
  for (const match of text.matchAll(SENT_COPY)) into.add(match[1]!.toLowerCase())
}

function messagesNaming(db: DatabaseSync): (sessionId: string, into: Set<string>) => void {
  const messages = db.prepare(`
    SELECT json, json_zstd FROM entries INDEXED BY entries_by_kind
      WHERE session_id = ? AND kind = 'user'
        AND (json_zstd IS NOT NULL OR instr(json, '${FOLDER}') > 0)
    UNION ALL
    SELECT json, NULL AS json_zstd FROM set_aside
      WHERE session_id = ? AND instr(json, '${FOLDER}') > 0`)
  return (sessionId, into) => {
    for (const row of messages.iterate(sessionId, sessionId)) {
      const raw = decodeStoredEntryRow(row.json, row.json_zstd)
      if (raw) addSentHashes(raw, into)
    }
  }
}

/** The sent copies these sessions refer to. */
export function sentRefsOf(db: DatabaseSync, sessionIds: readonly string[]): string[] {
  const hashes = new Set<string>()
  const add = messagesNaming(db)
  const view = db.prepare('SELECT session_json AS json FROM threads WHERE session_id = ?')
  for (const sessionId of sessionIds) {
    add(sessionId, hashes)
    addSentHashes(String(view.get(sessionId)?.json ?? ''), hashes)
  }
  return [...hashes]
}

/**
 * The sent copies the sessions after `after` refer to, and with the last of them those the workflow
 * tasks do, whose steps are given the path of a file the user added.
 */
export function sentRefsPage(
  db: DatabaseSync,
  after: string | null,
  pageMs = PAGE_MS,
): SentRefsPage {
  const until = performance.now() + pageMs
  const hashes = new Set<string>()
  const add = messagesNaming(db)
  const threads = db
    .prepare(
      `SELECT session_id, CASE WHEN instr(session_json, '${FOLDER}') > 0 THEN session_json END AS json
       FROM threads WHERE session_id > ? ORDER BY session_id LIMIT ?`,
    )
    .all(after ?? '', PAGE_SESSIONS)
  const sessionIds: string[] = []
  for (const row of threads) {
    const sessionId = String(row.session_id)
    add(sessionId, hashes)
    if (row.json !== null) addSentHashes(String(row.json), hashes)
    sessionIds.push(sessionId)
    if (performance.now() >= until) break
  }
  const last = sessionIds.length === threads.length && threads.length < PAGE_SESSIONS
  if (last) {
    const tasks = db.prepare(`SELECT json FROM workflow_tasks WHERE instr(json, '${FOLDER}') > 0`)
    for (const row of tasks.iterate()) addSentHashes(String(row.json), hashes)
  }
  return { hashes: [...hashes], sessionIds, after: last ? null : sessionIds.at(-1)! }
}
