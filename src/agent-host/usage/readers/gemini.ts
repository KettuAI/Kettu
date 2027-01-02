// Gemini CLI local usage log reader:
// Scans `<GEMINI_CLI_HOME|HOME>/.gemini/tmp/<project>/chats/session-*.json(l)` and
// `<mainSessionId>/*.jsonl` subagent transcripts read-only.
// Replays JSONL session logs (supporting $set, $rewindTo, and per-id message upserts), reads
// `.project_root` for project attribution, subtracts cached tokens from Gemini's cache-inclusive
// `input`, and stores `thoughts` in `reasoning` (reported apart from `output`).

import { append } from '@shared/append'
import { existsSync, type Dirent } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { configLocations } from '../../agent-details'
import { getEnv } from '../../find-command'
import { FailedReads } from '../failed-reads'
import { unchanged } from '../lines'
import { readdir, realpath } from '../log-folders'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
} from '../model'

const AGENT_ID: AgentId = 'gemini'
/** Upper size limit per session file (64 MiB) to guard against malformed huge files. */
const MAX_FILE_BYTES = 64 * 1024 * 1024

type JsonRecord = Record<string, unknown>

interface CandidateFile {
  file: string
  projectDir: string | null
  parentSession?: string | null
}

interface PendingFile extends CandidateFile {
  size: number
  mtimeNs: bigint
  insertOnly: boolean
}

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function asObject(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

function mayBeFolder(entry: Dirent): boolean {
  return entry.isDirectory() || entry.isSymbolicLink()
}

export function geminiTmpFolder(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string {
  const folder = configLocations(
    'gemini',
    (name) => getEnv(env, name, platform)?.trim(),
    home,
    platform,
  ).find((item) => item.id === 'folder')?.candidates[0]
  const p = pathApi(platform)
  return p.join(folder ?? p.join(home, '.gemini'), 'tmp')
}

function resolveExtraGeminiRoot(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathApi(platform)
  const resolved = p.resolve(home, trimmed)
  const base = p.basename(resolved)
  if (base === 'tmp' || base === 'chats') return resolved
  const directTmp = p.join(resolved, 'tmp')
  if (existsSync(directTmp)) return directTmp
  const nestedTmp = p.join(resolved, '.gemini', 'tmp')
  if (existsSync(nestedTmp)) return nestedTmp
  return resolved
}

function geminiRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const roots = [geminiTmpFolder(env, home, platform)]
  for (const extra of extraPaths ?? []) {
    const resolved = resolveExtraGeminiRoot(extra, home, platform)
    if (resolved && !roots.includes(resolved)) roots.push(resolved)
  }
  return roots
}

async function readProjectRoot(projectHashDir: string): Promise<string | null> {
  try {
    const text = (await readFile(path.join(projectHashDir, '.project_root'), 'utf8')).trim()
    return text.length > 0 ? text : null
  } catch {
    return null
  }
}

async function listSubagentFolder(
  subDir: string,
  projectDir: string | null,
  parentSession: string,
  log: ScanContext['log'],
): Promise<CandidateFile[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(subDir, { withFileTypes: true })
  } catch (error) {
    if (!isMissing(error)) log('warn', `Could not list ${subDir}: ${(error as Error).message}`)
    return []
  }
  const out: CandidateFile[] = []
  for (const entry of entries) {
    if (entry.isDirectory()) continue
    if (entry.name.endsWith('.jsonl')) {
      out.push({ file: path.join(subDir, entry.name), projectDir, parentSession })
    }
  }
  return out
}

async function listChatsFolder(
  chatsDir: string,
  projectDir: string | null,
  log: ScanContext['log'],
): Promise<CandidateFile[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(chatsDir, { withFileTypes: true })
  } catch (error) {
    if (!isMissing(error)) log('warn', `Could not list ${chatsDir}: ${(error as Error).message}`)
    return []
  }
  const names = new Set(entries.map((entry) => entry.name))
  const out: CandidateFile[] = []
  const subdirs: Dirent[] = []
  for (const entry of entries) {
    if (entry.isDirectory()) {
      subdirs.push(entry)
      continue
    }
    const isSessionFile =
      entry.name.startsWith('session-') &&
      (entry.name.endsWith('.jsonl') || entry.name.endsWith('.json'))
    if (isSessionFile) {
      if (entry.name.endsWith('.jsonl')) {
        out.push({ file: path.join(chatsDir, entry.name), projectDir })
      } else {
        // Migrated sessions leave the legacy .json beside .jsonl; skip the legacy copy.
        const migrated = `${entry.name.slice(0, -5)}.jsonl`
        if (!names.has(migrated)) {
          out.push({ file: path.join(chatsDir, entry.name), projectDir })
        }
      }
      continue
    }
    if (entry.isSymbolicLink()) subdirs.push(entry)
  }
  if (subdirs.length > 0) {
    await Promise.all(
      subdirs.map(async (entry) => {
        const files = await listSubagentFolder(
          path.join(chatsDir, entry.name),
          projectDir,
          entry.name,
          log,
        )
        append(out, files)
      }),
    )
  }
  return out
}

async function listSessions(
  root: string,
  log: ScanContext['log'],
): Promise<CandidateFile[] | null> {
  if (path.basename(root) === 'chats') {
    const parent = path.dirname(root)
    const projectDir = await readProjectRoot(parent)
    try {
      await readdir(root)
    } catch (error) {
      if (isMissing(error)) return null
      throw error
    }
    return listChatsFolder(root, projectDir, log)
  }

  let projectDirs: Dirent[]
  try {
    projectDirs = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }

  const out: CandidateFile[] = []
  await Promise.all(
    projectDirs.filter(mayBeFolder).map(async (entry) => {
      const hashDir = path.join(root, entry.name)
      const chatsDir = path.join(hashDir, 'chats')
      const projectDir = await readProjectRoot(hashDir)
      const files = await listChatsFolder(chatsDir, projectDir, log)
      append(out, files)
    }),
  )
  return out
}

/**
 * Replays a Gemini CLI session document (legacy single JSON object or append-only JSONL record
 * stream with `$set`, `$rewindTo`, and per-id message upserts) into `{ sessionId, messages }`.
 */
export function parseGeminiSessionDocument(
  raw: string,
): { sessionId: string | null; messages: JsonRecord[] } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  let single: JsonRecord | null = null
  try {
    const whole = asObject(JSON.parse(trimmed))
    const set = asObject(whole?.$set)
    const snapshot = nonEmpty(set?.sessionId) && Array.isArray(set?.messages)
    if (whole && (!snapshot || Array.isArray(whole.messages) || nonEmpty(whole.id))) {
      const messages = Array.isArray(whole.messages)
        ? whole.messages.map(asObject).filter((item): item is JsonRecord => item !== null)
        : []
      return { sessionId: nonEmpty(whole.sessionId), messages }
    }
    single = whole
  } catch {
    // Fall through to JSONL replay.
  }

  let sessionId: string | null = null
  const messages: JsonRecord[] = []
  const indexById = new Map<string, number>()
  let sawRecord = false

  const upsert = (msg: JsonRecord): void => {
    const id = nonEmpty(msg.id)
    if (!id) return
    const existing = indexById.get(id)
    if (existing !== undefined) {
      messages[existing] = msg
    } else {
      indexById.set(id, messages.length)
      messages.push(msg)
    }
  }

  const reset = (list: unknown[]): void => {
    messages.length = 0
    indexById.clear()
    for (const item of list) {
      const obj = asObject(item)
      if (obj) upsert(obj)
    }
  }

  const rewindTo = (targetId: string): void => {
    const idx = indexById.get(targetId)
    if (idx === undefined) {
      messages.length = 0
      indexById.clear()
      return
    }
    const removed = messages.splice(idx)
    for (const item of removed) {
      const id = nonEmpty(item.id)
      if (id) indexById.delete(id)
    }
  }

  for (const line of single ? [trimmed] : raw.split('\n')) {
    const text = line.trim()
    if (!text) continue
    let record: JsonRecord | null
    try {
      record = single ?? asObject(JSON.parse(text))
    } catch {
      continue
    }
    if (!record) continue
    sawRecord = true

    const rewindId = nonEmpty(record.$rewindTo)
    if (rewindId) {
      rewindTo(rewindId)
      continue
    }

    if (nonEmpty(record.id)) {
      upsert(record)
      continue
    }

    const setObj = asObject(record.$set)
    if (setObj) {
      const nextSession = nonEmpty(setObj.sessionId)
      if (nextSession) sessionId = nextSession
      if (Array.isArray(setObj.messages)) reset(setObj.messages)
      continue
    }

    const recSession = nonEmpty(record.sessionId)
    if (recSession) {
      sessionId = recSession
      if (Array.isArray(record.messages)) {
        for (const item of record.messages) {
          const obj = asObject(item)
          if (obj) upsert(obj)
        }
      }
    }
  }

  return sawRecord ? { sessionId, messages } : null
}

async function readSessionFile(
  item: PendingFile,
  agentId: AgentId,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const raw = await readFile(item.file, 'utf8')
  const doc = parseGeminiSessionDocument(raw)
  const fallbackAt = Number(item.mtimeNs / 1_000_000n)
  const rows: UsageRow[] = []

  if (doc) {
    const fallbackSession = path.basename(item.file, path.extname(item.file))
    const recordSession = doc.sessionId ?? fallbackSession
    const sessionId = item.parentSession ?? recordSession
    for (let i = 0; i < doc.messages.length; i++) {
      const msg = doc.messages[i]!
      if (msg.type !== 'gemini') continue
      const tokens = asObject(msg.tokens)
      if (!tokens) continue

      const rawInput = count(tokens.input)
      const output = count(tokens.output)
      const cached = count(tokens.cached)
      const thoughts = count(tokens.thoughts)
      if (rawInput === 0 && output === 0 && cached === 0 && thoughts === 0) continue

      // Gemini's prompt input counter includes cached tokens; separate fresh input.
      const cacheRead = Math.min(cached, rawInput > 0 ? rawInput : cached)
      const input = rawInput >= cacheRead ? rawInput - cacheRead : rawInput
      const msgId = nonEmpty(msg.id) ?? `idx-${i}`
      const parsedAt = typeof msg.timestamp === 'string' ? Date.parse(msg.timestamp) : NaN
      const at = Number.isFinite(parsedAt) ? parsedAt : fallbackAt

      rows.push({
        key: `gemini:${recordSession}:${msgId}`,
        ...(item.insertOnly ? { insertOnly: true } : {}),
        source: 'log',
        agentId,
        sessionId,
        project: item.projectDir,
        model: normalizeModel(nonEmpty(msg.model)),
        at,
        input,
        output,
        reasoning: thoughts > 0 ? thoughts : null,
        cacheRead,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 0,
      })
    }
  }

  return {
    rows,
    cursor: {
      id: item.file,
      agentId,
      size: item.size,
      mtimeNs: item.mtimeNs,
      offset: item.size,
      tail: null,
      state: item.parentSession ? 'gemini-subagent-v1' : null,
    },
  }
}

export function createGeminiReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return geminiRoots(env, home, platform, extraPaths)
    },

    forAgent: (id) => createGeminiReader(id),

    async scan(context) {
      const roots = geminiRoots(context.env, context.home, context.platform, context.extraPaths)
      let foundAny = false
      const seenFiles = new Set<string>()
      const candidates: CandidateFile[] = []
      const keyOf = (file: string): string =>
        context.platform === 'win32' ? file.toLowerCase() : file

      for (const root of roots) {
        const listed = await listSessions(root, context.log)
        if (!listed) continue
        foundAny = true
        for (const item of listed) {
          const real = await realpath(item.file).catch(() => path.resolve(item.file))
          const key = keyOf(real)
          if (seenFiles.has(key)) continue
          seenFiles.add(key)
          candidates.push(item)
        }
      }
      if (!foundAny) return false

      const pending: PendingFile[] = []
      await Promise.all(
        candidates.map(async (item) => {
          let info
          try {
            info = await stat(item.file, { bigint: true })
          } catch (error) {
            if (!isMissing(error)) {
              context.log('warn', `Could not check ${item.file}: ${(error as Error).message}`)
            }
            return
          }
          if (!info.isFile()) return
          const size = Number(info.size)
          if (size > MAX_FILE_BYTES) {
            context.log('warn', `Skipping oversized Gemini session file ${item.file}`)
            return
          }
          const rawCursor = context.cursor(item.file)
          const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
          // Recheck unmarked subagent logs once without reclaiming another instance's rows.
          const same = unchanged(cursor, size, info.mtimeNs)
          if (same && (!item.parentSession || cursor?.state !== null)) return
          if (failed.waits(item.file, info)) return
          pending.push({ ...item, size, mtimeNs: info.mtimeNs, insertOnly: same })
        }),
      )

      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.size, 0),
      )

      for (const item of pending) {
        context.signal.throwIfAborted()
        try {
          const parsed = await readSessionFile(item, agentId)
          context.signal.throwIfAborted()
          context.commit(parsed.rows, parsed.cursor)
        } catch (error) {
          if (context.signal.aborted) throw error
          await failed.add(item.file, error)
          context.log('warn', `Could not read ${item.file}: ${(error as Error).message}`)
        }
        context.done(item.size)
      }

      return true
    },
  }
}

export const geminiReader: LogReader = createGeminiReader()
