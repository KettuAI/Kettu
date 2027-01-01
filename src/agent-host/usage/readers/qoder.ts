// Qoder and Qoder CN local usage log readers:
// Scans `<QODER_CONFIG_DIR|HOME/.qoder>/projects` and `<QODERCN_CONFIG_DIR|HOME/.qoder-cn>/projects`
// incrementally. Transcripts use Anthropic-shaped assistant records (including nested subagent
// transcripts). Built-in Qoder models and OpenAI-style custom providers report cache-inclusive
// `input_tokens`, while custom providers explicitly configured with `protocol: "anthropic"` report
// fresh `input_tokens`; account credits are never treated as USD cost.

import { existsSync, type Dirent } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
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

const NEEDLE = '"usage"'
const MAX_DEPTH = 4

type QoderEdition = 'qoder' | 'qoder-cn'
type JsonRecord = Record<string, unknown>

interface Message {
  row: UsageRow
  stopped: boolean
}

interface Pending {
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
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

function qoderConfigFolder(
  edition: QoderEdition,
  env: ScanContext['env'],
  home: string,
  platform: Platform,
): string {
  const folder = configLocations(
    edition,
    (name) => getEnv(env, name, platform)?.trim(),
    home,
    platform,
  ).find((item) => item.id === 'folder')?.candidates[0]
  const p = pathApi(platform)
  return folder ?? p.join(home, edition === 'qoder-cn' ? '.qoder-cn' : '.qoder')
}

export function qoderProjectsFolder(
  edition: QoderEdition,
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string {
  const p = pathApi(platform)
  return p.join(qoderConfigFolder(edition, env, home, platform), 'projects')
}

function resolveExtraQoderRoot(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathApi(platform)
  const resolved = p.resolve(home, trimmed)
  if (p.basename(resolved) === 'projects') return resolved
  const nested = p.join(resolved, 'projects')
  return existsSync(nested) ? nested : resolved
}

function qoderRoots(
  edition: QoderEdition,
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const roots = [qoderProjectsFolder(edition, env, home, platform)]
  for (const extra of extraPaths ?? []) {
    const resolved = resolveExtraQoderRoot(extra, home, platform)
    if (resolved && !roots.includes(resolved)) roots.push(resolved)
  }
  return roots
}

/** Reads custom provider protocol declarations (`providerId -> protocol`) from settings.json. */
async function readAnthropicProviderIds(configDir: string): Promise<Set<string>> {
  const ids = new Set<string>()
  try {
    const raw = await readFile(path.join(configDir, 'settings.json'), 'utf8')
    const parsed = asObject(JSON.parse(raw))
    const providers = asObject(parsed?.customProviders) ?? asObject(parsed?.providers)
    if (!providers) return ids
    for (const [id, value] of Object.entries(providers)) {
      const protocol = nonEmpty(asObject(value)?.protocol)?.toLowerCase()
      if (protocol === 'anthropic') ids.add(id)
    }
  } catch {
    // Missing or unreadable settings file defaults to cache-inclusive input semantics.
  }
  return ids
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

function replaces(
  known: Message | undefined,
  stopped: boolean,
  output: number,
  cacheWrite1h: number,
): boolean {
  if (!known) return true
  if (stopped !== known.stopped) return stopped
  if (output !== known.row.output) return output > known.row.output
  return cacheWrite1h > known.row.cacheWrite1h
}

function readLine(
  json: string,
  messages: Map<string, Message>,
  edition: QoderEdition,
  anthropicProviders: ReadonlySet<string>,
  fallbackSession: string,
  fallbackAt: number,
  agentId: AgentId,
): void {
  let line: JsonRecord | null
  try {
    line = asObject(JSON.parse(json))
  } catch {
    return
  }
  if (!line || line.type !== 'assistant' || line.isApiErrorMessage === true) return
  const message = asObject(line.message)
  const usage = asObject(message?.usage)
  if (!message || !usage) return

  const identity = nonEmpty(message.id) ?? nonEmpty(line.requestId) ?? nonEmpty(line.uuid)
  if (!identity) return

  const rawInput = count(usage.input_tokens)
  const output = count(usage.output_tokens)
  const cacheRead = count(usage.cache_read_input_tokens)
  const cacheWrite = count(usage.cache_creation_input_tokens)
  const cacheCreation = asObject(usage.cache_creation)
  const cacheWrite1h = count(cacheCreation?.ephemeral_1h_input_tokens)
  if (rawInput === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return

  const customProviderId = nonEmpty(line.customProviderId)
  const freshInput =
    customProviderId !== null && anthropicProviders.has(customProviderId)
      ? rawInput
      : Math.max(0, rawInput - cacheRead - cacheWrite)

  const rawModel = nonEmpty(message.model) ?? ''
  const strippedModel =
    customProviderId && rawModel.startsWith(`${customProviderId}/`)
      ? rawModel.slice(customProviderId.length + 1)
      : rawModel

  const stopped = typeof message.stop_reason === 'string'
  if (!replaces(messages.get(identity), stopped, output, cacheWrite1h)) return

  const parsedAt = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN
  messages.set(identity, {
    stopped,
    row: {
      key: `${edition}:${identity}`,
      source: 'log',
      agentId,
      sessionId: nonEmpty(line.sessionId) ?? fallbackSession,
      project: nonEmpty(line.cwd),
      model: normalizeModel(strippedModel),
      at: Number.isFinite(parsedAt) ? parsedAt : fallbackAt,
      input: freshInput,
      output,
      reasoning: null,
      cacheRead,
      cacheWrite,
      cacheWrite1h,
      turn: 0,
    },
  })
}

async function readLog(
  file: string,
  cursor: FileCursor | null,
  signal: AbortSignal,
  edition: QoderEdition,
  anthropicProviders: ReadonlySet<string>,
  agentId: AgentId,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const log = await openLog(file)
  const start = await resumeOffset(log.source, cursor)
  const messages = new Map<string, Message>()
  const fallbackSession = path.basename(file, '.jsonl')
  const fallbackAt = Number(log.mtimeNs / 1_000_000n)

  const offset = await eachLine(
    log.source,
    start,
    (json) =>
      readLine(json, messages, edition, anthropicProviders, fallbackSession, fallbackAt, agentId),
    { contains: NEEDLE, signal },
  )

  const rows: UsageRow[] = []
  for (const { row } of messages.values()) {
    if (row.input > 0 || row.output > 0 || row.cacheRead > 0 || row.cacheWrite > 0) rows.push(row)
  }
  return {
    rows,
    cursor: {
      id: file,
      agentId,
      size: log.size,
      mtimeNs: log.mtimeNs,
      offset,
      tail: await tailHash(log.source, offset),
      state: null,
    },
  }
}

export function createQoderReader(edition: QoderEdition, agentId: AgentId = edition): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return qoderRoots(edition, env, home, platform, extraPaths)
    },

    forAgent: (id) => createQoderReader(edition, id),

    async scan(context) {
      const configDir = qoderConfigFolder(edition, context.env, context.home, context.platform)
      const anthropicProviders = await readAnthropicProviderIds(configDir)
      const roots = qoderRoots(
        edition,
        context.env,
        context.home,
        context.platform,
        context.extraPaths,
      )
      let foundAny = false
      const seenFiles = new Set<string>()
      const files: string[] = []
      const keyOf = (file: string): string =>
        context.platform === 'win32' ? file.toLowerCase() : file

      for (const root of roots) {
        const listed = await listLogs(root, context.log)
        if (!listed) continue
        foundAny = true
        for (const file of listed) {
          const real = await realpath(file).catch(() => path.resolve(file))
          const key = keyOf(real)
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
          const read = await readLog(
            item.file,
            item.cursor,
            context.signal,
            edition,
            anthropicProviders,
            agentId,
          )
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

export const qoderReader: LogReader = createQoderReader('qoder')
export const qoderCnReader: LogReader = createQoderReader('qoder-cn')
