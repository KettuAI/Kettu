// Strictly read-only disk session readers for Cline and Cursor CLI/Agent local stores.

import type { Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { SQLOutputValue } from 'node:sqlite'
import type { Platform } from '@shared/platform'
import type { PreviewTurn } from '@shared/session-import'
import { getEnv } from '../find-command'
import { mapLimit } from '../map-limit'
import { normalizeLocalPath } from '../paths'
import {
  DEFAULT_HEAD_BYTES,
  DEFAULT_TAIL_BYTES,
  extractBlockText,
  headLines,
  isRecord,
  MAX_TITLE_CHARS,
  nonEmptyString,
  parseTimestampMs,
  PREVIEW_SLICE_BYTES,
  readBoundedHeadTail,
  readJsonBounded,
  readTextBounded,
  sanitizePreviewText,
  sanitizeSnippet,
  tailLines,
  toIsoTimestamp,
} from './bounded-io'
import { firstPromptText, takeNewestTurns, withOlderTurns, type NewestTurns } from './newest-turns'
import type {
  DiskListResult,
  DiskPreviewData,
  DiskReaderContext,
  DiskReplicaTurn,
  DiskSessionReader,
  DiskSessionRecord,
} from './reader-types'
import { isSessionPathSegment, realFileInside } from './session-path'
import { sqliteTables, withReadOnlySqlite } from './sqlite-readonly'

const FILE_CONCURRENCY = 8

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function cleanClineUserText(raw: string): string {
  return raw
    .replace(/<mode_notice>[\s\S]*?<\/mode_notice>/gi, ' ')
    .replace(/<file_content\s+path="[^"]*">[\s\S]*?<\/file_content>/gi, ' ')
    .replace(/<\/?user_input[^>]*>/gi, ' ')
    .trim()
}

function clineSessionsDirs(ctx: DiskReaderContext): string[] {
  const p = pathApi(ctx.platform)
  const dirs: string[] = []
  const explicitSessions = getEnv(ctx.env, 'CLINE_SESSION_DATA_DIR', ctx.platform)?.trim()
  if (explicitSessions) dirs.push(p.resolve(ctx.home, explicitSessions))
  const explicitData = getEnv(ctx.env, 'CLINE_DATA_DIR', ctx.platform)?.trim()
  const dataDir = explicitData ? p.resolve(ctx.home, explicitData) : p.join(ctx.configDir, 'data')
  dirs.push(p.join(dataDir, 'sessions'))
  dirs.push(p.join(dataDir, 'tasks'))
  return [...new Set(dirs)]
}

function extractClineTurns(messages: readonly unknown[]): {
  turns: DiskReplicaTurn[]
  model: string | null
  createdAtMs: number | null
  updatedAtMs: number | null
  cwd: string | null
} {
  const turns: DiskReplicaTurn[] = []
  let model: string | null = null
  let createdAtMs: number | null = null
  let updatedAtMs: number | null = null
  let cwd: string | null = null

  for (const item of messages) {
    if (!isRecord(item)) continue
    const ts =
      parseTimestampMs(item.ts) ??
      parseTimestampMs(item.timestamp) ??
      parseTimestampMs(item.createdAt)
    if (ts !== null) {
      if (createdAtMs === null || ts < createdAtMs) createdAtMs = ts
      if (updatedAtMs === null || ts > updatedAtMs) updatedAtMs = ts
    }
    const itemModel =
      nonEmptyString(item.model) ??
      nonEmptyString(item.modelId) ??
      (isRecord(item.metrics) ? nonEmptyString(item.metrics.model) : null)
    if (itemModel) model = itemModel
    const itemCwd = nonEmptyString(item.cwd) ?? nonEmptyString(item.workspace)
    if (itemCwd && !cwd) cwd = itemCwd

    const role = nonEmptyString(item.role)?.toLowerCase()
    if (role !== 'user' && role !== 'assistant') continue
    const rawText = extractBlockText(item.content ?? item.text)
    const text = role === 'user' ? cleanClineUserText(rawText) : rawText.trim()
    if (!text) continue
    turns.push({ role, text, ...(ts !== null ? { at: ts } : {}) })
  }

  return { turns, model, createdAtMs, updatedAtMs, cwd }
}

async function readClineSessionFolder(
  root: string,
  sessionDir: string,
  sessionId: string,
  platform: Platform,
): Promise<DiskSessionRecord | null> {
  const p = pathApi(platform)
  const metaCandidates = [
    p.join(sessionDir, 'metadata.json'),
    p.join(sessionDir, 'session.json'),
    p.join(sessionDir, 'task_metadata.json'),
  ]
  let cwd: string | null = null
  let title: string | null = null
  let model: string | null = null
  let createdAtMs: number | null = null
  let updatedAtMs: number | null = null

  for (const metaFile of metaCandidates) {
    const real = await realFileInside(root, metaFile, platform)
    const loaded = real ? await readJsonBounded(real) : null
    if (!loaded || !isRecord(loaded.data)) continue
    const meta = loaded.data
    cwd ??=
      nonEmptyString(meta.cwd) ??
      nonEmptyString(meta.workingDirectory) ??
      nonEmptyString(meta.workspace) ??
      nonEmptyString(meta.projectPath)
    title ??= nonEmptyString(meta.title) ?? nonEmptyString(meta.name) ?? nonEmptyString(meta.task)
    model ??= nonEmptyString(meta.model) ?? nonEmptyString(meta.modelId)
    createdAtMs ??=
      parseTimestampMs(meta.createdAt) ?? parseTimestampMs(meta.ts) ?? loaded.birthtimeMs
    updatedAtMs ??= parseTimestampMs(meta.updatedAt) ?? loaded.mtimeMs
  }

  const msgCandidates = [
    p.join(sessionDir, `${sessionId}.messages.json`),
    p.join(sessionDir, 'api_conversation_history.json'),
    p.join(sessionDir, 'messages.json'),
  ]
  let messageFile: string | null = null
  for (const candidate of msgCandidates) {
    try {
      const real = await realFileInside(root, candidate, platform)
      if (real && (await stat(real)).isFile()) {
        messageFile = candidate
        break
      }
    } catch {
      // Try next candidate.
    }
  }

  let firstPrompt: string | null = null
  let messageCount: number | null = null
  if (messageFile) {
    const loaded = await readJsonBounded(messageFile)
    if (loaded) {
      const list = Array.isArray(loaded.data)
        ? loaded.data
        : isRecord(loaded.data) && Array.isArray(loaded.data.messages)
          ? loaded.data.messages
          : []
      const parsed = extractClineTurns(list)
      const firstUser = parsed.turns.find((t) => t.role === 'user')
      firstPrompt = sanitizeSnippet(firstUser?.text)
      messageCount = parsed.turns.length
      model ??= parsed.model
      cwd ??= parsed.cwd
      createdAtMs ??= parsed.createdAtMs ?? loaded.birthtimeMs
      updatedAtMs = Math.max(updatedAtMs ?? 0, parsed.updatedAtMs ?? loaded.mtimeMs) || null
    }
  } else if (!cwd && !title && updatedAtMs === null) {
    return null
  }

  const normalizedCwd = cwd ? normalizeLocalPath(cwd, platform) : null
  return {
    nativeSessionId: sessionId,
    title: sanitizeSnippet(title ?? firstPrompt, MAX_TITLE_CHARS),
    firstPrompt,
    createdAtMs,
    updatedAtMs: updatedAtMs ?? createdAtMs,
    model,
    messageCount,
    cwd: normalizedCwd,
    preferredTier: 'native',
    ...(messageFile ? { sourceFile: messageFile } : {}),
  }
}

export const clineDiskReader: DiskSessionReader = {
  harnessId: 'cline',

  async list(ctx: DiskReaderContext): Promise<DiskListResult> {
    const p = pathApi(ctx.platform)
    const folders: { root: string; dir: string; id: string }[] = []
    for (const root of clineSessionsDirs(ctx)) {
      let entries: Dirent[]
      try {
        entries = await readdir(root, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        folders.push({ root, dir: p.join(root, entry.name), id: entry.name })
      }
    }
    const records = await mapLimit(folders, FILE_CONCURRENCY, ({ root, dir, id }) =>
      readClineSessionFolder(root, dir, id, ctx.platform),
    )
    return {
      sessions: records.filter((item): item is DiskSessionRecord => item !== null),
    }
  },

  async preview(
    ctx: DiskReaderContext,
    nativeSessionId: string,
    hintFile?: string,
  ): Promise<DiskPreviewData | null> {
    const turns = await this.extractTurns!(ctx, nativeSessionId, hintFile)
    const listed = await this.list(ctx)
    const meta = listed.sessions.find((s) => s.nativeSessionId === nativeSessionId)
    if (!meta && turns.length === 0) return null
    const firstUser = turns.find((t) => t.role === 'user')
    const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant')
    const recentTurns: PreviewTurn[] = turns.slice(-6).map((t) => ({
      role: t.role,
      text: sanitizePreviewText(t.text) ?? '',
      at: toIsoTimestamp(t.at),
    }))
    return {
      title: meta?.title ?? sanitizeSnippet(firstUser?.text, MAX_TITLE_CHARS),
      firstPrompt: sanitizePreviewText(firstUser?.text ?? meta?.firstPrompt),
      latestReply: sanitizePreviewText(lastAssistant?.text),
      recentTurns,
      turnCount: turns.filter((t) => t.role === 'user').length || null,
      messageCount: turns.length || meta?.messageCount || null,
      model: meta?.model ?? null,
      createdAtMs: meta?.createdAtMs ?? null,
      updatedAtMs: meta?.updatedAtMs ?? null,
      cwd: meta?.cwd ?? null,
    }
  },

  async extractTurns(
    ctx: DiskReaderContext,
    nativeSessionId: string,
    hintFile?: string,
  ): Promise<DiskReplicaTurn[]> {
    if (!isSessionPathSegment(nativeSessionId)) return []
    const p = pathApi(ctx.platform)
    const roots = clineSessionsDirs(ctx)
    const candidates: { root: string; file: string }[] = []
    if (hintFile) candidates.push(...roots.map((root) => ({ root, file: hintFile })))
    for (const root of roots) {
      const dir = p.join(root, nativeSessionId)
      for (const name of [
        `${nativeSessionId}.messages.json`,
        'api_conversation_history.json',
        'messages.json',
      ]) {
        candidates.push({ root, file: p.join(dir, name) })
      }
    }
    for (const { root, file } of candidates) {
      const real = await realFileInside(root, file, ctx.platform)
      const loaded = real ? await readJsonBounded(real) : null
      if (!loaded) continue
      const list = Array.isArray(loaded.data)
        ? loaded.data
        : isRecord(loaded.data) && Array.isArray(loaded.data.messages)
          ? loaded.data.messages
          : []
      if (list.length > 0) return extractClineTurns(list).turns
    }
    return []
  },
}

// --- Cursor CLI / Agent local store reader ---

function decodeCursorMetaValue(raw: SQLOutputValue | undefined): Record<string, unknown> | null {
  let text: string | null = null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('{')) {
      text = trimmed
    } else if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
      text = Buffer.from(trimmed, 'hex').toString('utf8')
    }
  } else if (raw instanceof Uint8Array) {
    text = Buffer.from(raw).toString('utf8')
  }
  if (!text) return null
  try {
    const parsed = JSON.parse(text) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseCursorBlobTurn(raw: SQLOutputValue | undefined): DiskReplicaTurn | null {
  let text: string | null = null
  if (typeof raw === 'string') text = raw.trim()
  else if (raw instanceof Uint8Array) text = Buffer.from(raw).toString('utf8').trim()
  if (!text || !text.startsWith('{')) return null
  try {
    const parsed = JSON.parse(text) as unknown
    if (!isRecord(parsed)) return null
    const role = nonEmptyString(parsed.role)?.toLowerCase()
    if (role !== 'user' && role !== 'assistant') return null
    const body = extractBlockText(parsed.content ?? parsed.text)
    if (!body) return null
    const at = parseTimestampMs(parsed.createdAt ?? parsed.timestamp) ?? undefined
    return { role, text: body, ...(at !== undefined ? { at } : {}) }
  } catch {
    return null
  }
}

/** Reads a `store.db` in the order its blobs were written, the only order they have. */
async function readCursorStoreTurns(file: string, platform: Platform): Promise<NewestTurns> {
  const none: NewestTurns = { turns: [], firstPrompt: null }
  const res = await withReadOnlySqlite(
    file,
    (db) => {
      if (!sqliteTables(db).has('blobs')) return none
      const rows = (order: 'ASC' | 'DESC') =>
        db.prepare(`SELECT data FROM blobs ORDER BY rowid ${order}`).iterate()
      const toTurn = (row: Record<string, SQLOutputValue>) => parseCursorBlobTurn(row.data)
      const turns = takeNewestTurns(rows('DESC'), toTurn)
      const firstPrompt = turns[0]?.olderOmitted ? firstPromptText(rows('ASC'), toTurn) : null
      return { turns, firstPrompt }
    },
    { platform },
  )
  return res.value ?? none
}

async function readCursorStoreDb(
  storeDb: string,
  fallbackSessionId: string,
  platform: Platform,
): Promise<DiskSessionRecord | null> {
  let fileInfo
  try {
    fileInfo = await stat(storeDb)
    if (!fileInfo.isFile()) return null
  } catch {
    return null
  }

  const res = await withReadOnlySqlite(
    storeDb,
    (db) => {
      const tables = sqliteTables(db)
      let meta: Record<string, unknown> | null = null
      if (tables.has('meta')) {
        try {
          const rows = db.prepare('SELECT key, value FROM meta LIMIT 32').all() as {
            key?: SQLOutputValue
            value?: SQLOutputValue
          }[]
          for (const row of rows) {
            const decoded = decodeCursorMetaValue(row.value)
            if (decoded) {
              meta = meta !== null ? Object.assign({}, meta, decoded) : decoded
            }
          }
        } catch {
          // Ignore unexpected meta schema.
        }
      }
      let blobCount: number | null = null
      let firstPrompt: string | null = null
      if (tables.has('blobs')) {
        try {
          const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM blobs').get() as
            { cnt?: SQLOutputValue } | undefined
          if (typeof countRow?.cnt === 'number') blobCount = countRow.cnt
          else if (typeof countRow?.cnt === 'bigint') blobCount = Number(countRow.cnt)
          const headRows = db.prepare('SELECT data FROM blobs LIMIT 16').all() as {
            data?: SQLOutputValue
          }[]
          for (const row of headRows) {
            const turn = parseCursorBlobTurn(row.data)
            if (turn?.role === 'user') {
              firstPrompt = sanitizeSnippet(turn.text)
              break
            }
          }
        } catch {
          // Ignore unexpected blobs schema.
        }
      }
      return { meta, blobCount, firstPrompt }
    },
    { platform },
  )

  const data = res.value
  const meta = data?.meta ?? null
  const sessionId =
    nonEmptyString(meta?.agentId) ??
    nonEmptyString(meta?.sessionId) ??
    nonEmptyString(meta?.id) ??
    fallbackSessionId
  const rawCwd =
    nonEmptyString(meta?.cwd) ??
    nonEmptyString(meta?.workspacePath) ??
    nonEmptyString(meta?.workspace) ??
    nonEmptyString(meta?.projectPath)
  const title = sanitizeSnippet(
    nonEmptyString(meta?.name) ?? nonEmptyString(meta?.title) ?? data?.firstPrompt,
    MAX_TITLE_CHARS,
  )
  const model =
    nonEmptyString(meta?.lastUsedModel) ??
    nonEmptyString(meta?.model) ??
    nonEmptyString(meta?.modelId)
  const createdAtMs =
    parseTimestampMs(meta?.createdAt) ??
    (fileInfo.birthtimeMs > 0 ? fileInfo.birthtimeMs : fileInfo.mtimeMs)
  const updatedAtMs = parseTimestampMs(meta?.updatedAt) ?? fileInfo.mtimeMs

  return {
    nativeSessionId: sessionId,
    title,
    firstPrompt: data?.firstPrompt ?? null,
    createdAtMs,
    updatedAtMs,
    model,
    messageCount: data?.blobCount ?? null,
    cwd: rawCwd ? normalizeLocalPath(rawCwd, platform) : null,
    preferredTier: 'native',
    sourceFile: storeDb,
  }
}

async function readCursorTranscriptJsonl(
  file: string,
  platform: Platform,
): Promise<DiskSessionRecord | null> {
  const slice = await readBoundedHeadTail(file, DEFAULT_HEAD_BYTES, DEFAULT_TAIL_BYTES)
  if (!slice) return null
  const stem = pathApi(platform).basename(file, '.jsonl')
  let sessionId = stem
  let cwd: string | null = null
  let title: string | null = null
  let firstPrompt: string | null = null
  let model: string | null = null
  let createdAtMs: number | null = null
  let updatedAtMs: number | null = null
  let messageCount = 0

  for (const line of headLines(slice)) {
    try {
      const rec = JSON.parse(line) as unknown
      if (!isRecord(rec)) continue
      sessionId = nonEmptyString(rec.sessionId) ?? nonEmptyString(rec.chatId) ?? sessionId
      cwd ??= nonEmptyString(rec.cwd) ?? nonEmptyString(rec.workspace)
      title ??= nonEmptyString(rec.title) ?? nonEmptyString(rec.name)
      model ??= nonEmptyString(rec.model)
      const ts = parseTimestampMs(rec.timestamp ?? rec.createdAt)
      if (ts !== null && createdAtMs === null) createdAtMs = ts
      const role = nonEmptyString(rec.role)?.toLowerCase()
      if (role === 'user' || role === 'assistant') {
        messageCount++
        if (role === 'user' && !firstPrompt) {
          const text = extractBlockText(
            rec.message && isRecord(rec.message) ? rec.message.content : (rec.content ?? rec.text),
          )
          firstPrompt = sanitizeSnippet(text)
        }
      }
    } catch {
      continue
    }
  }

  for (const line of tailLines(slice)) {
    try {
      const rec = JSON.parse(line) as unknown
      if (!isRecord(rec)) continue
      const ts = parseTimestampMs(rec.timestamp ?? rec.updatedAt ?? rec.createdAt)
      if (ts !== null) updatedAtMs = Math.max(updatedAtMs ?? 0, ts)
      const m = nonEmptyString(rec.model)
      if (m) model = m
    } catch {
      continue
    }
  }

  return {
    nativeSessionId: sessionId,
    title: sanitizeSnippet(title ?? firstPrompt, MAX_TITLE_CHARS),
    firstPrompt,
    createdAtMs: createdAtMs ?? slice.birthtimeMs,
    updatedAtMs: updatedAtMs ?? slice.mtimeMs,
    model,
    messageCount: messageCount > 0 ? messageCount : null,
    cwd: cwd ? normalizeLocalPath(cwd, platform) : null,
    preferredTier: 'native',
    sourceFile: file,
  }
}

async function discoverCursorSources(
  configDir: string,
  platform: Platform,
): Promise<{ kind: 'db' | 'jsonl'; file: string; fallbackId: string }[]> {
  const p = pathApi(platform)
  const sources: { kind: 'db' | 'jsonl'; file: string; fallbackId: string }[] = []

  // 1. `<configDir>/chats/<workspaceHash>/<sessionId>/store.db`
  const chatsDir = p.join(configDir, 'chats')
  try {
    const workspaces = await readdir(chatsDir, { withFileTypes: true })
    for (const ws of workspaces) {
      if (!ws.isDirectory() && !ws.isSymbolicLink()) continue
      const wsDir = p.join(chatsDir, ws.name)
      let sessions: Dirent[]
      try {
        sessions = await readdir(wsDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const sess of sessions) {
        if (!sess.isDirectory() && !sess.isSymbolicLink()) continue
        const dbFile = p.join(wsDir, sess.name, 'store.db')
        sources.push({ kind: 'db', file: dbFile, fallbackId: sess.name })
      }
    }
  } catch {
    // chats folder missing
  }

  // 2. `<configDir>/projects/<projectSlug>/agent-transcripts/*.jsonl`
  const projectsDir = p.join(configDir, 'projects')
  try {
    const projects = await readdir(projectsDir, { withFileTypes: true })
    for (const proj of projects) {
      if (!proj.isDirectory() && !proj.isSymbolicLink()) continue
      const transcriptsDir = p.join(projectsDir, proj.name, 'agent-transcripts')
      let files: Dirent[]
      try {
        files = await readdir(transcriptsDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of files) {
        if (entry.isDirectory() || !entry.name.endsWith('.jsonl')) continue
        sources.push({
          kind: 'jsonl',
          file: p.join(transcriptsDir, entry.name),
          fallbackId: entry.name.slice(0, -6),
        })
      }
    }
  } catch {
    // projects folder missing
  }

  return sources
}

export const cursorDiskReader: DiskSessionReader = {
  harnessId: 'cursor',

  async list(ctx: DiskReaderContext): Promise<DiskListResult> {
    const sources = await discoverCursorSources(ctx.configDir, ctx.platform)
    const records = await mapLimit(sources, FILE_CONCURRENCY, (src) =>
      src.kind === 'db'
        ? readCursorStoreDb(src.file, src.fallbackId, ctx.platform)
        : readCursorTranscriptJsonl(src.file, ctx.platform),
    )
    return {
      sessions: records.filter((item): item is DiskSessionRecord => item !== null),
    }
  },

  async preview(
    ctx: DiskReaderContext,
    nativeSessionId: string,
    hintFile?: string,
  ): Promise<DiskPreviewData | null> {
    const listed = await this.list(ctx)
    const meta = listed.sessions.find((s) => s.nativeSessionId === nativeSessionId)
    const file = hintFile ?? meta?.sourceFile
    if (!file) return null

    if (file.endsWith('.db')) {
      const read = await readCursorStoreTurns(file, ctx.platform)
      const { turns } = read
      const firstUser = turns.find((t) => t.role === 'user')
      const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant')
      const preview: DiskPreviewData = {
        title: meta?.title ?? sanitizeSnippet(firstUser?.text, MAX_TITLE_CHARS),
        firstPrompt: sanitizePreviewText(firstUser?.text ?? meta?.firstPrompt),
        latestReply: sanitizePreviewText(lastAssistant?.text),
        recentTurns: turns.slice(-6).map((t) => ({
          role: t.role,
          text: sanitizePreviewText(t.text) ?? '',
          at: toIsoTimestamp(t.at),
        })),
        turnCount: turns.filter((t) => t.role === 'user').length || null,
        messageCount: turns.length || meta?.messageCount || null,
        model: meta?.model ?? null,
        createdAtMs: meta?.createdAtMs ?? null,
        updatedAtMs: meta?.updatedAtMs ?? null,
        cwd: meta?.cwd ?? null,
      }
      return withOlderTurns(preview, read, meta?.messageCount)
    }

    const slice = await readBoundedHeadTail(file, PREVIEW_SLICE_BYTES, PREVIEW_SLICE_BYTES)
    if (!slice) return null
    const turns: DiskReplicaTurn[] = []
    const parseLines = (lines: readonly string[]): void => {
      for (const line of lines) {
        try {
          const rec = JSON.parse(line) as unknown
          if (!isRecord(rec)) continue
          const role = nonEmptyString(rec.role)?.toLowerCase()
          if (role !== 'user' && role !== 'assistant') continue
          const text = extractBlockText(
            rec.message && isRecord(rec.message) ? rec.message.content : (rec.content ?? rec.text),
          )
          if (!text) continue
          const at = parseTimestampMs(rec.timestamp ?? rec.createdAt) ?? undefined
          turns.push({ role, text, ...(at !== undefined ? { at } : {}) })
        } catch {
          continue
        }
      }
    }
    parseLines(headLines(slice))
    if (!slice.whole) parseLines(tailLines(slice))
    const firstUser = turns.find((t) => t.role === 'user')
    const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant')
    return {
      title: meta?.title ?? sanitizeSnippet(firstUser?.text, MAX_TITLE_CHARS),
      firstPrompt: sanitizePreviewText(firstUser?.text ?? meta?.firstPrompt),
      latestReply: sanitizePreviewText(lastAssistant?.text),
      recentTurns: turns.slice(-6).map((t) => ({
        role: t.role,
        text: sanitizePreviewText(t.text) ?? '',
        at: toIsoTimestamp(t.at),
      })),
      turnCount: turns.filter((t) => t.role === 'user').length || null,
      messageCount: turns.length || meta?.messageCount || null,
      model: meta?.model ?? null,
      createdAtMs: meta?.createdAtMs ?? null,
      updatedAtMs: meta?.updatedAtMs ?? null,
      cwd: meta?.cwd ?? null,
    }
  },

  async extractTurns(
    ctx: DiskReaderContext,
    nativeSessionId: string,
    hintFile?: string,
  ): Promise<DiskReplicaTurn[]> {
    let file = hintFile
    if (!file) {
      const listed = await this.list(ctx)
      file = listed.sessions.find((s) => s.nativeSessionId === nativeSessionId)?.sourceFile
    }
    if (!file) return []
    if (file.endsWith('.db')) {
      return (await readCursorStoreTurns(file, ctx.platform)).turns
    }
    const content = await readTextBounded(file)
    if (!content) return []
    const out: DiskReplicaTurn[] = []
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const rec = JSON.parse(line) as unknown
        if (!isRecord(rec)) continue
        const role = nonEmptyString(rec.role)?.toLowerCase()
        if (role !== 'user' && role !== 'assistant') continue
        const text = extractBlockText(
          rec.message && isRecord(rec.message) ? rec.message.content : (rec.content ?? rec.text),
        )
        if (!text) continue
        const at = parseTimestampMs(rec.timestamp ?? rec.createdAt) ?? undefined
        out.push({ role, text, ...(at !== undefined ? { at } : {}) })
      } catch {
        continue
      }
    }
    return out
  },
}
