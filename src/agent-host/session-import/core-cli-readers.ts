// Strictly read-only disk session readers for core high-volume local CLIs:
// Claude Code, Codex, OpenCode, Pi, Oh My Pi (OMP), and Antigravity.

import type { Dirent } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { SQLOutputValue } from 'node:sqlite'
import type { HarnessId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { PreviewTurn } from '@shared/session-import'
import { AGY_APP_DATA_DIRS } from '../acp/agy-store'
import { claudeEntrypoint } from '../claude/entrypoint'
import { isContextualUserText } from '../codex/context-usage'
import { HostError } from '../errors'
import { getEnv } from '../find-command'
import { t } from '../i18n'
import { mapLimit } from '../map-limit'
import { cleanAgyUserPrompt } from '../model-requests/antigravity'
import { findHolder, readLastRequest } from '../outside-sessions'
import { normalizeLocalPath } from '../paths'
import { piSessionsDir } from '../pi/session-files'
import { parsePiSessionHeader, piModelName, sessionIdFromPiFile } from '../pi/usage'
import { zstdSource } from '../usage/lines'
import { readWorkspaceMap } from '../usage/readers/antigravity'
import { ompSessionsFolder, opensWithOmpTitleSlot } from '../usage/readers/omp'
import {
  DEFAULT_HEAD_BYTES,
  DEFAULT_TAIL_BYTES,
  extractBlockText,
  headLines,
  isRecord,
  MAX_TITLE_CHARS,
  nonEmptyString,
  openRegularFileReadOnly,
  parseTimestampMs,
  PREVIEW_SLICE_BYTES,
  readBoundedHeadTail,
  sanitizePreviewText,
  sanitizeSnippet,
  tailLines,
  toIsoTimestamp,
} from './bounded-io'
import {
  checkCompressedRollout,
  isCompressedRollout,
  isNewerRollout,
  newestRollout,
  readRolloutHead,
  readRolloutHeadTail,
} from './codex-rollouts'
import { codexPromptOfLine, readCodexFirstPrompt, readCodexThreadNames } from './codex-titles'
import { groupClaudeTranscripts, type ClaudeTranscript } from './claude-versions'
import { readNewestTurns, streamNewestTurns } from './newest-lines'
import { firstPromptText, takeNewestTurns, withOlderTurns, type NewestTurns } from './newest-turns'
import type {
  DiskListResult,
  DiskPreviewData,
  DiskReaderContext,
  DiskReplicaTurn,
  DiskSessionReader,
  DiskSessionRecord,
} from './reader-types'
import {
  sqliteTableColumns,
  sqliteTables,
  sqlNumber,
  sqlText,
  withReadOnlySqlite,
} from './sqlite-readonly'

const FILE_CONCURRENCY = 8
const CLAUDE_HOT_WINDOW_MS = 65 * 60_000
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function normalizeCwd(raw: string | null, platform: Platform): string | null {
  if (!raw) return null
  const normalized = normalizeLocalPath(raw.trim(), platform)
  return normalized.length > 0 ? normalized : null
}

async function collectFilesRecursive(
  root: string,
  match: (entry: Dirent, depth: number) => boolean,
  maxDepth: number,
  skipDir?: (name: string) => boolean,
): Promise<string[]> {
  let rootEntries: Dirent[]
  try {
    rootEntries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const files: string[] = []
  const visited = new Set<string>()
  const rootReal = await realpath(root).catch(() => path.resolve(root))
  visited.add(rootReal)

  const walk = async (dir: string, entries: Dirent[], depth: number): Promise<void> => {
    const subdirs: string[] = []
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (!entry.isDirectory() && match(entry, depth)) {
        files.push(full)
        continue
      }
      if (depth >= maxDepth) continue
      if (skipDir?.(entry.name)) continue
      if (entry.isDirectory() || entry.isSymbolicLink()) subdirs.push(full)
    }
    await mapLimit(subdirs, FILE_CONCURRENCY, async (sub) => {
      try {
        const info = await stat(sub)
        if (!info.isDirectory()) return
      } catch {
        return
      }
      const real = await realpath(sub).catch(() => path.resolve(sub))
      if (visited.has(real)) return
      visited.add(real)
      let children: Dirent[]
      try {
        children = await readdir(sub, { withFileTypes: true })
      } catch {
        return
      }
      await walk(sub, children, depth + 1)
    })
  }

  await walk(root, rootEntries, 0)
  return files
}

function buildPreviewFromTurns(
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
  const userTurnCount = turns.filter((t) => t.role === 'user').length
  return {
    title: meta?.title ?? sanitizeSnippet(firstUser?.text, MAX_TITLE_CHARS),
    firstPrompt: sanitizePreviewText(firstUser?.text ?? meta?.firstPrompt),
    latestReply: sanitizePreviewText(lastAssistant?.text),
    recentTurns,
    turnCount: userTurnCount > 0 ? userTurnCount : null,
    messageCount: turns.length > 0 ? turns.length : (meta?.messageCount ?? null),
    model: meta?.model ?? null,
    createdAtMs: meta?.createdAtMs ?? null,
    updatedAtMs: meta?.updatedAtMs ?? null,
    cwd: meta?.cwd ?? null,
  }
}

// ============================================================================
// 1. Claude Code (`<configDir>/projects/<encoded>/*.jsonl`)
// ============================================================================

function isClaudePromptRecord(rec: Record<string, unknown>): boolean {
  if (rec.type !== 'user' || rec.isSidechain === true || rec.isMeta === true) return false
  if (rec.isCompactSummary === true || rec.toolUseResult !== undefined) return false
  const msg = isRecord(rec.message) ? rec.message : null
  const content = msg?.content
  if (typeof content === 'string') return content.trim().length > 0
  if (Array.isArray(content)) {
    return (
      content.length > 0 &&
      content.some((b) => isRecord(b) && b.type === 'text' && nonEmptyString(b.text) !== null) &&
      content.every((b) => !isRecord(b) || b.type !== 'tool_result')
    )
  }
  return false
}

function parseClaudeTurnLine(line: string): {
  role?: 'user' | 'assistant'
  text?: string
  at?: number
  sessionId?: string
  cwd?: string
  title?: string
  model?: string
  uuid?: string
  /** On a compaction's line, the last message before it. */
  logicalParentUuid?: string
} | null {
  let rec: unknown
  try {
    rec = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(rec) || rec.isSidechain === true) return null
  const uuid = nonEmptyString(rec.uuid) ?? undefined
  const sessionId = nonEmptyString(rec.sessionId) ?? undefined
  const cwd = nonEmptyString(rec.cwd) ?? undefined
  const at = parseTimestampMs(rec.timestamp) ?? undefined

  if (rec.type === 'custom-title' || rec.type === 'summary') {
    const title = nonEmptyString(rec.customTitle) ?? nonEmptyString(rec.summary) ?? undefined
    return { sessionId, cwd, title, at }
  }
  if (isClaudePromptRecord(rec)) {
    const msg = isRecord(rec.message) ? rec.message : null
    const text = extractBlockText(msg?.content).trim()
    return { role: 'user', text, at, sessionId, cwd, uuid }
  }
  if (rec.type === 'assistant' && isRecord(rec.message)) {
    const text = extractBlockText(rec.message.content).trim()
    const model = nonEmptyString(rec.message.model) ?? undefined
    return {
      ...(text ? { role: 'assistant' as const, text } : {}),
      model,
      at,
      sessionId,
      cwd,
      uuid,
    }
  }
  const logicalParentUuid =
    rec.subtype === 'compact_boundary'
      ? (nonEmptyString(rec.logicalParentUuid) ?? undefined)
      : undefined
  return { sessionId, cwd, at, uuid, logicalParentUuid }
}

async function listClaudeProjectFiles(configDir: string, platform: Platform): Promise<string[]> {
  const p = pathApi(platform)
  const projectsDir = p.join(configDir, 'projects')
  let projectEntries: Dirent[]
  try {
    projectEntries = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const files: string[] = []
  await mapLimit(
    projectEntries.filter((e) => e.isDirectory() || e.isSymbolicLink()),
    FILE_CONCURRENCY,
    async (entry) => {
      const dir = p.join(projectsDir, entry.name)
      let children: Dirent[]
      try {
        children = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const child of children) {
        if (!child.isDirectory() && child.name.endsWith('.jsonl')) {
          files.push(p.join(dir, child.name))
        }
      }
    },
  )
  return files
}

export const claudeDiskReader: DiskSessionReader = {
  harnessId: 'claude-code',

  async list(ctx: DiskReaderContext): Promise<DiskListResult> {
    const p = pathApi(ctx.platform)
    const files = await listClaudeProjectFiles(ctx.configDir, ctx.platform)
    const sessionsFolder = p.join(ctx.configDir, 'sessions')
    const ownEntrypoint = claudeEntrypoint(ctx.env, ctx.platform)
    const ownPids = ctx.ownPids?.()

    const records = await mapLimit(
      files,
      FILE_CONCURRENCY,
      async (file): Promise<{ record: DiskSessionRecord; transcript: ClaudeTranscript } | null> => {
        const slice = await readBoundedHeadTail(file, DEFAULT_HEAD_BYTES, DEFAULT_TAIL_BYTES)
        if (!slice || slice.size === 0) return null
        const stem = p.basename(file, '.jsonl')
        // A fork can retain the source session ID in its copied records. Claude resumes by filename.
        const hasNativeFilename = UUID_RE.exec(stem)?.[0] === stem
        const headUuids: string[] = []
        const tailUuids: string[] = []
        let compactStart: ClaudeTranscript['compactStart'] = null
        let sessionId = stem
        let cwd: string | null = null
        let title: string | null = null
        let firstPrompt: string | null = null
        let model: string | null = null
        let createdAtMs: number | null = null
        let updatedAtMs: number | null = null
        let headMessages = 0
        let tailMessages = 0

        for (const line of headLines(slice)) {
          const parsed = parseClaudeTurnLine(line)
          if (!parsed) continue
          if (!hasNativeFilename && parsed.sessionId) sessionId = parsed.sessionId
          if (parsed.cwd && !cwd) cwd = parsed.cwd
          if (parsed.title) title = parsed.title
          if (parsed.model && !model) model = parsed.model
          if (parsed.at !== undefined && createdAtMs === null) createdAtMs = parsed.at
          if (parsed.uuid) {
            headUuids.push(parsed.uuid)
            if (parsed.logicalParentUuid && parsed.at !== undefined && headMessages === 0) {
              compactStart ??= {
                uuid: parsed.uuid,
                parentUuid: parsed.logicalParentUuid,
                at: parsed.at,
              }
            }
          }
          if (parsed.role === 'user') {
            headMessages++
            if (!firstPrompt && parsed.text) firstPrompt = sanitizeSnippet(parsed.text)
          } else if (parsed.role === 'assistant') {
            headMessages++
          }
        }

        if (!slice.whole) {
          for (const line of tailLines(slice)) {
            const parsed = parseClaudeTurnLine(line)
            if (!parsed) continue
            if (parsed.cwd && !cwd) cwd = parsed.cwd
            if (parsed.title) title = parsed.title
            if (parsed.model) model = parsed.model
            if (parsed.uuid) tailUuids.push(parsed.uuid)
            if (parsed.at !== undefined) updatedAtMs = Math.max(updatedAtMs ?? 0, parsed.at)
            if (parsed.role === 'user' || parsed.role === 'assistant') tailMessages++
          }
        } else {
          for (const line of headLines(slice)) {
            const parsed = parseClaudeTurnLine(line)
            if (!parsed) continue
            if (parsed.title) title = parsed.title
            if (parsed.model) model = parsed.model
            if (parsed.at !== undefined) updatedAtMs = Math.max(updatedAtMs ?? 0, parsed.at)
          }
        }

        const finalUpdated = updatedAtMs ?? slice.mtimeMs
        const isRecent = ctx.now() - finalUpdated < CLAUDE_HOT_WINDOW_MS
        let cache: DiskSessionRecord['cache'] = undefined
        let held: boolean | undefined = undefined
        if (isRecent) {
          const [lastReq, holder] = await Promise.all([
            readLastRequest(file).catch(() => null),
            findHolder(sessionsFolder, sessionId, undefined, ownPids, ownEntrypoint).catch(
              () => null,
            ),
          ])
          if (lastReq) {
            cache = { lastRequestAt: lastReq.at, ttl: lastReq.ttl }
            if (lastReq.model) model = lastReq.model
          }
          held = holder !== null
        }

        const messageCount = slice.whole
          ? headMessages
          : headMessages + tailMessages > 0
            ? headMessages + tailMessages
            : null

        const record: DiskSessionRecord = {
          nativeSessionId: sessionId,
          title: sanitizeSnippet(title ?? firstPrompt, MAX_TITLE_CHARS),
          firstPrompt,
          createdAtMs: createdAtMs ?? slice.birthtimeMs,
          updatedAtMs: finalUpdated,
          model,
          messageCount,
          cwd: normalizeCwd(cwd, ctx.platform),
          ...(cache !== undefined ? { cache } : {}),
          ...(held !== undefined ? { held } : {}),
          preferredTier: 'native',
          sourceFile: file,
        }
        const transcript: ClaudeTranscript = {
          file,
          size: slice.size,
          mtimeMs: slice.mtimeMs,
          createdAtMs: createdAtMs ?? slice.birthtimeMs,
          updatedAtMs: finalUpdated,
          headUuids,
          tailUuids,
          compactStart,
        }
        return { record, transcript }
      },
    )

    const found = records.filter((item) => item !== null)
    const groups = await groupClaudeTranscripts(found.map((item) => item.transcript))
    return {
      sessions: found.map(({ record, transcript }) => {
        const versionGroup = groups.get(transcript.file)
        return versionGroup === undefined ? record : { ...record, versionGroup }
      }),
    }
  },

  async preview(
    ctx: DiskReaderContext,
    nativeSessionId: string,
    hintFile?: string,
  ): Promise<DiskPreviewData | null> {
    let file = hintFile
    if (!file) {
      const files = await listClaudeProjectFiles(ctx.configDir, ctx.platform)
      file = files.find(
        (candidate) => pathApi(ctx.platform).basename(candidate, '.jsonl') === nativeSessionId,
      )
    }
    if (!file) return null
    const slice = await readBoundedHeadTail(file, PREVIEW_SLICE_BYTES, PREVIEW_SLICE_BYTES)
    if (!slice) return null

    const turns: DiskReplicaTurn[] = []
    let title: string | null = null
    let model: string | null = null
    let cwd: string | null = null
    let createdAtMs: number | null = null
    let updatedAtMs: number | null = null

    const ingest = (lines: readonly string[]): void => {
      for (const line of lines) {
        const parsed = parseClaudeTurnLine(line)
        if (!parsed) continue
        if (parsed.cwd && !cwd) cwd = normalizeCwd(parsed.cwd, ctx.platform)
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
    return buildPreviewFromTurns(turns, {
      title,
      model,
      cwd,
      createdAtMs: createdAtMs ?? slice.birthtimeMs,
      updatedAtMs: updatedAtMs ?? slice.mtimeMs,
    })
  },

  async extractTurns(
    ctx: DiskReaderContext,
    nativeSessionId: string,
    hintFile?: string,
  ): Promise<DiskReplicaTurn[]> {
    let file = hintFile
    if (!file) {
      const files = await listClaudeProjectFiles(ctx.configDir, ctx.platform)
      file = files.find(
        (candidate) => pathApi(ctx.platform).basename(candidate, '.jsonl') === nativeSessionId,
      )
    }
    if (!file) return []
    return readNewestTurns(file, parseClaudeTurnLine)
  },
}

// ============================================================================
// 2. Codex CLI (`<codexHome>/sessions/**/*.jsonl` & `archived_sessions/**/*.jsonl`)
// ============================================================================

function cleanCodexPrompt(text: string): string {
  const trimmed = text.trim()
  if (trimmed.startsWith('# AGENTS.md instructions') || isContextualUserText(trimmed)) return ''
  return trimmed
}

function isInternalCodexSessionMeta(payload: Record<string, unknown>): boolean {
  const threadSource = nonEmptyString(payload.thread_source ?? payload.threadSource)?.toLowerCase()
  if (
    threadSource === 'guardian_review' ||
    threadSource === 'guardian' ||
    threadSource === 'subagent' ||
    threadSource === 'sub_agent'
  ) {
    return true
  }
  const source = payload.source
  if (typeof source === 'string') {
    const lower = source.trim().toLowerCase()
    return lower === 'subagent' || lower === 'sub_agent' || lower === 'guardian_review'
  }
  if (isRecord(source)) {
    const subagent = source.subagent ?? source.subAgent ?? source.sub_agent
    if (subagent !== undefined && subagent !== null) return true
  }
  return false
}

function parseCodexLine(line: string): {
  sessionMeta?: true
  sessionId?: string
  cwd?: string
  model?: string
  role?: 'user' | 'assistant'
  text?: string
  at?: number
  internal?: boolean
} | null {
  let rec: unknown
  try {
    rec = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(rec)) return null
  const at = parseTimestampMs(rec.timestamp) ?? undefined
  const payload = isRecord(rec.payload) ? rec.payload : null

  if (rec.type === 'session_meta' && payload) {
    return {
      sessionMeta: true,
      sessionId: nonEmptyString(payload.id) ?? undefined,
      cwd: nonEmptyString(payload.cwd) ?? undefined,
      at: parseTimestampMs(payload.timestamp) ?? at,
      ...(isInternalCodexSessionMeta(payload) ? { internal: true } : {}),
    }
  }
  if (rec.type === 'turn_context' && payload) {
    return {
      cwd: nonEmptyString(payload.cwd) ?? undefined,
      model: nonEmptyString(payload.model) ?? undefined,
      at,
    }
  }
  if (rec.type === 'event_msg' && payload) {
    const pType = nonEmptyString(payload.type)
    if (pType === 'user_message') {
      const text = cleanCodexPrompt(nonEmptyString(payload.message) ?? '')
      if (text) return { role: 'user', text, at }
    } else if (pType === 'agent_message') {
      const text = nonEmptyString(payload.message) ?? ''
      if (text) return { role: 'assistant', text, at }
    }
    return { at }
  }
  if (rec.type === 'response_item' && payload && payload.type === 'message') {
    const role = nonEmptyString(payload.role)?.toLowerCase()
    if (role === 'user' || role === 'assistant') {
      const raw = extractBlockText(payload.content)
      const text = role === 'user' ? cleanCodexPrompt(raw) : raw.trim()
      if (text) return { role, text, at }
    }
  }
  return { at }
}

const CODEX_ROLLOUT = /\.jsonl(?:\.zst)?$/

async function listCodexFiles(configDir: string, platform: Platform): Promise<string[]> {
  const p = pathApi(platform)
  const roots = [p.join(configDir, 'sessions'), p.join(configDir, 'archived_sessions')]
  const lists = await Promise.all(
    roots.map((root) => collectFilesRecursive(root, (entry) => CODEX_ROLLOUT.test(entry.name), 4)),
  )
  return lists.flat()
}

function sessionIdFromCodexFilename(file: string, platform: Platform): string {
  const base = pathApi(platform).basename(file).replace(CODEX_ROLLOUT, '')
  const match = UUID_RE.exec(base)
  return match ? match[0] : base
}

interface CodexFile {
  file: string
  mtimeMs: number
  sessionId: string
  cwd: string | null
  model: string | null
  firstPrompt: string | null
  createdAtMs: number
  updatedAtMs: number
  messageCount: number | null
  /** The part read had the whole rollout. */
  whole: boolean
  tooLarge: boolean
  /** Internal subagent or guardian review rollout excluded from user import lists. */
  internal?: boolean
}

/** What a listing read from compressed rollouts, which Codex replaces but never writes to. */
const compressedFiles = new Map<string, { size: number; read: CodexFile }>()
const COMPRESSED_FILES_LIMIT = 10_000

/** What a listing says of a rollout: null for an empty or just removed one. */
async function readCodexFile(
  file: string,
  platform: Platform,
): Promise<CodexFile | 'unreadable' | null> {
  const compressed = isCompressedRollout(file)
  let tooLarge = false
  if (compressed) {
    const info = await stat(file).catch(() => null)
    const known = compressedFiles.get(file)
    if (info && known?.size === info.size && known.read.mtimeMs === info.mtimeMs) return known.read
    const state = await checkCompressedRollout(file)
    if (state === 'unreadable') return unreadableUnlessGone(file)
    tooLarge = state === 'too_large'
  }
  const slice = compressed
    ? await readRolloutHead(file, DEFAULT_HEAD_BYTES)
    : await readBoundedHeadTail(file, DEFAULT_HEAD_BYTES, DEFAULT_TAIL_BYTES)
  if (!slice) return unreadableUnlessGone(file)
  if (slice.size === 0) return null
  let sessionId = sessionIdFromCodexFilename(file, platform)
  let cwd: string | null = null
  let model: string | null = null
  let firstPrompt: string | null = null
  let createdAtMs: number | null = null
  let updatedAtMs: number | null = null
  let internal = false
  let metaSeen = false
  let headMsgs = 0
  let tailMsgs = 0

  for (const line of headLines(slice)) {
    const parsed = parseCodexLine(line)
    if (!parsed) continue
    if (parsed.sessionMeta && !metaSeen) {
      metaSeen = true
      if (parsed.sessionId) sessionId = parsed.sessionId
      if (parsed.internal) internal = true
    }
    if (parsed.cwd && !cwd) cwd = parsed.cwd
    if (parsed.model && !model) model = parsed.model
    if (parsed.at !== undefined && createdAtMs === null) createdAtMs = parsed.at
    if (!firstPrompt) firstPrompt = sanitizeSnippet(codexPromptOfLine(line))
    if (parsed.role === 'user' || parsed.role === 'assistant') headMsgs++
  }

  for (const line of slice.whole ? headLines(slice) : tailLines(slice)) {
    const parsed = parseCodexLine(line)
    if (!parsed) continue
    if (parsed.model) model = parsed.model
    if (parsed.at !== undefined) updatedAtMs = Math.max(updatedAtMs ?? 0, parsed.at)
    if (!slice.whole && (parsed.role === 'user' || parsed.role === 'assistant')) tailMsgs++
  }

  const messages = headMsgs + tailMsgs
  const read: CodexFile = {
    file,
    mtimeMs: slice.mtimeMs,
    sessionId,
    cwd: normalizeCwd(cwd, platform),
    model,
    firstPrompt,
    createdAtMs: createdAtMs ?? slice.birthtimeMs,
    // Codex gives a compressed rollout the time of the plain one, so its end need not be inflated.
    updatedAtMs: updatedAtMs ?? slice.mtimeMs,
    // A compressed one's end is not read, and the messages of its start alone say nothing.
    messageCount: messages > 0 && (slice.whole || !compressed) ? messages : null,
    whole: slice.whole,
    tooLarge,
    ...(internal ? { internal: true } : {}),
  }
  if (compressed) {
    compressedFiles.delete(file)
    compressedFiles.set(file, { size: slice.size, read })
    if (compressedFiles.size > COMPRESSED_FILES_LIMIT) {
      compressedFiles.delete(compressedFiles.keys().next().value!)
    }
  }
  return read
}

async function unreadableUnlessGone(file: string): Promise<'unreadable' | null> {
  const gone = await stat(file).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  )
  return gone ? null : 'unreadable'
}

/** Leaves the newer of two rollouts of one session, one of them compressed. */
function withoutOlderForms(files: readonly CodexFile[]): CodexFile[] {
  const newest = new Map<string, CodexFile>()
  const mixed = new Set<string>()
  for (const item of files) {
    const other = newest.get(item.sessionId)
    if (other && isCompressedRollout(other.file) !== isCompressedRollout(item.file)) {
      mixed.add(item.sessionId)
    }
    if (!other || isNewerRollout(item, other)) newest.set(item.sessionId, item)
  }
  return files.filter((item) => !mixed.has(item.sessionId) || newest.get(item.sessionId) === item)
}

/** The rollout a listing found, or the session's newest one, since Codex may have compressed it. */
async function findCodexFile(
  ctx: DiskReaderContext,
  nativeSessionId: string,
  hintFile: string | undefined,
): Promise<string | undefined> {
  if (hintFile && (await stat(hintFile).catch(() => null))) return hintFile
  const files = await listCodexFiles(ctx.configDir, ctx.platform)
  return newestRollout(files.filter((file) => file.includes(nativeSessionId)))
}

export const codexDiskReader: DiskSessionReader = {
  harnessId: 'codex',

  async list(ctx: DiskReaderContext): Promise<DiskListResult> {
    const [files, names] = await Promise.all([
      listCodexFiles(ctx.configDir, ctx.platform),
      readCodexThreadNames(ctx.configDir, ctx.platform),
    ])
    const read = await mapLimit(files, FILE_CONCURRENCY, (file) =>
      readCodexFile(file, ctx.platform),
    )
    const readable = read.filter((item) => item !== null && item !== 'unreadable')
    const shown = new Set(readable.map((item) => item.file.replace(/\.zst$/, '')))
    // One that can still be read in its other form is not missing from the list.
    const unreadable = files.filter(
      (file, index) => read[index] === 'unreadable' && !shown.has(file.replace(/\.zst$/, '')),
    ).length
    const sessions = withoutOlderForms(readable.filter((item) => !item.internal)).map(
      (item): DiskSessionRecord => {
        const title = sanitizeSnippet(
          names.get(item.sessionId) ?? item.firstPrompt,
          MAX_TITLE_CHARS,
        )
        return {
          nativeSessionId: item.sessionId,
          title,
          ...(title === null && !item.whole ? { titlePending: true as const } : {}),
          firstPrompt: item.firstPrompt,
          createdAtMs: item.createdAtMs,
          updatedAtMs: item.updatedAtMs,
          model: item.model,
          messageCount: item.messageCount,
          cwd: item.cwd,
          ...(item.tooLarge ? { tooLarge: true as const } : {}),
          preferredTier: 'native',
          sourceFile: item.file,
        }
      },
    )
    const userIds = new Set(sessions.map((item) => item.nativeSessionId))
    const internalIds = new Set<string>()
    for (const item of readable) {
      if (item.internal && !userIds.has(item.sessionId)) internalIds.add(item.sessionId)
    }
    return {
      sessions,
      ...(unreadable > 0 ? { unreadable } : {}),
      ...(internalIds.size > 0 ? { internalSessionIds: [...internalIds] } : {}),
    }
  },

  async preview(
    ctx: DiskReaderContext,
    nativeSessionId: string,
    hintFile?: string,
  ): Promise<DiskPreviewData | null> {
    const file = await findCodexFile(ctx, nativeSessionId, hintFile)
    if (!file) return null
    const slice = await readRolloutHeadTail(file, PREVIEW_SLICE_BYTES, PREVIEW_SLICE_BYTES)
    if (!slice) return null
    const turns: DiskReplicaTurn[] = []
    let model: string | null = null
    let cwd: string | null = null
    let createdAtMs: number | null = null
    let updatedAtMs: number | null = null

    const ingest = (lines: readonly string[]): void => {
      for (const line of lines) {
        const parsed = parseCodexLine(line)
        if (!parsed) continue
        if (parsed.cwd && !cwd) cwd = normalizeCwd(parsed.cwd, ctx.platform)
        if (parsed.model) model = parsed.model
        if (parsed.at !== undefined) {
          if (createdAtMs === null) createdAtMs = parsed.at
          updatedAtMs = Math.max(updatedAtMs ?? 0, parsed.at)
        }
        if (parsed.role && parsed.text) {
          // Deduplicate consecutive identical event_msg + response_item turns.
          const prev = turns[turns.length - 1]
          if (prev && prev.role === parsed.role && prev.text === parsed.text) continue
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
    const [names, firstPrompt] = await Promise.all([
      readCodexThreadNames(ctx.configDir, ctx.platform),
      readCodexFirstPrompt(file),
    ])
    return {
      ...buildPreviewFromTurns(turns, {
        model,
        cwd,
        createdAtMs: createdAtMs ?? slice.birthtimeMs,
        updatedAtMs: updatedAtMs ?? slice.mtimeMs,
      }),
      title: sanitizeSnippet(names.get(nativeSessionId) ?? firstPrompt, MAX_TITLE_CHARS),
      firstPrompt: sanitizePreviewText(firstPrompt),
    }
  },

  async readTitle(file: string): Promise<{ title: string; firstPrompt: string } | null> {
    const prompt = await readCodexFirstPrompt(file)
    const title = sanitizeSnippet(prompt, MAX_TITLE_CHARS)
    const firstPrompt = sanitizeSnippet(prompt)
    return title && firstPrompt ? { title, firstPrompt } : null
  },

  async extractTurns(
    ctx: DiskReaderContext,
    nativeSessionId: string,
    hintFile?: string,
  ): Promise<DiskReplicaTurn[]> {
    const file = await findCodexFile(ctx, nativeSessionId, hintFile)
    if (!file) return []
    const options = { skipRepeats: true }
    if (!isCompressedRollout(file)) return readNewestTurns(file, parseCodexLine, options)
    const opened = await openRegularFileReadOnly(file)
    if (!opened) return []
    await opened.handle.close().catch(() => {})
    try {
      return await streamNewestTurns(zstdSource(file), parseCodexLine, options)
    } catch {
      // An import without the history would look like a session that had none.
      throw new HostError('internal', t('session.importUnreadable'))
    }
  },
}

// ============================================================================
// 3. OpenCode (`<data>/opencode/opencode.db`, 1.x & 2.x SQLite read-only)
// ============================================================================

function opencodeDbFile(ctx: DiskReaderContext): string | null {
  const p = pathApi(ctx.platform)
  const file = getEnv(ctx.env, 'OPENCODE_DB', ctx.platform)?.trim() ?? 'opencode.db'
  if (file === ':memory:') return null
  return p.resolve(ctx.configDir, file)
}

function extractOpenCodeMessageText(rawData: string): string {
  try {
    const parsed = JSON.parse(rawData) as unknown
    if (!isRecord(parsed)) return ''
    const direct = nonEmptyString(parsed.text) ?? nonEmptyString(parsed.content)
    if (direct) return direct
    return extractBlockText(parsed.content ?? parsed.parts)
  } catch {
    return ''
  }
}

async function readOpenCodeTurns(
  ctx: DiskReaderContext,
  nativeSessionId: string,
): Promise<NewestTurns> {
  const none: NewestTurns = { turns: [], firstPrompt: null }
  const dbFile = opencodeDbFile(ctx)
  if (!dbFile) return none
  const res = await withReadOnlySqlite(
    dbFile,
    (db) => {
      const tables = sqliteTables(db)
      const v2 = tables.has('session_v2') && tables.has('session_message')
      const v1 = !v2 && tables.has('session') && tables.has('message')
      if (!v2 && !v1) return none
      const mTable = v2 ? 'session_message' : 'message'
      const partStmt = tables.has('part')
        ? db.prepare(
            `SELECT data FROM part WHERE message_id = ? AND json_valid(data) ORDER BY time_created ASC`,
          )
        : null

      const toTurn = (row: Record<string, SQLOutputValue>): DiskReplicaTurn | null => {
        const rawData = sqlText(row.data)
        if (!rawData) return null
        let parsed: unknown
        try {
          parsed = JSON.parse(rawData)
        } catch {
          return null
        }
        if (!isRecord(parsed)) return null
        const role = (sqlText(row.type) ?? nonEmptyString(parsed.role))?.toLowerCase()
        if (role !== 'user' && role !== 'assistant') return null
        let text = extractOpenCodeMessageText(rawData)
        const msgId = sqlText(row.id)
        if (!text && partStmt && msgId) {
          const partRows = partStmt.all(msgId) as { data?: SQLOutputValue }[]
          const parts: string[] = []
          for (const pr of partRows) {
            const pStr = sqlText(pr.data)
            if (!pStr) continue
            try {
              const pObj = JSON.parse(pStr) as unknown
              if (isRecord(pObj) && pObj.type === 'text' && nonEmptyString(pObj.text)) {
                parts.push(nonEmptyString(pObj.text)!)
              }
            } catch {
              continue
            }
          }
          text = parts.join('\n').trim()
        }
        if (!text) return null
        const at = parseTimestampMs(row.time_created) ?? undefined
        return { role, text, ...(at !== undefined ? { at } : {}) }
      }
      const rows = (order: 'ASC' | 'DESC') =>
        db
          .prepare(
            `SELECT id, ${v2 ? 'type' : 'NULL'} AS type, time_created, data
             FROM ${mTable}
             WHERE session_id = ? AND json_valid(data)
             ORDER BY time_created ${order}, id ${order}`,
          )
          .iterate(nativeSessionId)

      const turns = takeNewestTurns(rows('DESC'), toTurn)
      const firstPrompt = turns[0]?.olderOmitted ? firstPromptText(rows('ASC'), toTurn) : null
      return { turns, firstPrompt }
    },
    { platform: ctx.platform },
  )
  return res.value ?? none
}

export const opencodeDiskReader: DiskSessionReader = {
  harnessId: 'opencode',

  async list(ctx: DiskReaderContext): Promise<DiskListResult> {
    const dbFile = opencodeDbFile(ctx)
    if (!dbFile) return { sessions: [] }
    const res = await withReadOnlySqlite(
      dbFile,
      (db) => {
        const tables = sqliteTables(db)
        const v2 = tables.has('session_v2') && tables.has('session_message')
        const v1 = !v2 && tables.has('session') && tables.has('message')
        if (!v2 && !v1) return [] as DiskSessionRecord[]
        const sTable = v2 ? 'session_v2' : 'session'
        const mTable = v2 ? 'session_message' : 'message'
        const sCols = sqliteTableColumns(db, sTable)
        const hasParent = sCols.has('parent_id')
        const hasTitle = sCols.has('title')
        const hasDir = sCols.has('directory')
        const hasCreated = sCols.has('time_created')
        const hasUpdated = sCols.has('time_updated')

        const rows = db
          .prepare(
            `SELECT s.id,
               ${hasDir ? 's.directory' : 'NULL'} AS directory,
               ${hasTitle ? 's.title' : 'NULL'} AS title,
               ${hasCreated ? 's.time_created' : 'NULL'} AS created_at,
               MAX(COALESCE(${hasUpdated ? 's.time_updated' : '0'}, 0), COALESCE(MAX(m.time_updated), 0)) AS updated_at,
               COUNT(m.id) AS msg_count
             FROM ${sTable} s
             LEFT JOIN ${mTable} m ON m.session_id = s.id
             ${hasParent ? "WHERE s.parent_id IS NULL OR s.parent_id = ''" : ''}
             GROUP BY s.id`,
          )
          .all() as Record<string, SQLOutputValue>[]

        const out: DiskSessionRecord[] = []
        for (const row of rows) {
          const id = sqlText(row.id)
          if (!id) continue
          const createdAtMs = parseTimestampMs(row.created_at)
          const updatedAtMs = parseTimestampMs(row.updated_at) ?? createdAtMs
          const msgCount = Math.max(0, Math.trunc(sqlNumber(row.msg_count) ?? 0))
          out.push({
            nativeSessionId: id,
            title: sanitizeSnippet(sqlText(row.title), MAX_TITLE_CHARS),
            firstPrompt: null,
            createdAtMs,
            updatedAtMs,
            model: null,
            messageCount: msgCount,
            cwd: normalizeCwd(sqlText(row.directory), ctx.platform),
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
      ...(res.locked
        ? { warnings: ['OpenCode database is currently locked by another process.'] }
        : {}),
    }
  },

  async preview(ctx: DiskReaderContext, nativeSessionId: string): Promise<DiskPreviewData | null> {
    const read = await readOpenCodeTurns(ctx, nativeSessionId)
    const listed = await this.list(ctx)
    const meta = listed.sessions.find((s) => s.nativeSessionId === nativeSessionId)
    if (!meta && read.turns.length === 0) return null
    return withOlderTurns(buildPreviewFromTurns(read.turns, meta ?? null), read, meta?.messageCount)
  },

  async extractTurns(ctx: DiskReaderContext, nativeSessionId: string): Promise<DiskReplicaTurn[]> {
    return (await readOpenCodeTurns(ctx, nativeSessionId)).turns
  },
}

// ============================================================================
// 4 & 5. Pi & Oh My Pi (OMP) (`sessions/**/*.jsonl`)
// ============================================================================

function parsePiLikeLine(line: string): {
  sessionId?: string
  cwd?: string
  title?: string
  model?: string
  role?: 'user' | 'assistant'
  text?: string
  at?: number
  isSubagent?: boolean
} | null {
  let rec: unknown
  try {
    rec = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(rec)) return null
  const at = parseTimestampMs(rec.timestamp) ?? undefined

  const header = parsePiSessionHeader(rec)
  if (header) {
    return {
      sessionId: header.id ?? undefined,
      cwd: header.cwd ?? undefined,
      at,
      isSubagent: typeof rec.parentSession === 'string' && rec.parentSession.trim().length > 0,
    }
  }
  if (rec.type === 'title') {
    const title = nonEmptyString(rec.title) ?? nonEmptyString(rec.name) ?? undefined
    return { title, at }
  }
  if (rec.type === 'session_info') {
    const title = nonEmptyString(rec.name) ?? nonEmptyString(rec.title) ?? undefined
    return { title, at }
  }
  if (rec.type === 'model_change') {
    const model = piModelName(rec.modelId) ?? piModelName(rec.model) ?? undefined
    return { model, at }
  }
  if (rec.type === 'message' && isRecord(rec.message)) {
    const role = nonEmptyString(rec.message.role)?.toLowerCase()
    const model = piModelName(rec.message.model) ?? undefined
    const msgAt = parseTimestampMs(rec.message.timestamp) ?? at
    if (role === 'user' || role === 'assistant') {
      const text = extractBlockText(rec.message.content).trim()
      return { ...(text ? { role, text } : {}), model, at: msgAt }
    }
    return { model, at: msgAt }
  }
  return { at }
}

function createPiLikeReader(harnessId: 'pi' | 'omp'): DiskSessionReader {
  const resolveRoot = async (ctx: DiskReaderContext): Promise<string> => {
    if (harnessId === 'omp') {
      return ompSessionsFolder(ctx.env, ctx.home, ctx.platform)
    }
    return piSessionsDir(ctx.env, ctx.home, ctx.platform, ctx.configDir)
  }

  const listEligibleFiles = async (ctx: DiskReaderContext): Promise<string[]> => {
    const root = await resolveRoot(ctx)
    const rawFiles = await collectFilesRecursive(root, (entry) => entry.name.endsWith('.jsonl'), 3)
    const piRoot = await piSessionsDir(ctx.env, ctx.home, ctx.platform, null).catch(() => null)
    const ompRoot = ompSessionsFolder(ctx.env, ctx.home, ctx.platform)
    const sharedDir = piRoot !== null && path.resolve(piRoot) === path.resolve(ompRoot)
    if (!sharedDir) return rawFiles
    return rawFiles.filter((file) =>
      harnessId === 'omp' ? opensWithOmpTitleSlot(file) : !opensWithOmpTitleSlot(file),
    )
  }

  return {
    harnessId,

    async list(ctx: DiskReaderContext): Promise<DiskListResult> {
      const files = await listEligibleFiles(ctx)
      const records = await mapLimit(
        files,
        FILE_CONCURRENCY,
        async (file): Promise<DiskSessionRecord | null> => {
          const slice = await readBoundedHeadTail(file, DEFAULT_HEAD_BYTES, DEFAULT_TAIL_BYTES)
          if (!slice || slice.size === 0) return null
          let sessionId =
            sessionIdFromPiFile(file) ?? pathApi(ctx.platform).basename(file, '.jsonl')
          let cwd: string | null = null
          let title: string | null = null
          let firstPrompt: string | null = null
          let model: string | null = null
          let createdAtMs: number | null = null
          let updatedAtMs: number | null = null
          let msgs = 0
          let isSubagent = false

          for (const line of headLines(slice)) {
            const parsed = parsePiLikeLine(line)
            if (!parsed) continue
            if (parsed.isSubagent) isSubagent = true
            if (parsed.sessionId) sessionId = parsed.sessionId
            if (parsed.cwd && !cwd) cwd = parsed.cwd
            if (parsed.title) title = parsed.title
            if (parsed.model && !model) model = parsed.model
            if (parsed.at !== undefined && createdAtMs === null) createdAtMs = parsed.at
            if (parsed.role === 'user') {
              msgs++
              if (!firstPrompt && parsed.text) firstPrompt = sanitizeSnippet(parsed.text)
            } else if (parsed.role === 'assistant') {
              msgs++
            }
          }
          if (isSubagent) return null

          for (const line of slice.whole ? headLines(slice) : tailLines(slice)) {
            const parsed = parsePiLikeLine(line)
            if (!parsed) continue
            if (parsed.title) title = parsed.title
            if (parsed.model) model = parsed.model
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
            cwd: normalizeCwd(cwd, ctx.platform),
            preferredTier: 'native',
            sourceFile: file,
          }
        },
      )
      return { sessions: records.filter((item): item is DiskSessionRecord => item !== null) }
    },

    async preview(ctx, nativeSessionId, hintFile): Promise<DiskPreviewData | null> {
      let file = hintFile
      if (!file) {
        const files = await listEligibleFiles(ctx)
        file = files.find(
          (f) => sessionIdFromPiFile(f) === nativeSessionId || f.includes(nativeSessionId),
        )
      }
      if (!file) return null
      const slice = await readBoundedHeadTail(file, PREVIEW_SLICE_BYTES, PREVIEW_SLICE_BYTES)
      if (!slice) return null
      const turns: DiskReplicaTurn[] = []
      let title: string | null = null
      let model: string | null = null
      let cwd: string | null = null
      let createdAtMs: number | null = null
      let updatedAtMs: number | null = null

      const ingest = (lines: readonly string[]): void => {
        for (const line of lines) {
          const parsed = parsePiLikeLine(line)
          if (!parsed) continue
          if (parsed.cwd && !cwd) cwd = normalizeCwd(parsed.cwd, ctx.platform)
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
      return buildPreviewFromTurns(turns, {
        title,
        model,
        cwd,
        createdAtMs: createdAtMs ?? slice.birthtimeMs,
        updatedAtMs: updatedAtMs ?? slice.mtimeMs,
      })
    },

    async extractTurns(ctx, nativeSessionId, hintFile): Promise<DiskReplicaTurn[]> {
      let file = hintFile
      if (!file) {
        const files = await listEligibleFiles(ctx)
        file = files.find(
          (f) => sessionIdFromPiFile(f) === nativeSessionId || f.includes(nativeSessionId),
        )
      }
      if (!file) return []
      return readNewestTurns(file, parsePiLikeLine)
    },
  }
}

export const piDiskReader: DiskSessionReader = createPiLikeReader('pi')
export const ompDiskReader: DiskSessionReader = createPiLikeReader('omp')

// ============================================================================
// 6. Antigravity (`<configDir>/.gemini/<appDataDir>/brain/<id>/.system_generated/logs/transcript.jsonl`)
// ============================================================================

function agyGeminiDir(configDir: string, platform: Platform): string {
  const p = pathApi(platform)
  const resolved = p.resolve(configDir)
  return p.basename(resolved) === '.gemini' ? resolved : p.join(resolved, '.gemini')
}

/** The project folders Antigravity's own session index names, by session id in lower case. */
function agyIndexedFolders(ctx: DiskReaderContext): Promise<Map<string, string>> {
  const geminiDir = agyGeminiDir(ctx.configDir, ctx.platform)
  const roots = AGY_APP_DATA_DIRS.map((dir) => pathApi(ctx.platform).join(geminiDir, dir))
  return readWorkspaceMap(roots, ctx.platform, () => {})
}

async function listAgyTranscripts(
  configDir: string,
  platform: Platform,
  only?: string,
): Promise<{ sessionId: string; file: string }[]> {
  const p = pathApi(platform)
  const geminiDir = agyGeminiDir(configDir, platform)
  const out: { sessionId: string; file: string }[] = []
  for (const appDir of AGY_APP_DATA_DIRS) {
    const brainRoot = p.join(geminiDir, appDir, 'brain')
    let entries: Dirent[]
    try {
      entries = await readdir(brainRoot, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (!UUID_RE.test(entry.name)) continue
      if (only !== undefined && entry.name !== only) continue
      const transcript = p.join(
        brainRoot,
        entry.name,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      )
      try {
        if ((await stat(transcript)).isFile()) {
          out.push({ sessionId: entry.name, file: transcript })
        }
      } catch {
        // Missing transcript file
      }
    }
  }
  return out
}

/** The user's words of a prompt record, which the CLI wraps in a tag, with its own notes after it. */
function agyPromptText(raw: string): string {
  const open = raw.indexOf('<USER_REQUEST>')
  if (open < 0) return cleanAgyUserPrompt(raw)
  const start = open + '<USER_REQUEST>'.length
  // The last one, since the prompt may name the tag itself.
  const end = raw.lastIndexOf('</USER_REQUEST>')
  return cleanAgyUserPrompt(raw.slice(start, end < start ? undefined : end))
}

/**
 * One record of a transcript. The CLI writes steps with a `type`: `USER_INPUT` is the user's prompt,
 * `PLANNER_RESPONSE` a reply, and others, as a tool's output in `GENERIC`, no message. Older files
 * have a `role` instead.
 */
function parseAgyLine(line: string): {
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
  const at = parseTimestampMs(rec.timestamp ?? rec.created_at ?? rec.ts) ?? undefined
  const cwd =
    nonEmptyString(rec.cwd) ??
    nonEmptyString(rec.workspace) ??
    nonEmptyString(rec.working_directory) ??
    undefined
  const title = nonEmptyString(rec.title) ?? nonEmptyString(rec.summary) ?? undefined
  const model = nonEmptyString(rec.model) ?? nonEmptyString(rec.model_id) ?? undefined
  const roleRaw = (nonEmptyString(rec.role) ?? nonEmptyString(rec.type))?.toLowerCase()
  if (roleRaw === 'user' || roleRaw === 'human' || roleRaw === 'user_input') {
    const text = agyPromptText(extractBlockText(rec.content ?? rec.text ?? rec.prompt))
    return { cwd, title, model, ...(text ? { role: 'user' as const, text } : {}), at }
  }
  if (
    roleRaw === 'assistant' ||
    roleRaw === 'model' ||
    roleRaw === 'response' ||
    roleRaw === 'planner_response'
  ) {
    const text = extractBlockText(rec.content ?? rec.text ?? rec.response).trim()
    return { cwd, title, model, ...(text ? { role: 'assistant' as const, text } : {}), at }
  }
  return { cwd, title, model, at }
}

export const antigravityDiskReader: DiskSessionReader = {
  harnessId: 'antigravity',

  async list(ctx: DiskReaderContext): Promise<DiskListResult> {
    const items = await listAgyTranscripts(ctx.configDir, ctx.platform)
    const indexed = await agyIndexedFolders(ctx)
    const records = await mapLimit(
      items,
      FILE_CONCURRENCY,
      async ({ sessionId, file }): Promise<DiskSessionRecord | null> => {
        const slice = await readBoundedHeadTail(file, DEFAULT_HEAD_BYTES, DEFAULT_TAIL_BYTES)
        if (!slice || slice.size === 0) return null
        let cwd: string | null = null
        let title: string | null = null
        let firstPrompt: string | null = null
        let model: string | null = null
        let createdAtMs: number | null = null
        let updatedAtMs: number | null = null
        let msgs = 0

        for (const line of headLines(slice)) {
          const parsed = parseAgyLine(line)
          if (!parsed) continue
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
          const parsed = parseAgyLine(line)
          if (!parsed) continue
          if (parsed.model) model = parsed.model
          if (parsed.at !== undefined) updatedAtMs = Math.max(updatedAtMs ?? 0, parsed.at)
        }
        return {
          nativeSessionId: sessionId,
          title: sanitizeSnippet(title ?? firstPrompt, MAX_TITLE_CHARS),
          firstPrompt,
          createdAtMs: createdAtMs ?? slice.birthtimeMs,
          updatedAtMs: updatedAtMs ?? slice.mtimeMs,
          model,
          messageCount: msgs > 0 ? msgs : null,
          cwd: normalizeCwd(cwd, ctx.platform) ?? indexed.get(sessionId.toLowerCase()) ?? null,
          preferredTier: 'native',
          sourceFile: file,
        }
      },
    )
    return { sessions: records.filter((item): item is DiskSessionRecord => item !== null) }
  },

  async preview(ctx, nativeSessionId, hintFile): Promise<DiskPreviewData | null> {
    let file = hintFile
    if (!file) {
      const items = await listAgyTranscripts(ctx.configDir, ctx.platform, nativeSessionId)
      file = items[0]?.file
    }
    if (!file) return null
    const slice = await readBoundedHeadTail(file, PREVIEW_SLICE_BYTES, PREVIEW_SLICE_BYTES)
    if (!slice) return null
    const turns: DiskReplicaTurn[] = []
    let title: string | null = null
    let model: string | null = null
    let cwd: string | null = null
    let createdAtMs: number | null = null
    let updatedAtMs: number | null = null
    const ingest = (lines: readonly string[]): void => {
      for (const line of lines) {
        const parsed = parseAgyLine(line)
        if (!parsed) continue
        if (parsed.cwd && !cwd) cwd = normalizeCwd(parsed.cwd, ctx.platform)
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
    cwd ??= (await agyIndexedFolders(ctx)).get(nativeSessionId.toLowerCase()) ?? null
    return buildPreviewFromTurns(turns, {
      title,
      model,
      cwd,
      createdAtMs: createdAtMs ?? slice.birthtimeMs,
      updatedAtMs: updatedAtMs ?? slice.mtimeMs,
    })
  },

  async extractTurns(ctx, nativeSessionId, hintFile): Promise<DiskReplicaTurn[]> {
    let file = hintFile
    if (!file) {
      const items = await listAgyTranscripts(ctx.configDir, ctx.platform, nativeSessionId)
      file = items[0]?.file
    }
    if (!file) return []
    return readNewestTurns(file, parseAgyLine)
  },
}

export const CORE_CLI_READERS: readonly DiskSessionReader[] = [
  claudeDiskReader,
  codexDiskReader,
  opencodeDiskReader,
  piDiskReader,
  ompDiskReader,
  antigravityDiskReader,
]

export function isCoreDiskHarness(harnessId: HarnessId): boolean {
  return CORE_CLI_READERS.some((r) => r.harnessId === harnessId)
}
