// Strictly read-only disk session readers for the remaining local CLI harnesses:
// Gemini CLI, GitHub Copilot CLI, CodeBuddy CLI, DeepSeek Harness (dsh), Kimi Code,
// MiniMax Code, Grok CLI, Qoder, and Qoder CN.

import type { Dirent } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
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
import type {
  DiskListResult,
  DiskPreviewData,
  DiskReaderContext,
  DiskReplicaTurn,
  DiskSessionReader,
  DiskSessionRecord,
} from './reader-types'
import { isSessionPathSegment, realFileInside } from './session-path'
import { sqliteTableColumns, sqliteTables, sqlText, withReadOnlySqlite } from './sqlite-readonly'

const FILE_CONCURRENCY = 8

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function normalizeCwd(raw: string | null, platform: Platform): string | null {
  if (!raw) return null
  const normalized = normalizeLocalPath(raw.trim(), platform)
  return normalized.length > 0 ? normalized : null
}

function previewFromTurns(
  turns: readonly DiskReplicaTurn[],
  meta: Partial<DiskSessionRecord> | null,
): DiskPreviewData {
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
    messageCount: turns.length > 0 ? turns.length : (meta?.messageCount ?? null),
    model: meta?.model ?? null,
    createdAtMs: meta?.createdAtMs ?? null,
    updatedAtMs: meta?.updatedAtMs ?? null,
    cwd: meta?.cwd ?? null,
  }
}

// Generic JSONL turn extractor shared by Anthropic/OpenAI/ACP-shaped JSONL logs (CodeBuddy, Qoder, DeepSeek, Kimi).
function parseGenericJsonlLine(line: string): {
  sessionId?: string
  cwd?: string
  title?: string
  model?: string
  role?: 'user' | 'assistant'
  text?: string
  at?: number
} | null {
  let rec: unknown
  try {
    rec = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(rec)) return null
  const at =
    parseTimestampMs(rec.timestamp ?? rec.createdAt ?? rec.created_at ?? rec.time) ?? undefined
  const sessionId = nonEmptyString(rec.sessionId) ?? nonEmptyString(rec.session_id) ?? undefined
  const cwd =
    nonEmptyString(rec.cwd) ??
    nonEmptyString(rec.workingDirectory) ??
    nonEmptyString(rec.workspace) ??
    nonEmptyString(rec.directory) ??
    undefined
  const title = nonEmptyString(rec.title) ?? nonEmptyString(rec.summary) ?? undefined
  const msg = isRecord(rec.message) ? rec.message : isRecord(rec.data) ? rec.data : null
  const model =
    nonEmptyString(rec.model) ??
    nonEmptyString(rec.modelId) ??
    nonEmptyString(msg?.model) ??
    undefined

  const roleRaw = (
    nonEmptyString(rec.role) ??
    nonEmptyString(msg?.role) ??
    nonEmptyString(rec.type)
  )?.toLowerCase()
  if (roleRaw === 'user' || roleRaw === 'human' || roleRaw === 'user/message') {
    const text = extractBlockText(msg?.content ?? rec.content ?? rec.text ?? rec.prompt).trim()
    return { sessionId, cwd, title, model, ...(text ? { role: 'user' as const, text } : {}), at }
  }
  if (
    roleRaw === 'assistant' ||
    roleRaw === 'model' ||
    roleRaw === 'gemini' ||
    roleRaw === 'assistant/message'
  ) {
    const text = extractBlockText(msg?.content ?? rec.content ?? rec.text ?? rec.response).trim()
    return {
      sessionId,
      cwd,
      title,
      model,
      ...(text ? { role: 'assistant' as const, text } : {}),
      at,
    }
  }
  return { sessionId, cwd, title, model, at }
}

async function scanGenericJsonlFile(
  file: string,
  fallbackId: string,
  fallbackCwd: string | null,
  platform: Platform,
): Promise<DiskSessionRecord | null> {
  const slice = await readBoundedHeadTail(file, DEFAULT_HEAD_BYTES, DEFAULT_TAIL_BYTES)
  if (!slice || slice.size === 0) return null
  let sessionId = fallbackId
  let cwd = fallbackCwd
  let title: string | null = null
  let firstPrompt: string | null = null
  let model: string | null = null
  let createdAtMs: number | null = null
  let updatedAtMs: number | null = null
  let msgs = 0

  for (const line of headLines(slice)) {
    const parsed = parseGenericJsonlLine(line)
    if (!parsed) continue
    if (parsed.sessionId) sessionId = parsed.sessionId
    if (parsed.cwd && !cwd) cwd = parsed.cwd
    if (parsed.title && !title) title = parsed.title
    if (parsed.model && !model) model = parsed.model
    if (parsed.at !== undefined && createdAtMs === null) createdAtMs = parsed.at
    if (parsed.role === 'user') {
      msgs++
      if (!firstPrompt && parsed.text) firstPrompt = sanitizeSnippet(parsed.text)
    } else if (parsed.role === 'assistant') {
      msgs++
    }
  }
  for (const line of slice.whole ? headLines(slice) : tailLines(slice)) {
    const parsed = parseGenericJsonlLine(line)
    if (!parsed) continue
    if (parsed.model) model = parsed.model
    if (parsed.title) title = parsed.title
    if (parsed.at !== undefined) updatedAtMs = Math.max(updatedAtMs ?? 0, parsed.at)
    if (!slice.whole && (parsed.role === 'user' || parsed.role === 'assistant')) msgs++
  }

  return {
    nativeSessionId: sessionId,
    title: sanitizeSnippet(title ?? firstPrompt, MAX_TITLE_CHARS),
    firstPrompt,
    createdAtMs: createdAtMs ?? slice.birthtimeMs,
    updatedAtMs: updatedAtMs ?? slice.mtimeMs,
    model,
    messageCount: msgs > 0 ? msgs : null,
    cwd: normalizeCwd(cwd, platform),
    preferredTier: 'native',
    sourceFile: file,
  }
}

async function previewGenericJsonlFile(
  file: string,
  platform: Platform,
  fallbackCwd?: string | null,
): Promise<DiskPreviewData | null> {
  const slice = await readBoundedHeadTail(file, PREVIEW_SLICE_BYTES, PREVIEW_SLICE_BYTES)
  if (!slice) return null
  const turns: DiskReplicaTurn[] = []
  let title: string | null = null
  let model: string | null = null
  let cwd: string | null = fallbackCwd ?? null
  let createdAtMs: number | null = null
  let updatedAtMs: number | null = null
  const ingest = (lines: readonly string[]): void => {
    for (const line of lines) {
      const parsed = parseGenericJsonlLine(line)
      if (!parsed) continue
      if (parsed.cwd && !cwd) cwd = normalizeCwd(parsed.cwd, platform)
      if (parsed.title) title = sanitizeSnippet(parsed.title, MAX_TITLE_CHARS)
      if (parsed.model) model = parsed.model
      if (parsed.at !== undefined) {
        if (createdAtMs === null) createdAtMs = parsed.at
        updatedAtMs = Math.max(updatedAtMs ?? 0, parsed.at)
      }
      if (parsed.role && parsed.text) {
        turns.push({
          role: parsed.role,
          text: parsed.text,
          ...(parsed.at !== undefined ? { at: parsed.at } : {}),
        })
      }
    }
  }
  ingest(headLines(slice))
  if (!slice.whole) ingest(tailLines(slice))
  return previewFromTurns(turns, {
    title,
    model,
    cwd,
    createdAtMs: createdAtMs ?? slice.birthtimeMs,
    updatedAtMs: updatedAtMs ?? slice.mtimeMs,
  })
}

async function extractGenericJsonlTurns(file: string): Promise<DiskReplicaTurn[]> {
  const content = await readTextBounded(file)
  if (!content) return []
  const turns: DiskReplicaTurn[] = []
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parsed = parseGenericJsonlLine(line)
    if (parsed?.role && parsed.text) {
      turns.push({
        role: parsed.role,
        text: parsed.text,
        ...(parsed.at !== undefined ? { at: parsed.at } : {}),
      })
    }
  }
  return turns
}

// ============================================================================
// 7. Gemini CLI (`<configDir>/tmp/<project>/chats/session-*.json(l)` + `.project_root`)
// ============================================================================

async function listGeminiFiles(
  configDir: string,
  platform: Platform,
): Promise<{ file: string; projectDir: string | null }[]> {
  const p = pathApi(platform)
  const tmpDir = p.join(configDir, 'tmp')
  let projects: Dirent[]
  try {
    projects = await readdir(tmpDir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: { file: string; projectDir: string | null }[] = []
  for (const proj of projects) {
    if (!proj.isDirectory() && !proj.isSymbolicLink()) continue
    const projDir = p.join(tmpDir, proj.name)
    let projectRoot: string | null = null
    try {
      const raw = (await readFile(p.join(projDir, '.project_root'), 'utf8')).trim()
      if (raw) projectRoot = raw
    } catch {
      // Optional .project_root
    }
    const chatsDir = p.join(projDir, 'chats')
    let entries: Dirent[]
    try {
      entries = await readdir(chatsDir, { withFileTypes: true })
    } catch {
      continue
    }
    const names = new Set(entries.map((e) => e.name))
    for (const entry of entries) {
      if (entry.isDirectory() || !entry.name.startsWith('session-')) continue
      if (entry.name.endsWith('.jsonl')) {
        out.push({ file: p.join(chatsDir, entry.name), projectDir: projectRoot })
      } else if (entry.name.endsWith('.json') && !names.has(`${entry.name.slice(0, -5)}.jsonl`)) {
        out.push({ file: p.join(chatsDir, entry.name), projectDir: projectRoot })
      }
    }
  }
  return out
}

export const geminiDiskReader: DiskSessionReader = {
  harnessId: 'gemini',

  async list(ctx: DiskReaderContext): Promise<DiskListResult> {
    const p = pathApi(ctx.platform)
    const items = await listGeminiFiles(ctx.configDir, ctx.platform)
    const records = await mapLimit(
      items,
      FILE_CONCURRENCY,
      async ({ file, projectDir }): Promise<DiskSessionRecord | null> => {
        const fallbackId = p
          .basename(file)
          .replace(/^session-/, '')
          .replace(/\.jsonl?$/, '')
        if (file.endsWith('.jsonl')) {
          return scanGenericJsonlFile(file, fallbackId, projectDir, ctx.platform)
        }
        const loaded = await readJsonBounded(file)
        if (!loaded || !isRecord(loaded.data)) return null
        const obj = loaded.data
        const sessionId = nonEmptyString(obj.sessionId) ?? fallbackId
        const msgs = Array.isArray(obj.messages) ? obj.messages : []
        let firstPrompt: string | null = null
        let model: string | null = null
        for (const m of msgs) {
          if (!isRecord(m)) continue
          const type = nonEmptyString(m.type)?.toLowerCase()
          if (type === 'user' && !firstPrompt) {
            firstPrompt = sanitizeSnippet(extractBlockText(m.content))
          }
          const mModel = nonEmptyString(m.model)
          if (mModel) model = mModel
        }
        return {
          nativeSessionId: sessionId,
          title: sanitizeSnippet(nonEmptyString(obj.title) ?? firstPrompt, MAX_TITLE_CHARS),
          firstPrompt,
          createdAtMs: parseTimestampMs(obj.startTime) ?? loaded.birthtimeMs,
          updatedAtMs: parseTimestampMs(obj.lastUpdated) ?? loaded.mtimeMs,
          model,
          messageCount: msgs.length,
          cwd: normalizeCwd(projectDir, ctx.platform),
          preferredTier: 'native',
          sourceFile: file,
        }
      },
    )
    return { sessions: records.filter((item): item is DiskSessionRecord => item !== null) }
  },

  async preview(ctx, nativeSessionId, hintFile): Promise<DiskPreviewData | null> {
    const listed = await this.list(ctx)
    const meta = listed.sessions.find((s) => s.nativeSessionId === nativeSessionId)
    const file = hintFile ?? meta?.sourceFile
    if (!file) return null
    if (file.endsWith('.jsonl')) {
      return previewGenericJsonlFile(file, ctx.platform, meta?.cwd)
    }
    const turns = await this.extractTurns!(ctx, nativeSessionId, file)
    return previewFromTurns(turns, meta ?? null)
  },

  async extractTurns(ctx, nativeSessionId, hintFile): Promise<DiskReplicaTurn[]> {
    let file = hintFile
    if (!file) {
      const listed = await this.list(ctx)
      file = listed.sessions.find((s) => s.nativeSessionId === nativeSessionId)?.sourceFile
    }
    if (!file) return []
    if (file.endsWith('.jsonl')) return extractGenericJsonlTurns(file)
    const loaded = await readJsonBounded(file)
    if (!loaded || !isRecord(loaded.data) || !Array.isArray(loaded.data.messages)) return []
    const turns: DiskReplicaTurn[] = []
    for (const m of loaded.data.messages) {
      if (!isRecord(m)) continue
      const type = nonEmptyString(m.type)?.toLowerCase()
      const role =
        type === 'user' ? 'user' : type === 'gemini' || type === 'assistant' ? 'assistant' : null
      if (!role) continue
      const text = extractBlockText(m.content).trim()
      if (!text) continue
      const at = parseTimestampMs(m.timestamp) ?? undefined
      turns.push({ role, text, ...(at !== undefined ? { at } : {}) })
    }
    return turns
  },
}

// ============================================================================
// 8. GitHub Copilot CLI (`<configDir>/session-state/*/events.jsonl`)
// ============================================================================

function copilotStateDir(configDir: string, platform: Platform): string {
  return pathApi(platform).join(configDir, 'session-state')
}

/** The events file of a session, or null when the id or the file leads out of `session-state`. */
async function copilotEventsFile(
  ctx: DiskReaderContext,
  sessionId: string,
  hintFile?: string,
): Promise<string | null> {
  if (!isSessionPathSegment(sessionId)) return null
  const stateDir = copilotStateDir(ctx.configDir, ctx.platform)
  const file = hintFile ?? pathApi(ctx.platform).join(stateDir, sessionId, 'events.jsonl')
  return realFileInside(stateDir, file, ctx.platform)
}

async function listCopilotFiles(
  configDir: string,
  platform: Platform,
): Promise<{ sessionId: string; file: string }[]> {
  const p = pathApi(platform)
  const stateDir = copilotStateDir(configDir, platform)
  let entries: Dirent[]
  try {
    entries = await readdir(stateDir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: { sessionId: string; file: string }[] = []
  for (const entry of entries) {
    if (entry.name === '.session-operation-locks') continue
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const eventsFile = p.join(stateDir, entry.name, 'events.jsonl')
    try {
      const real = await realFileInside(stateDir, eventsFile, platform)
      if (real && (await stat(real)).isFile()) {
        out.push({ sessionId: entry.name, file: eventsFile })
      }
    } catch {
      continue
    }
  }
  return out
}

function parseCopilotEventLine(line: string): {
  cwd?: string
  model?: string
  role?: 'user' | 'assistant'
  text?: string
  at?: number
} | null {
  let rec: unknown
  try {
    rec = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(rec)) return null
  const type = nonEmptyString(rec.type)
  const data = isRecord(rec.data) ? rec.data : null
  const at = parseTimestampMs(rec.timestamp) ?? undefined
  if (type === 'session.start' && data) {
    const context = isRecord(data.context) ? data.context : null
    return {
      cwd: nonEmptyString(context?.cwd) ?? nonEmptyString(data.cwd) ?? undefined,
      model: nonEmptyString(data.selectedModel) ?? undefined,
      at,
    }
  }
  if (type === 'user.message' && data) {
    const text = nonEmptyString(data.content) ?? extractBlockText(data.content)
    return { ...(text ? { role: 'user' as const, text } : {}), at }
  }
  if (type === 'assistant.message' && data) {
    const text = nonEmptyString(data.content) ?? extractBlockText(data.content)
    return { ...(text ? { role: 'assistant' as const, text } : {}), at }
  }
  if (type === 'session.usage_record' && data) {
    return { model: nonEmptyString(data.model) ?? undefined, at }
  }
  return { at }
}

export const copilotDiskReader: DiskSessionReader = {
  harnessId: 'copilot',

  async list(ctx: DiskReaderContext): Promise<DiskListResult> {
    const items = await listCopilotFiles(ctx.configDir, ctx.platform)
    const records = await mapLimit(
      items,
      FILE_CONCURRENCY,
      async ({ sessionId, file }): Promise<DiskSessionRecord | null> => {
        const slice = await readBoundedHeadTail(file, DEFAULT_HEAD_BYTES, DEFAULT_TAIL_BYTES)
        if (!slice || slice.size === 0) return null
        let cwd: string | null = null
        let model: string | null = null
        let firstPrompt: string | null = null
        let createdAtMs: number | null = null
        let updatedAtMs: number | null = null
        let msgs = 0
        for (const line of headLines(slice)) {
          const parsed = parseCopilotEventLine(line)
          if (!parsed) continue
          if (parsed.cwd && !cwd) cwd = parsed.cwd
          if (parsed.model && !model) model = parsed.model
          if (parsed.at !== undefined && createdAtMs === null) createdAtMs = parsed.at
          if (parsed.role === 'user') {
            msgs++
            if (!firstPrompt && parsed.text) firstPrompt = sanitizeSnippet(parsed.text)
          } else if (parsed.role === 'assistant') {
            msgs++
          }
        }
        for (const line of slice.whole ? headLines(slice) : tailLines(slice)) {
          const parsed = parseCopilotEventLine(line)
          if (!parsed) continue
          if (parsed.model) model = parsed.model
          if (parsed.at !== undefined) updatedAtMs = Math.max(updatedAtMs ?? 0, parsed.at)
        }
        return {
          nativeSessionId: sessionId,
          title: sanitizeSnippet(firstPrompt, MAX_TITLE_CHARS),
          firstPrompt,
          createdAtMs: createdAtMs ?? slice.birthtimeMs,
          updatedAtMs: updatedAtMs ?? slice.mtimeMs,
          model,
          messageCount: msgs > 0 ? msgs : null,
          cwd: normalizeCwd(cwd, ctx.platform),
          preferredTier: 'native',
          sourceFile: file,
        }
      },
    )
    return { sessions: records.filter((item): item is DiskSessionRecord => item !== null) }
  },

  async preview(ctx, nativeSessionId, hintFile): Promise<DiskPreviewData | null> {
    const file = await copilotEventsFile(ctx, nativeSessionId, hintFile)
    if (!file) return null
    const slice = await readBoundedHeadTail(file, PREVIEW_SLICE_BYTES, PREVIEW_SLICE_BYTES)
    if (!slice) return null
    const turns: DiskReplicaTurn[] = []
    let cwd: string | null = null
    let model: string | null = null
    let createdAtMs: number | null = null
    let updatedAtMs: number | null = null
    const ingest = (lines: readonly string[]): void => {
      for (const line of lines) {
        const parsed = parseCopilotEventLine(line)
        if (!parsed) continue
        if (parsed.cwd && !cwd) cwd = normalizeCwd(parsed.cwd, ctx.platform)
        if (parsed.model) model = parsed.model
        if (parsed.at !== undefined) {
          if (createdAtMs === null) createdAtMs = parsed.at
          updatedAtMs = Math.max(updatedAtMs ?? 0, parsed.at)
        }
        if (parsed.role && parsed.text) {
          turns.push({
            role: parsed.role,
            text: parsed.text,
            ...(parsed.at !== undefined ? { at: parsed.at } : {}),
          })
        }
      }
    }
    ingest(headLines(slice))
    if (!slice.whole) ingest(tailLines(slice))
    return previewFromTurns(turns, {
      cwd,
      model,
      createdAtMs: createdAtMs ?? slice.birthtimeMs,
      updatedAtMs: updatedAtMs ?? slice.mtimeMs,
    })
  },

  async extractTurns(ctx, nativeSessionId, hintFile): Promise<DiskReplicaTurn[]> {
    const file = await copilotEventsFile(ctx, nativeSessionId, hintFile)
    if (!file) return []
    const content = await readTextBounded(file)
    if (!content) return []
    const turns: DiskReplicaTurn[] = []
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue
      const parsed = parseCopilotEventLine(line)
      if (parsed?.role && parsed.text) {
        turns.push({
          role: parsed.role,
          text: parsed.text,
          ...(parsed.at !== undefined ? { at: parsed.at } : {}),
        })
      }
    }
    return turns
  },
}

// ============================================================================
// 9, 10, 11. CodeBuddy / Qoder / Qoder CN (`<configDir>/projects/<project>/*.jsonl`)
// ============================================================================

function createProjectsJsonlReader(
  harnessId: 'codebuddy' | 'qoder' | 'qoder-cn',
): DiskSessionReader {
  const listFiles = async (configDir: string, platform: Platform): Promise<string[]> => {
    const p = pathApi(platform)
    const root = p.join(configDir, 'projects')
    let projects: Dirent[]
    try {
      projects = await readdir(root, { withFileTypes: true })
    } catch {
      return []
    }
    const files: string[] = []
    for (const proj of projects) {
      if (!proj.isDirectory() && !proj.isSymbolicLink()) continue
      const projDir = p.join(root, proj.name)
      let children: Dirent[]
      try {
        children = await readdir(projDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const child of children) {
        if (!child.isDirectory() && child.name.endsWith('.jsonl')) {
          files.push(p.join(projDir, child.name))
        }
      }
    }
    return files
  }

  return {
    harnessId,
    async list(ctx) {
      const p = pathApi(ctx.platform)
      const files = await listFiles(ctx.configDir, ctx.platform)
      const records = await mapLimit(files, FILE_CONCURRENCY, (file) =>
        scanGenericJsonlFile(file, p.basename(file, '.jsonl'), null, ctx.platform),
      )
      return { sessions: records.filter((item): item is DiskSessionRecord => item !== null) }
    },
    async preview(ctx, nativeSessionId, hintFile) {
      let file = hintFile
      if (!file) {
        const files = await listFiles(ctx.configDir, ctx.platform)
        file = files.find((f) => pathApi(ctx.platform).basename(f, '.jsonl') === nativeSessionId)
      }
      if (!file) return null
      return previewGenericJsonlFile(file, ctx.platform)
    },
    async extractTurns(ctx, nativeSessionId, hintFile) {
      let file = hintFile
      if (!file) {
        const files = await listFiles(ctx.configDir, ctx.platform)
        file = files.find((f) => pathApi(ctx.platform).basename(f, '.jsonl') === nativeSessionId)
      }
      if (!file) return []
      return extractGenericJsonlTurns(file)
    },
  }
}

export const codebuddyDiskReader = createProjectsJsonlReader('codebuddy')
export const qoderDiskReader = createProjectsJsonlReader('qoder')
export const qoderCnDiskReader = createProjectsJsonlReader('qoder-cn')

// ============================================================================
// 12. DeepSeek Harness (dsh) (`<configDir>/sessions/<workspace>/<session>/session.*.jsonl`)
// ============================================================================

async function listDeepseekFiles(
  configDir: string,
  platform: Platform,
): Promise<{ sessionId: string; file: string }[]> {
  const p = pathApi(platform)
  const root = p.join(configDir, 'sessions')
  let workspaces: Dirent[]
  try {
    workspaces = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const out: { sessionId: string; file: string }[] = []
  for (const ws of workspaces) {
    if (!ws.isDirectory() && !ws.isSymbolicLink()) continue
    const wsDir = p.join(root, ws.name)
    let sessions: Dirent[]
    try {
      sessions = await readdir(wsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sess of sessions) {
      if (!sess.isDirectory() && !sess.isSymbolicLink()) continue
      const sessDir = p.join(wsDir, sess.name)
      let files: Dirent[]
      try {
        files = await readdir(sessDir, { withFileTypes: true })
      } catch {
        continue
      }
      const jsonl = files.find(
        (f) => !f.isDirectory() && f.name.startsWith('session.') && f.name.endsWith('.jsonl'),
      )
      if (jsonl) out.push({ sessionId: sess.name, file: p.join(sessDir, jsonl.name) })
    }
  }
  return out
}

export const deepseekDiskReader: DiskSessionReader = {
  harnessId: 'deepseek',
  async list(ctx) {
    const items = await listDeepseekFiles(ctx.configDir, ctx.platform)
    const records = await mapLimit(items, FILE_CONCURRENCY, ({ sessionId, file }) =>
      scanGenericJsonlFile(file, sessionId, null, ctx.platform),
    )
    return { sessions: records.filter((item): item is DiskSessionRecord => item !== null) }
  },
  async preview(ctx, nativeSessionId, hintFile) {
    let file = hintFile
    if (!file) {
      const items = await listDeepseekFiles(ctx.configDir, ctx.platform)
      file = items.find((i) => i.sessionId === nativeSessionId)?.file
    }
    return file ? previewGenericJsonlFile(file, ctx.platform) : null
  },
  async extractTurns(ctx, nativeSessionId, hintFile) {
    let file = hintFile
    if (!file) {
      const items = await listDeepseekFiles(ctx.configDir, ctx.platform)
      file = items.find((i) => i.sessionId === nativeSessionId)?.file
    }
    return file ? extractGenericJsonlTurns(file) : []
  },
}

// ============================================================================
// 13. Kimi Code (`<configDir>/sessions/<workspace>/<session>/agents/*/wire.jsonl`)
// ============================================================================

async function listKimiSessions(
  ctx: DiskReaderContext,
): Promise<{ sessionId: string; file: string; project: string | null }[]> {
  const p = pathApi(ctx.platform)
  const roots = [p.join(ctx.configDir, 'sessions')]
  if (!getEnv(ctx.env, 'KIMI_CODE_HOME', ctx.platform)?.trim()) {
    const legacy = p.join(ctx.home, '.kimi', 'sessions')
    if (legacy !== roots[0]) roots.push(legacy)
  }
  const out: { sessionId: string; file: string; project: string | null }[] = []
  for (const root of roots) {
    let workspaces: Dirent[]
    try {
      workspaces = await readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ws of workspaces) {
      if (!ws.isDirectory() && !ws.isSymbolicLink()) continue
      const wsDir = p.join(root, ws.name)
      let sessions: Dirent[]
      try {
        sessions = await readdir(wsDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const sess of sessions) {
        if (!sess.isDirectory() && !sess.isSymbolicLink()) continue
        const sessDir = p.join(wsDir, sess.name)
        let project: string | null = null
        for (const metaName of ['session.json', 'meta.json']) {
          const meta = await readJsonBounded(p.join(sessDir, metaName))
          if (meta && isRecord(meta.data)) {
            project =
              nonEmptyString(meta.data.cwd) ??
              nonEmptyString(meta.data.workspace) ??
              nonEmptyString(meta.data.workDir) ??
              nonEmptyString(meta.data.projectPath)
            if (project) break
          }
        }
        const agentsDir = p.join(sessDir, 'agents')
        let agentEntries: Dirent[]
        try {
          agentEntries = await readdir(agentsDir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const ag of agentEntries) {
          if (!ag.isDirectory() && !ag.isSymbolicLink()) continue
          const wire = p.join(agentsDir, ag.name, 'wire.jsonl')
          try {
            if ((await stat(wire)).isFile()) {
              out.push({ sessionId: sess.name, file: wire, project })
              break
            }
          } catch {
            continue
          }
        }
      }
    }
  }
  return out
}

export const kimiDiskReader: DiskSessionReader = {
  harnessId: 'kimi',
  async list(ctx) {
    const items = await listKimiSessions(ctx)
    const records = await mapLimit(items, FILE_CONCURRENCY, ({ sessionId, file, project }) =>
      scanGenericJsonlFile(file, sessionId, project, ctx.platform),
    )
    return { sessions: records.filter((item): item is DiskSessionRecord => item !== null) }
  },
  async preview(ctx, nativeSessionId, hintFile) {
    const items = await listKimiSessions(ctx)
    const match = items.find((i) => i.sessionId === nativeSessionId)
    const file = hintFile ?? match?.file
    return file ? previewGenericJsonlFile(file, ctx.platform, match?.project) : null
  },
  async extractTurns(ctx, nativeSessionId, hintFile) {
    let file = hintFile
    if (!file) {
      const items = await listKimiSessions(ctx)
      file = items.find((i) => i.sessionId === nativeSessionId)?.file
    }
    return file ? extractGenericJsonlTurns(file) : []
  },
}

// ============================================================================
// 14. MiniMax Code (`<configDir>/v2/sqlite/runtime-state.sqlite`, read-only)
// ============================================================================

export const minimaxDiskReader: DiskSessionReader = {
  harnessId: 'minimax',

  async list(ctx: DiskReaderContext): Promise<DiskListResult> {
    const p = pathApi(ctx.platform)
    const dbFile = p.join(ctx.configDir, 'v2', 'sqlite', 'runtime-state.sqlite')
    const res = await withReadOnlySqlite(
      dbFile,
      (db) => {
        const tables = sqliteTables(db)
        if (!tables.has('local_runtime_sessions')) return [] as DiskSessionRecord[]
        const sCols = sqliteTableColumns(db, 'local_runtime_sessions')
        const idCol = sCols.get('session_id') ?? sCols.get('id')
        if (!idCol) return [] as DiskSessionRecord[]
        const dirCol = sCols.get('workspace_path') ?? sCols.get('cwd') ?? sCols.get('directory')
        const titleCol = sCols.get('title') ?? sCols.get('name') ?? sCols.get('summary')
        const modelCol = sCols.get('model') ?? sCols.get('model_id')
        const createdCol = sCols.get('created_at') ?? sCols.get('time_created')
        const updatedCol = sCols.get('updated_at') ?? sCols.get('time_updated')

        const rows = db
          .prepare(
            `SELECT ${idCol} AS id,
               ${dirCol ?? 'NULL'} AS cwd,
               ${titleCol ?? 'NULL'} AS title,
               ${modelCol ?? 'NULL'} AS model,
               ${createdCol ?? 'NULL'} AS created_at,
               ${updatedCol ?? 'NULL'} AS updated_at
             FROM local_runtime_sessions`,
          )
          .all() as Record<string, SQLOutputValue>[]
        const out: DiskSessionRecord[] = []
        for (const row of rows) {
          const id = sqlText(row.id)
          if (!id) continue
          const createdAtMs = parseTimestampMs(row.created_at)
          const updatedAtMs = parseTimestampMs(row.updated_at) ?? createdAtMs
          out.push({
            nativeSessionId: id,
            title: sanitizeSnippet(sqlText(row.title), MAX_TITLE_CHARS),
            firstPrompt: null,
            createdAtMs,
            updatedAtMs,
            model: sqlText(row.model),
            messageCount: null,
            cwd: normalizeCwd(sqlText(row.cwd), ctx.platform),
            preferredTier: 'native',
            sourceFile: dbFile,
          })
        }
        return out
      },
      { platform: ctx.platform },
    )
    return {
      sessions: res.value ?? [],
      ...(res.locked ? { warnings: ['MiniMax local database is currently locked.'] } : {}),
    }
  },
}

// ============================================================================
// 15. Grok CLI (`<configDir>/agent-host/sessions/*/` & `<configDir>/sessions/*/`)
// ============================================================================

export const grokDiskReader: DiskSessionReader = {
  harnessId: 'grok',

  async list(ctx: DiskReaderContext): Promise<DiskListResult> {
    const p = pathApi(ctx.platform)
    const roots = [
      p.join(ctx.configDir, 'agent-host', 'sessions'),
      p.join(ctx.configDir, 'sessions'),
    ]
    const sessionDirs: { dir: string; id: string }[] = []
    for (const root of roots) {
      let entries: Dirent[]
      try {
        entries = await readdir(root, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        sessionDirs.push({ dir: p.join(root, entry.name), id: entry.name })
      }
    }
    const records = await mapLimit(
      sessionDirs,
      FILE_CONCURRENCY,
      async ({ dir, id }): Promise<DiskSessionRecord | null> => {
        const meta = await readJsonBounded(p.join(dir, 'meta.json'))
        if (!meta || !isRecord(meta.data)) return null
        const obj = meta.data
        const sessionId = nonEmptyString(obj.sessionId) ?? nonEmptyString(obj.id) ?? id
        const workspaces = Array.isArray(obj.workspacePaths) ? obj.workspacePaths : []
        const rawCwd =
          (typeof workspaces[0] === 'string' ? workspaces[0] : null) ??
          nonEmptyString(obj.cwd) ??
          nonEmptyString(obj.workspace)
        const createdAtMs = parseTimestampMs(obj.createdAt ?? obj.startedAt) ?? meta.birthtimeMs
        const updatedAtMs = parseTimestampMs(obj.updatedAt ?? obj.lastActivityAt) ?? meta.mtimeMs
        const title = sanitizeSnippet(
          nonEmptyString(obj.title) ?? nonEmptyString(obj.name),
          MAX_TITLE_CHARS,
        )
        const model = nonEmptyString(obj.model)
        return {
          nativeSessionId: sessionId,
          title,
          firstPrompt: null,
          createdAtMs,
          updatedAtMs,
          model,
          messageCount: typeof obj.turnCount === 'number' ? Math.trunc(obj.turnCount) : null,
          cwd: normalizeCwd(rawCwd, ctx.platform),
          preferredTier: 'native',
          sourceFile: p.join(dir, 'meta.json'),
        }
      },
    )
    return { sessions: records.filter((item): item is DiskSessionRecord => item !== null) }
  },
}

export const OTHER_CLI_READERS: readonly DiskSessionReader[] = [
  geminiDiskReader,
  copilotDiskReader,
  codebuddyDiskReader,
  qoderDiskReader,
  qoderCnDiskReader,
  deepseekDiskReader,
  kimiDiskReader,
  minimaxDiskReader,
  grokDiskReader,
]
