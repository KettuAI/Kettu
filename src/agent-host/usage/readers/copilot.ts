// GitHub Copilot CLI local usage log reader:
// Scans `<COPILOT_HOME|HOME/.copilot>/session-state/*/events.jsonl` incrementally for
// `session.usage_record` events. Extracts fresh input from `copilotUsage.tokenDetails` when
// present, otherwise subtracts cache reads/writes from cache-inclusive `inputTokens`.

import { existsSync, type Dirent } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { configLocations } from '../../agent-details'
import { getEnv } from '../../find-command'
import { FailedReads } from '../failed-reads'
import { eachLine, openLog, resumeOffset, tailHash, unchanged } from '../lines'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
} from '../model'

const AGENT_ID: AgentId = 'copilot'
const STATE_VERSION = 1

type JsonRecord = Record<string, unknown>

interface CopilotCursorState {
  v: typeof STATE_VERSION
  project: string | null
  selectedModel: string | null
}

interface CandidateFile {
  file: string
  sessionId: string
}

interface PendingFile extends CandidateFile {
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
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

function restoreState(raw: string | null): CopilotCursorState | null {
  if (!raw) return null
  try {
    const parsed = asObject(JSON.parse(raw))
    if (!parsed || parsed.v !== STATE_VERSION) return null
    return {
      v: STATE_VERSION,
      project: typeof parsed.project === 'string' ? parsed.project : null,
      selectedModel: typeof parsed.selectedModel === 'string' ? parsed.selectedModel : null,
    }
  } catch {
    return null
  }
}

export function copilotSessionsFolder(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string {
  const folder = configLocations(
    'copilot',
    (name) => getEnv(env, name, platform)?.trim(),
    home,
    platform,
  ).find((item) => item.id === 'folder')?.candidates[0]
  const p = pathApi(platform)
  return p.join(folder ?? p.join(home, '.copilot'), 'session-state')
}

function resolveExtraCopilotRoot(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathApi(platform)
  const resolved = p.resolve(home, trimmed)
  if (p.basename(resolved) === 'session-state') return resolved
  const nested = p.join(resolved, 'session-state')
  return existsSync(nested) ? nested : resolved
}

function copilotRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const roots = [copilotSessionsFolder(env, home, platform)]
  for (const extra of extraPaths ?? []) {
    const resolved = resolveExtraCopilotRoot(extra, home, platform)
    if (resolved && !roots.includes(resolved)) roots.push(resolved)
  }
  return roots
}

async function listEvents(root: string, log: ScanContext['log']): Promise<CandidateFile[] | null> {
  let entries: Dirent[]
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
  const files: CandidateFile[] = []
  for (const entry of entries) {
    if (entry.name === '.session-operation-locks') continue
    const full = path.join(root, entry.name)
    if (!entry.isDirectory() && entry.name === 'events.jsonl') {
      files.push({ file: full, sessionId: path.basename(root) })
      continue
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const eventsFile = path.join(full, 'events.jsonl')
    try {
      const info = await stat(eventsFile)
      if (info.isFile()) {
        files.push({ file: eventsFile, sessionId: entry.name })
      }
    } catch (error) {
      if (!isMissing(error)) {
        log('warn', `Could not check ${eventsFile}: ${(error as Error).message}`)
      }
    }
  }
  return files
}

function detailCount(usage: JsonRecord, kind: string): number | null {
  const copilotUsage = asObject(usage.copilotUsage)
  const details = copilotUsage?.tokenDetails
  if (!Array.isArray(details)) return null
  for (const rawItem of details) {
    const item = asObject(rawItem)
    if (item?.tokenType === kind) return count(item.tokenCount)
  }
  return null
}

function mayMatter(line: string): boolean {
  return (
    line.includes('"session.usage_record"') ||
    line.includes('"session.start"') ||
    line.includes('"session.resume"') ||
    line.includes('"session.model_change"')
  )
}

function parseLine(
  text: string,
  sessionId: string,
  state: CopilotCursorState,
  lineEnd: number,
  fallbackAt: number,
  agentId: AgentId,
): UsageRow | null {
  if (!mayMatter(text)) return null
  let event: JsonRecord | null
  try {
    event = asObject(JSON.parse(text))
  } catch {
    return null
  }
  if (!event) return null
  const type = event.type
  const data = asObject(event.data)
  if (!data) return null

  if (type === 'session.start' || type === 'session.resume') {
    const selected = nonEmpty(data.selectedModel)
    if (selected) state.selectedModel = selected
    const ctxObj = asObject(data.context)
    const cwd = nonEmpty(data.cwd) ?? nonEmpty(ctxObj?.cwd) ?? nonEmpty(ctxObj?.workingDirectory)
    if (cwd) state.project = cwd
    return null
  }

  if (type === 'session.model_change') {
    const nextModel = nonEmpty(data.newModel)
    if (nextModel) state.selectedModel = nextModel
    return null
  }

  if (type !== 'session.usage_record') return null
  const usage = asObject(data.usage)
  if (!usage) return null

  const cacheRead = detailCount(usage, 'cache_read') ?? count(usage.cacheReadTokens)
  const cacheWrite = detailCount(usage, 'cache_write') ?? count(usage.cacheWriteTokens)
  const input =
    detailCount(usage, 'input') ?? Math.max(0, count(usage.inputTokens) - cacheRead - cacheWrite)
  const output = detailCount(usage, 'output') ?? count(usage.outputTokens)
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null

  const accounting = asObject(usage.accounting)
  const seq =
    typeof accounting?.sequence === 'number' && Number.isSafeInteger(accounting.sequence)
      ? accounting.sequence
      : null
  const identity = nonEmpty(event.id) ?? (seq !== null ? `seq${seq}` : `line${lineEnd}`)
  const parsedAt = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN
  const at = Number.isFinite(parsedAt) ? parsedAt : fallbackAt
  const rawModel = nonEmpty(usage.model) ?? state.selectedModel

  return {
    key: `copilot:${sessionId}:${identity}`,
    source: 'log',
    agentId,
    sessionId,
    project: state.project,
    model: normalizeModel(rawModel),
    at,
    input,
    output,
    reasoning: null,
    cacheRead,
    cacheWrite,
    cacheWrite1h: 0,
    turn: 0,
  }
}

async function readLog(
  item: PendingFile,
  signal: AbortSignal,
  agentId: AgentId,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const log = await openLog(item.file)
  let start = await resumeOffset(log.source, item.cursor)
  let state = start > 0 ? restoreState(item.cursor?.state ?? null) : null
  if (!state) {
    start = 0
    state = { v: STATE_VERSION, project: null, selectedModel: null }
  }
  const fallbackAt = Number(log.mtimeNs / 1_000_000n)
  const rows: UsageRow[] = []

  const offset = await eachLine(
    log.source,
    start,
    (text, lineEnd) => {
      const row = parseLine(text, item.sessionId, state, lineEnd, fallbackAt, agentId)
      if (row) rows.push(row)
    },
    { signal },
  )

  return {
    rows,
    cursor: {
      id: item.file,
      agentId,
      size: log.size,
      mtimeNs: log.mtimeNs,
      offset,
      tail: await tailHash(log.source, offset),
      state: JSON.stringify(state),
    },
  }
}

export function createCopilotReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return copilotRoots(env, home, platform, extraPaths)
    },

    forAgent: (id) => createCopilotReader(id),

    async scan(context) {
      const roots = copilotRoots(context.env, context.home, context.platform, context.extraPaths)
      let foundAny = false
      const seenFiles = new Set<string>()
      const candidates: CandidateFile[] = []
      const keyOf = (file: string): string =>
        context.platform === 'win32' ? file.toLowerCase() : file

      for (const root of roots) {
        const listed = await listEvents(root, context.log)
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
          const rawCursor = context.cursor(item.file)
          const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
          if (unchanged(cursor, size, info.mtimeNs)) return
          if (failed.waits(item.file, info)) return
          const bytes = cursor && cursor.offset <= size ? size - cursor.offset : size
          pending.push({ ...item, cursor, bytes })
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
          await failed.add(item.file, error)
          context.log('warn', `Could not read ${item.file}: ${(error as Error).message}`)
        }
        context.done(item.bytes)
      }

      return true
    },
  }
}

export const copilotReader: LogReader = createCopilotReader()
