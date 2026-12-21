// Qwen Code's usage from the `qwen-code.api_response` events it records per model response, for
// its own /stats, under `<runtime>/projects/<sanitized cwd>/chats/`: inline in the session's
// `<session>.jsonl`, or since December 2026 in its `<session>.telemetry.json` sidecar, each a
// `ui_telemetry` system record, archived sessions in `chats/archive/`. <runtime> is
// QWEN_RUNTIME_DIR, else QWEN_HOME, else ~/.qwen. A fork copies the source's records marked with
// `forkedFrom`, which are left out. `input_token_count` includes the cached part; whether the
// thoughts are inside `output_token_count` depends on the provider, settled as Qwen Code does.
// Output accounting adapted from Qwen Code, https://github.com/QwenLM/qwen-code/blob/2ac8c10/packages/core/src/telemetry/gen-ai-usage.ts
// Copyright 2026 Qwen Team. Apache-2.0 License.

import { existsSync, type Dirent } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { getEnv } from '../../find-command'
import { eachLine, openLog, resumeOffset, tailHash, unchanged } from '../lines'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
} from '../model'

const AGENT_ID: AgentId = 'qwen'
/** Lines without it hold no response's usage, so they are never decoded. */
const NEEDLE = '"qwen-code.api_response"'
const TRANSCRIPT = /^[0-9a-fA-F-]{32,36}\.jsonl$/
const TELEMETRY = /^[0-9a-fA-F-]{32,36}\.telemetry\.json$/
/** The providers whose output count already holds the thoughts. */
const THOUGHTS_IN_OUTPUT = new Set([
  'openai',
  'openai-responses',
  'qwen-oauth',
  'qwen-subscription',
])

type JsonRecord = Record<string, unknown>

interface PendingFile {
  file: string
  cursor: FileCursor | null
  bytes: number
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
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

function mayBeFolder(entry: Dirent): boolean {
  return entry.isDirectory() || entry.isSymbolicLink()
}

/** As Qwen Code resolves its folders: `~` is the home, a relative path is taken from it. */
function resolveFolder(raw: string, home: string, p: path.PlatformPath): string {
  if (raw === '~') return home
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return p.join(home, raw.slice(2))
  return p.resolve(home, raw)
}

/** The `projects` folders Qwen Code writes sessions to, and the default one when moved. */
export function qwenProjectsFolders(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string[] {
  const p = pathApi(platform)
  const variable = (name: string): string | null => getEnv(env, name, platform)?.trim() || null
  const qwenHome = variable('QWEN_HOME')
  const global = qwenHome ? resolveFolder(qwenHome, home, p) : p.join(home, '.qwen')
  const runtime = variable('QWEN_RUNTIME_DIR')
  const folders = [p.join(runtime ? resolveFolder(runtime, home, p) : global, 'projects')]
  const fallback = p.join(global, 'projects')
  if (!folders.includes(fallback)) folders.push(fallback)
  return folders
}

function resolveExtraRoot(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathApi(platform)
  const resolved = resolveFolder(trimmed, home, p)
  const base = p.basename(resolved)
  if (base === 'projects' || base === 'chats' || base === 'archive') return resolved
  const nested = p.join(resolved, 'projects')
  return existsSync(nested) ? nested : resolved
}

function qwenRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const roots = qwenProjectsFolders(env, home, platform)
  for (const extra of extraPaths ?? []) {
    const resolved = resolveExtraRoot(extra, home, platform)
    if (resolved && !roots.includes(resolved)) roots.push(resolved)
  }
  return roots
}

async function listChats(chatsDir: string, log: ScanContext['log'], out: string[]): Promise<void> {
  for (const dir of [chatsDir, path.join(chatsDir, 'archive')]) {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (!isMissing(error)) log('warn', `Could not list ${dir}: ${(error as Error).message}`)
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) continue
      if (TRANSCRIPT.test(entry.name) || TELEMETRY.test(entry.name)) {
        out.push(path.join(dir, entry.name))
      }
    }
  }
}

/** The session files under a `projects` folder, a project's folder or a `chats` folder. */
async function listRoot(root: string, log: ScanContext['log']): Promise<string[] | null> {
  let entries: Dirent[]
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
  const files: string[] = []
  const base = path.basename(root)
  if (base === 'chats' || base === 'archive') {
    await listChats(root, log, files)
  } else if (entries.some((entry) => entry.name === 'chats' && mayBeFolder(entry))) {
    await listChats(path.join(root, 'chats'), log, files)
  } else {
    await Promise.all(
      entries
        .filter(mayBeFolder)
        .map((entry) => listChats(path.join(root, entry.name, 'chats'), log, files)),
    )
  }
  return files
}

/** Top-level objects of a line; an interrupted append can glue two records into one line. */
function splitObjects(line: string): string[] {
  const objects: string[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (inString) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
    } else if (c === '{' || c === '[') {
      if (c === '{' && depth === 0) start = i
      depth++
    } else if ((c === '}' || c === ']') && depth > 0) {
      depth--
      if (c === '}' && depth === 0 && start >= 0) {
        objects.push(line.slice(start, i + 1))
        start = -1
      }
    }
  }
  return objects
}

function parseRecords(line: string): JsonRecord[] {
  try {
    const record = asObject(JSON.parse(line))
    return record ? [record] : []
  } catch {
    if (!line.includes('}{')) return []
  }
  const records: JsonRecord[] = []
  for (const text of splitObjects(line)) {
    try {
      const record = asObject(JSON.parse(text))
      if (record) records.push(record)
    } catch {
      // A torn record holds nothing to count.
    }
  }
  return records
}

/** The output with the thoughts counted once: a total in the band both conventions allow decides. */
function outputWithThoughts(
  output: number,
  thoughts: number,
  input: number,
  total: number,
  authType: string | null,
): number {
  const derived = total - input
  if (total > 0 && derived >= output && derived <= output + thoughts) return derived
  return authType !== null && THOUGHTS_IN_OUTPUT.has(authType) ? output : output + thoughts
}

function rowOf(
  record: JsonRecord,
  fileSession: string,
  fallbackAt: number,
  agentId: AgentId,
): UsageRow | null {
  if (record.type !== 'system' || record.subtype !== 'ui_telemetry') return null
  // Copied from the session it was forked from, where it is counted.
  if (Object.hasOwn(record, 'forkedFrom')) return null
  const event = asObject(asObject(record.systemPayload)?.uiEvent)
  if (!event || event['event.name'] !== 'qwen-code.api_response') return null
  const sessionId = nonEmpty(record.sessionId) ?? fileSession
  const identity = nonEmpty(event.execution_id) ?? nonEmpty(record.uuid)
  if (!identity) return null

  const prompt = count(event.input_token_count)
  const cached = count(event.cached_content_token_count)
  // A provider that leaves out the prompt count still reports the cached part of it.
  const promptAll = prompt > 0 ? prompt : cached
  const cacheRead = Math.min(cached, promptAll)
  const input = promptAll - cacheRead
  const candidates = count(event.output_token_count)
  const billed = outputWithThoughts(
    candidates,
    count(event.thoughts_token_count),
    promptAll,
    count(event.total_token_count),
    nonEmpty(event.auth_type),
  )
  const reasoning = billed > candidates ? billed - candidates : null
  const output = reasoning === null ? billed : candidates
  if (input + output + (reasoning ?? 0) + cacheRead === 0) return null

  const eventAt =
    typeof event['event.timestamp'] === 'string' ? Date.parse(event['event.timestamp']) : NaN
  const recordAt = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
  return {
    key: `qwen:${sessionId}:${identity}`,
    source: 'log',
    agentId,
    sessionId,
    project: nonEmpty(record.cwd),
    model: normalizeModel(nonEmpty(event.model)),
    at: Number.isFinite(eventAt) ? eventAt : Number.isFinite(recordAt) ? recordAt : fallbackAt,
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite: 0,
    cacheWrite1h: 0,
    turn: 0,
  }
}

function sessionOfFile(file: string): string {
  const name = path.basename(file)
  return name.endsWith('.telemetry.json')
    ? name.slice(0, -'.telemetry.json'.length)
    : name.slice(0, -'.jsonl'.length)
}

const cursorIdOf = (agentId: AgentId, file: string): string =>
  agentId === AGENT_ID ? file : `${agentId}:${file}`

async function readLog(
  item: PendingFile,
  signal: AbortSignal,
  agentId: AgentId,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const log = await openLog(item.file)
  const start = await resumeOffset(log.source, item.cursor)
  const fallbackAt = Number(log.mtimeNs / 1_000_000n)
  const fileSession = sessionOfFile(item.file)
  const rows: UsageRow[] = []
  const offset = await eachLine(
    log.source,
    start,
    (text) => {
      for (const record of parseRecords(text)) {
        const row = rowOf(record, fileSession, fallbackAt, agentId)
        if (row) rows.push(row)
      }
    },
    { contains: NEEDLE, signal },
  )
  return {
    rows,
    cursor: {
      id: cursorIdOf(agentId, item.file),
      agentId,
      size: log.size,
      mtimeNs: log.mtimeNs,
      offset,
      tail: await tailHash(log.source, offset),
      state: null,
    },
  }
}

export function createQwenReader(agentId: AgentId = AGENT_ID): LogReader {
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return qwenRoots(env, home, platform, extraPaths)
    },

    forAgent: (id) => createQwenReader(id),

    async scan(context) {
      const roots = qwenRoots(context.env, context.home, context.platform, context.extraPaths)
      let foundAny = false
      const seen = new Set<string>()
      const files: string[] = []
      const keyOf = (file: string): string =>
        context.platform === 'win32' ? file.toLowerCase() : file

      for (const root of roots) {
        const listed = await listRoot(root, context.log)
        if (!listed) continue
        foundAny = true
        for (const file of listed) {
          const key = keyOf(await realpath(file).catch(() => path.resolve(file)))
          if (seen.has(key)) continue
          seen.add(key)
          files.push(file)
        }
      }
      if (!foundAny) return false

      const pending: PendingFile[] = []
      await Promise.all(
        files.map(async (file) => {
          let info
          try {
            info = await stat(file, { bigint: true })
          } catch (error) {
            if (!isMissing(error)) {
              context.log('warn', `Could not check ${file}: ${(error as Error).message}`)
            }
            return
          }
          if (!info.isFile()) return
          const size = Number(info.size)
          const rawCursor = context.cursor(cursorIdOf(agentId, file))
          const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
          if (unchanged(cursor, size, info.mtimeNs)) return
          const bytes = cursor && cursor.offset <= size ? size - cursor.offset : size
          pending.push({ file, cursor, bytes })
        }),
      )

      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.bytes, 0),
      )

      for (const item of pending) {
        context.signal.throwIfAborted()
        try {
          const read = await readLog(item, context.signal, agentId)
          context.commit(read.rows, read.cursor)
        } catch (error) {
          if (context.signal.aborted) throw error
          context.log('warn', `Could not read ${item.file}: ${(error as Error).message}`)
        }
        context.done(item.bytes)
      }

      return true
    },
  }
}

export const qwenReader: LogReader = createQwenReader()
