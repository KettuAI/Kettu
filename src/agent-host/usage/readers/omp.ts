// Oh My Pi (omp) local usage log reader:
// Scans `<PI_CODING_AGENT_SESSION_DIR | OMP_CODING_AGENT_DIR/sessions | HOME/.omp/agent/sessions>`
// for session JSONL files using the Pi session format. When sharing `PI_CODING_AGENT_SESSION_DIR`
// with Pi, only claims files opening with Oh My Pi's `{"type":"title",...}` slot so Pi and Oh My
// Pi never double-count the same transcript.

import { existsSync, openSync, readSync, closeSync, type Dirent } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { getEnv } from '../../find-command'
import { pathKey } from '../../paths'
import { piSessionsLocation } from '../../pi/session-files'
import {
  parsePiSessionHeader,
  parsePiTimes,
  parsePiUsage,
  piModelName,
  sessionIdFromPiFile,
} from '../../pi/usage'
import { FailedReads } from '../failed-reads'
import { eachLine, openLog, resumeOffset, tailHash, unchanged } from '../lines'
import { canonicalLocationKey } from '../locations'
import { readdir, realpath } from '../log-folders'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
} from '../model'

const AGENT_ID: AgentId = 'omp'
const STATE_VERSION = 1
/** Maximum folder depth both Pi and Oh My Pi logs are listed to. */
const MAX_DEPTH = 3
const TITLE_PROBE_BYTES = 4096

interface OmpCursorState {
  v: typeof STATE_VERSION
  sessionId: string | null
  project: string | null
  model: string | null
}

interface Pending {
  file: string
  cursor: FileCursor | null
  bytes: number
}

type Rec = Record<string, unknown>

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function asObject(value: unknown): Rec | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : null
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : null
}

function restoreState(raw: string | null): OmpCursorState | null {
  if (!raw) return null
  try {
    const parsed = asObject(JSON.parse(raw))
    if (!parsed || parsed.v !== STATE_VERSION) return null
    return {
      v: STATE_VERSION,
      sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : null,
      project: typeof parsed.project === 'string' ? parsed.project : null,
      model: typeof parsed.model === 'string' ? parsed.model : null,
    }
  } catch {
    return null
  }
}

/** Checks whether a JSONL file opens with Oh My Pi's `{"type":"title",...}` slot line. */
export function opensWithOmpTitleSlot(file: string): boolean {
  let fd: number | null = null
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.allocUnsafe(TITLE_PROBE_BYTES)
    const bytesRead = readSync(fd, buf, 0, TITLE_PROBE_BYTES, 0)
    if (bytesRead <= 0) return false
    const slice = buf.subarray(0, bytesRead)
    const newline = slice.indexOf(0x0a)
    const firstLine = (newline >= 0 ? slice.subarray(0, newline) : slice).toString('utf8').trim()
    if (!firstLine.startsWith('{')) return false
    const parsed = asObject(JSON.parse(firstLine))
    return parsed?.type === 'title'
  } catch {
    return false
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/** Compares log paths without case on Windows and macOS, whose file systems ignore it by default. */
export function logPathKey(file: string, platform: Platform): string {
  const key = pathKey(file, platform)
  return platform === 'darwin' ? key.toLowerCase() : key
}

/**
 * Tells whether the other harness lists a file too, being within the depth it reads of one of its
 * folders. Such a file belongs to Oh My Pi when it opens with a title slot, and to Pi otherwise.
 */
export async function peerListing(
  context: Pick<ScanContext, 'home' | 'platform' | 'peerPaths'>,
  primary: string,
): Promise<(key: string) => boolean> {
  const { home, platform } = context
  const roots = await Promise.all(
    [primary, ...(context.peerPaths ?? [])].map(async (root) =>
      logPathKey(await canonicalLocationKey(root, home, platform), platform),
    ),
  )
  return (key) => listsLog(roots, key, platform)
}

/** Whether a file lies within the depth both harnesses list of one of these folders, by path key. */
export function listsLog(roots: readonly string[], key: string, platform: Platform): boolean {
  const p = pathApi(platform)
  return roots.some((root) => {
    const relative = p.relative(root, key)
    if (relative === '' || p.isAbsolute(relative)) return false
    const segments = relative.split(p.sep)
    return segments[0] !== '..' && segments.length - 1 <= MAX_DEPTH
  })
}

export function ompSessionsFolder(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string {
  const p = pathApi(platform)
  const sharedSessionDir = getEnv(env, 'PI_CODING_AGENT_SESSION_DIR', platform)?.trim()
  if (sharedSessionDir) return p.resolve(home, sharedSessionDir)
  const customAgentDir = getEnv(env, 'OMP_CODING_AGENT_DIR', platform)?.trim()
  if (customAgentDir) return p.join(p.resolve(home, customAgentDir), 'sessions')
  return p.join(home, '.omp', 'agent', 'sessions')
}

function resolveExtraOmpRoot(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathApi(platform)
  const resolved = p.resolve(home, trimmed)
  if (p.basename(resolved) === 'sessions') return resolved
  const agentSessions = p.join(resolved, 'agent', 'sessions')
  if (existsSync(agentSessions)) return agentSessions
  const directSessions = p.join(resolved, 'sessions')
  if (existsSync(directSessions)) return directSessions
  return resolved
}

function ompRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const roots = [ompSessionsFolder(env, home, platform)]
  for (const extra of extraPaths ?? []) {
    const resolved = resolveExtraOmpRoot(extra, home, platform)
    if (resolved && !roots.includes(resolved)) roots.push(resolved)
  }
  return roots
}

async function listLogs(root: string, log: ScanContext['log']): Promise<string[] | null> {
  let rootEntries: Dirent[]
  try {
    rootEntries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }

  const files: string[] = []
  const visited = new Set<string>()
  const rootReal = await realpath(root).catch(() => path.resolve(root))
  visited.add(rootReal)

  const walk = async (dir: string, entries: Dirent[], depth: number): Promise<void> => {
    const subdirs: string[] = []
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.name.endsWith('.jsonl') && !entry.isDirectory()) {
        files.push(full)
        continue
      }
      if (depth >= MAX_DEPTH) continue
      if (entry.isDirectory() || entry.isSymbolicLink()) subdirs.push(full)
    }
    await Promise.all(
      subdirs.map(async (sub) => {
        let info
        try {
          info = await stat(sub)
        } catch (error) {
          if (!isMissing(error)) log('warn', `Could not check ${sub}: ${(error as Error).message}`)
          return
        }
        if (!info.isDirectory()) return
        const real = await realpath(sub).catch(() => path.resolve(sub))
        if (visited.has(real)) return
        visited.add(real)
        let children: Dirent[]
        try {
          children = await readdir(sub, { withFileTypes: true })
        } catch (error) {
          if (!isMissing(error)) log('warn', `Could not list ${sub}: ${(error as Error).message}`)
          return
        }
        await walk(sub, children, depth + 1)
      }),
    )
  }

  await walk(root, rootEntries, 0)
  return files
}

function mayCarryUsageOrMeta(line: string): boolean {
  return line.includes('"usage"') || line.includes('"model_change"') || line.includes('"session"')
}

function readRecord(
  record: Rec,
  state: OmpCursorState,
  file: string,
  lineEnd: number,
  fallbackAt: number,
  agentId: AgentId,
): UsageRow | null {
  const header = parsePiSessionHeader(record)
  if (header) {
    if (header.id) state.sessionId = header.id
    state.project = header.cwd
    return null
  }

  if (record.type === 'model_change') {
    const nextModel = piModelName(record.modelId) ?? piModelName(record.model)
    if (nextModel) state.model = nextModel
    return null
  }

  if (record.type === 'message') {
    const message = asObject(record.message)
    if (!message || message.role !== 'assistant') return null
    const parsed = parsePiUsage(message.usage)
    if (!parsed || !parsed.hasTokens) return null

    const rawModel = piModelName(message.model) ?? state.model
    const times = parsePiTimes(record.timestamp, message.timestamp, message.durationMs)
    const at = times.at ?? fallbackAt
    const entryId = nonEmpty(record.id)
    const key = entryId ? `omp:${entryId}:${at}` : `omp:line:${state.sessionId ?? file}:${lineEnd}`

    return {
      key,
      source: 'log',
      agentId,
      sessionId: state.sessionId,
      project: state.project,
      model: rawModel ? normalizeModel(rawModel) : '',
      at,
      input: parsed.input ?? 0,
      output: parsed.output ?? 0,
      reasoning: null,
      cacheRead: parsed.cacheRead ?? 0,
      cacheWrite: parsed.cacheWrite ?? 0,
      cacheWrite1h: 0,
      turn: 0,
      cost: parsed.cost,
    }
  }

  if (record.type === 'usage') {
    const parsed = parsePiUsage(record.usage ?? record)
    if (!parsed || !parsed.hasTokens) return null
    const rawModel = piModelName(record.model) ?? piModelName(record.modelId) ?? state.model
    const times = parsePiTimes(record.timestamp, null, record.durationMs)
    const at = times.at ?? fallbackAt
    const entryId = nonEmpty(record.id)
    const key = entryId
      ? `omp:u:${entryId}:${at}`
      : `omp:u:line:${state.sessionId ?? file}:${lineEnd}`

    return {
      key,
      source: 'log',
      agentId,
      sessionId: state.sessionId,
      project: state.project,
      model: rawModel ? normalizeModel(rawModel) : '',
      at,
      input: parsed.input ?? 0,
      output: parsed.output ?? 0,
      reasoning: null,
      cacheRead: parsed.cacheRead ?? 0,
      cacheWrite: parsed.cacheWrite ?? 0,
      cacheWrite1h: 0,
      turn: 0,
      cost: parsed.cost,
    }
  }

  return null
}

async function readLog(
  file: string,
  cursor: FileCursor | null,
  signal: AbortSignal,
  agentId: AgentId,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const log = await openLog(file)
  let start = await resumeOffset(log.source, cursor)
  let state = start > 0 ? restoreState(cursor?.state ?? null) : null
  if (!state) {
    start = 0
    state = {
      v: STATE_VERSION,
      sessionId: sessionIdFromPiFile(file),
      project: null,
      model: null,
    }
  }

  const fallbackAt = Number(log.mtimeNs / 1_000_000n)
  const rows: UsageRow[] = []

  const offset = await eachLine(
    log.source,
    start,
    (text, lineEnd) => {
      if (!mayCarryUsageOrMeta(text)) return
      let record: Rec | null
      try {
        record = asObject(JSON.parse(text))
      } catch {
        return
      }
      if (!record) return
      const row = readRecord(record, state, file, lineEnd, fallbackAt, agentId)
      if (row) rows.push(row)
    },
    { signal },
  )

  return {
    rows,
    cursor: {
      id: file,
      agentId,
      size: log.size,
      mtimeNs: log.mtimeNs,
      offset,
      tail: await tailHash(log.source, offset),
      state: JSON.stringify(state),
    },
  }
}

export function createOmpReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return ompRoots(env, home, platform, extraPaths)
    },

    forAgent: (id) => createOmpReader(id),

    async rowKeys(file, signal) {
      return (await readLog(file, null, signal, agentId)).rows.map((row) => row.key)
    },

    async scan(context) {
      const roots = ompRoots(context.env, context.home, context.platform, context.extraPaths)
      const piPrimary = piSessionsLocation(context.env, context.home, context.platform)
      const listedByPi = await peerListing(context, piPrimary)

      let foundAny = false
      const seenFiles = new Set<string>()
      const files: string[] = []
      const keyOf = (file: string): string => logPathKey(file, context.platform)

      for (const root of roots) {
        const listed = await listLogs(root, context.log)
        if (!listed) continue
        foundAny = true
        const rootReal = await realpath(root).catch(() => path.resolve(root))
        for (const file of listed) {
          const real = await realpath(file).catch(() => path.resolve(file))
          const key = keyOf(real)
          const listedKey = keyOf(path.join(rootReal, path.relative(root, file)))
          if ((listedByPi(key) || listedByPi(listedKey)) && !opensWithOmpTitleSlot(file)) continue
          if (seenFiles.has(key)) continue
          seenFiles.add(key)
          files.push(file)
        }
      }
      if (!foundAny) return false

      const pending: Pending[] = []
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
          const rawCursor = context.cursor(file)
          const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
          if (unchanged(cursor, size, info.mtimeNs)) return
          if (failed.waits(file, info)) return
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
          const read = await readLog(item.file, item.cursor, context.signal, agentId)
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

export const ompReader: LogReader = createOmpReader()
