// DeepSeek Harness (dsh) local usage log reader:
// Scans `<DSH_HOME|HOME/.dsh>/sessions/<workspace>/<session>/session.*.jsonl(.zstd)`.
// `.jsonl.zstd` files are concatenated independent zstd frames appended per event batch; scans
// RFC 8878 frame boundaries incrementally without failing on a partial trailing frame, then
// decompresses complete frames with Node's built-in `zlib.zstdDecompressSync`.
// Reads `assistant/message` and `compaction/summary` events (fresh input semantics; reasoning is
// included in `outputTokens`).

import { existsSync, type Dirent } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { configLocations } from '../../agent-details'
import { getEnv } from '../../find-command'
import { FailedReads } from '../failed-reads'
import { eachLine, openLog, resumeOffset, tailHash, unchanged } from '../lines'
import { readdir, realpath } from '../log-folders'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
} from '../model'

const AGENT_ID: AgentId = 'deepseek'
const STATE_VERSION = 1
const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MAGIC_MIN = 0x184d2a50
const SKIPPABLE_MAGIC_MAX = 0x184d2a5f

type JsonRecord = Record<string, unknown>

interface DshCursorState {
  v: typeof STATE_VERSION
  sessionId: string
  project: string | null
}

interface CandidateFile {
  file: string
  sessionId: string
  compressed: boolean
}

interface PendingFile extends CandidateFile {
  cursor: FileCursor | null
  size: number
  mtimeNs: bigint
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

function restoreState(raw: string | null): DshCursorState | null {
  if (!raw) return null
  try {
    const parsed = asObject(JSON.parse(raw))
    if (!parsed || parsed.v !== STATE_VERSION || typeof parsed.sessionId !== 'string') return null
    return {
      v: STATE_VERSION,
      sessionId: parsed.sessionId,
      project: typeof parsed.project === 'string' ? parsed.project : null,
    }
  } catch {
    return null
  }
}

export function deepseekSessionsFolder(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string {
  const folder = configLocations(
    'deepseek',
    (name) => getEnv(env, name, platform)?.trim(),
    home,
    platform,
  ).find((item) => item.id === 'folder')?.candidates[0]
  const p = pathApi(platform)
  return p.join(folder ?? p.join(home, '.dsh'), 'sessions')
}

function resolveExtraDeepseekRoot(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathApi(platform)
  const resolved = p.resolve(home, trimmed)
  if (p.basename(resolved) === 'sessions') return resolved
  const nested = p.join(resolved, 'sessions')
  return existsSync(nested) ? nested : resolved
}

function deepseekRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const roots = [deepseekSessionsFolder(env, home, platform)]
  for (const extra of extraPaths ?? []) {
    const resolved = resolveExtraDeepseekRoot(extra, home, platform)
    if (resolved && !roots.includes(resolved)) roots.push(resolved)
  }
  return roots
}

const mayBeFolder = (entry: Dirent): boolean => entry.isDirectory() || entry.isSymbolicLink()

function isSessionLog(name: string): boolean {
  return name.startsWith('session.') && (name.endsWith('.jsonl') || name.endsWith('.jsonl.zstd'))
}

async function listEntries(folder: string, log: ScanContext['log']): Promise<Dirent[]> {
  try {
    return await readdir(folder, { withFileTypes: true })
  } catch (error) {
    if (!isMissing(error)) log('warn', `Could not list ${folder}: ${(error as Error).message}`)
    return []
  }
}

async function listLogs(root: string, log: ScanContext['log']): Promise<CandidateFile[] | null> {
  let workspaces: Dirent[]
  try {
    workspaces = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }

  const out: CandidateFile[] = []
  await Promise.all(
    workspaces.filter(mayBeFolder).map(async (workspace) => {
      const wsDir = path.join(root, workspace.name)
      for (const session of await listEntries(wsDir, log)) {
        if (!mayBeFolder(session)) continue
        const sessDir = path.join(wsDir, session.name)
        for (const entry of await listEntries(sessDir, log)) {
          if (entry.isDirectory() || !isSessionLog(entry.name)) continue
          out.push({
            file: path.join(sessDir, entry.name),
            sessionId: session.name,
            compressed: entry.name.endsWith('.zstd'),
          })
        }
      }
    }),
  )
  return out
}

/**
 * Scans concatenated RFC 8878 zstd frames inside `buffer` without decompressing.
 * Returns complete frame byte ranges `[start, end)` and whether the buffer begins at a valid
 * frame boundary (false indicates the file was rewritten rather than appended).
 */
export function scanZstdFrames(buffer: Buffer): {
  frames: [number, number][]
  boundaryOk: boolean
} {
  const frames: [number, number][] = []
  if (buffer.length === 0) return { frames, boundaryOk: true }
  if (buffer.length < 4) return { frames, boundaryOk: false }
  const firstMagic = buffer.readUInt32LE(0)
  const isFrameMagic = (m: number): boolean =>
    m === ZSTD_MAGIC || (m >= SKIPPABLE_MAGIC_MIN && m <= SKIPPABLE_MAGIC_MAX)
  if (!isFrameMagic(firstMagic)) return { frames, boundaryOk: false }

  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) break
    const magic = buffer.readUInt32LE(offset)
    offset += 4

    // Skippable frame: 4-byte magic + 4-byte payload size + payload.
    if (magic >= SKIPPABLE_MAGIC_MIN && magic <= SKIPPABLE_MAGIC_MAX) {
      if (buffer.length - offset < 4) break
      const skipSize = buffer.readUInt32LE(offset)
      offset += 4
      if (buffer.length - offset < skipSize) break
      offset += skipSize
      continue
    }

    if (magic !== ZSTD_MAGIC) break
    if (offset >= buffer.length) break
    const descriptor = buffer[offset++]!
    // Reserved bits (3 and 4) must be zero.
    if ((descriptor & 0x18) !== 0) break

    const contentSizeFlag = descriptor >> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const hasChecksum = (descriptor & 0x04) !== 0
    const dictFlag = descriptor & 0x03
    const dictBytes = dictFlag === 3 ? 4 : dictFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const windowBytes = singleSegment ? 0 : 1
    const headerTail = windowBytes + dictBytes + contentSizeBytes
    if (buffer.length - offset < headerTail) break
    offset += headerTail

    let complete = false
    for (;;) {
      if (buffer.length - offset < 3) break
      const blockHeader = buffer[offset]! | (buffer[offset + 1]! << 8) | (buffer[offset + 2]! << 16)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) break // Reserved block type.
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) break
      offset += payloadBytes
      if (lastBlock) {
        if (hasChecksum) {
          if (buffer.length - offset < 4) break
          offset += 4
        }
        complete = true
        break
      }
    }
    if (!complete) break
    frames.push([start, offset])
  }

  return { frames, boundaryOk: true }
}

function mayMatter(line: string): boolean {
  return (
    line.includes('"assistant/message"') ||
    line.includes('"compaction/summary"') ||
    line.includes('"type":"session"')
  )
}

function parseLine(
  text: string,
  state: DshCursorState,
  fallbackAt: number,
  agentId: AgentId,
): UsageRow | null {
  if (!mayMatter(text)) return null
  let record: JsonRecord | null
  try {
    record = asObject(JSON.parse(text))
  } catch {
    return null
  }
  if (!record) return null

  if (record.type === 'session') {
    const id = nonEmpty(record.id)
    if (id) state.sessionId = id
    const cwd = nonEmpty(record.cwd)
    if (cwd) state.project = cwd
    return null
  }

  const data = asObject(record.data)
  if (!data) return null

  const timeRaw = record.time
  const parsedTime =
    typeof timeRaw === 'number' && Number.isFinite(timeRaw) && timeRaw > 0
      ? timeRaw < 1e12
        ? Math.trunc(timeRaw * 1000)
        : Math.trunc(timeRaw)
      : typeof timeRaw === 'string'
        ? Date.parse(timeRaw)
        : NaN
  const at = Number.isFinite(parsedTime) ? parsedTime : fallbackAt

  if (record.type === 'assistant/message') {
    const usage = asObject(data.usage)
    if (!usage) return null
    const input = count(usage.inputTokens)
    const output = count(usage.outputTokens)
    const cacheRead = count(usage.cacheReadTokens)
    const cacheWrite = count(usage.cacheWriteTokens)
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null

    const msg = asObject(data.message)
    const source = asObject(msg?.source)
    const rawModel = nonEmpty(source?.model) ?? nonEmpty(data.model)
    const msgId = nonEmpty(msg?.id)
    const turn = typeof data.turn === 'number' ? data.turn : 0
    const step = typeof data.step === 'number' ? data.step : 0
    const identity = msgId ?? `${state.sessionId}:t${turn}:s${step}:${at}`

    return {
      key: `deepseek:${identity}`,
      source: 'log',
      agentId,
      sessionId: state.sessionId,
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

  if (record.type === 'compaction/summary') {
    const usage = asObject(data.usage)
    if (!usage) return null
    const input = count(usage.inputTokens)
    const output = count(usage.outputTokens)
    const cacheRead = count(usage.cacheReadTokens)
    const cacheWrite = count(usage.cacheWriteTokens)
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null

    const compactionId = nonEmpty(data.compactionId) ?? `${state.sessionId}:${at}`
    return {
      key: `deepseek:compact:${compactionId}`,
      source: 'log',
      agentId,
      sessionId: state.sessionId,
      project: state.project,
      model: normalizeModel(nonEmpty(data.model)),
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

  return null
}

async function readCompressedLog(
  item: PendingFile,
  signal: AbortSignal,
  agentId: AgentId,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const readFrom = async (startOffset: number): Promise<Buffer> => {
    const handle = await open(item.file, 'r')
    try {
      const len = Math.max(0, item.size - startOffset)
      if (len === 0) return Buffer.alloc(0)
      const buf = Buffer.allocUnsafe(len)
      let pos = 0
      while (pos < len) {
        signal.throwIfAborted()
        const { bytesRead } = await handle.read(buf, pos, len - pos, startOffset + pos)
        if (bytesRead === 0) return buf.subarray(0, pos)
        pos += bytesRead
      }
      return buf
    } finally {
      await handle.close()
    }
  }

  let state =
    item.cursor && item.cursor.offset > 0 && item.cursor.offset <= item.size
      ? restoreState(item.cursor.state)
      : null
  let start = state ? item.cursor!.offset : 0
  if (!state) {
    state = { v: STATE_VERSION, sessionId: item.sessionId, project: null }
  }

  let tail = await readFrom(start)
  let scanned = scanZstdFrames(tail)
  if (!scanned.boundaryOk && start > 0) {
    start = 0
    state = { v: STATE_VERSION, sessionId: item.sessionId, project: null }
    tail = await readFrom(0)
    scanned = scanZstdFrames(tail)
  }

  const fallbackAt = Number(item.mtimeNs / 1_000_000n)
  const rows: UsageRow[] = []
  let nextOffset = start

  for (const [frameStart, frameEnd] of scanned.frames) {
    signal.throwIfAborted()
    const decompressed = zstdDecompressSync(tail.subarray(frameStart, frameEnd)).toString('utf8')
    for (const line of decompressed.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const row = parseLine(trimmed, state, fallbackAt, agentId)
      if (row) rows.push(row)
    }
    nextOffset = start + frameEnd
  }

  return {
    rows,
    cursor: {
      id: item.file,
      agentId,
      size: item.size,
      mtimeNs: item.mtimeNs,
      offset: nextOffset,
      tail: null,
      state: JSON.stringify(state),
    },
  }
}

async function readPlainLog(
  item: PendingFile,
  signal: AbortSignal,
  agentId: AgentId,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const log = await openLog(item.file)
  let start = await resumeOffset(log.source, item.cursor)
  let state = start > 0 ? restoreState(item.cursor?.state ?? null) : null
  if (!state) {
    start = 0
    state = { v: STATE_VERSION, sessionId: item.sessionId, project: null }
  }
  const fallbackAt = Number(log.mtimeNs / 1_000_000n)
  const rows: UsageRow[] = []

  const offset = await eachLine(
    log.source,
    start,
    (text) => {
      const row = parseLine(text, state, fallbackAt, agentId)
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

export function createDeepseekReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return deepseekRoots(env, home, platform, extraPaths)
    },

    forAgent: (id) => createDeepseekReader(id),

    async scan(context) {
      const roots = deepseekRoots(context.env, context.home, context.platform, context.extraPaths)
      let foundAny = false
      const seenFiles = new Set<string>()
      const candidates: CandidateFile[] = []
      const keyOf = (file: string): string =>
        context.platform === 'win32' ? file.toLowerCase() : file

      for (const root of roots) {
        const listed = await listLogs(root, context.log)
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
          pending.push({ ...item, cursor, size, mtimeNs: info.mtimeNs, bytes })
        }),
      )

      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.bytes, 0),
      )

      for (const item of pending) {
        context.signal.throwIfAborted()
        try {
          const read = item.compressed
            ? await readCompressedLog(item, context.signal, agentId)
            : await readPlainLog(item, context.signal, agentId)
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

export const deepseekReader: LogReader = createDeepseekReader()
