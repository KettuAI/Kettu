// CodeBuddy CLI local usage log reader:
// Scans `<CODEBUDDY_CONFIG_DIR|HOME/.codebuddy>/projects/<project>/<session>.jsonl` and
// `<session>/subagents/*.jsonl` incrementally. Normalizes OpenAI-style `providerData.rawUsage`
// (and fallback `providerData.usage`) into cache-excluded fresh input; completion tokens already
// include thinking tokens.

import { existsSync, type Dirent } from 'node:fs'
import { stat } from 'node:fs/promises'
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

const AGENT_ID: AgentId = 'codebuddy'
const NEEDLE = '"providerData"'

type JsonRecord = Record<string, unknown>

interface CandidateFile {
  file: string
  parentSession: string | null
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

function parseTimestamp(value: unknown, fallbackAt: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value)
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallbackAt
}

function stripCustomPrefix(model: string): string {
  const colon = model.indexOf(':')
  if (colon > 0) {
    const prefix = model.slice(0, colon)
    const rest = model.slice(colon + 1).trim()
    if (prefix.startsWith('custom-') && rest.length > 0) return rest
  }
  return model
}

export function codebuddyProjectsFolder(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string {
  const folder = configLocations(
    'codebuddy',
    (name) => getEnv(env, name, platform)?.trim(),
    home,
    platform,
  ).find((item) => item.id === 'folder')?.candidates[0]
  const p = pathApi(platform)
  return p.join(folder ?? p.join(home, '.codebuddy'), 'projects')
}

function resolveExtraCodebuddyRoot(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathApi(platform)
  const resolved = p.resolve(home, trimmed)
  if (p.basename(resolved) === 'projects') return resolved
  const nested = p.join(resolved, 'projects')
  return existsSync(nested) ? nested : resolved
}

function codebuddyRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const roots = [codebuddyProjectsFolder(env, home, platform)]
  for (const extra of extraPaths ?? []) {
    const resolved = resolveExtraCodebuddyRoot(extra, home, platform)
    if (resolved && !roots.includes(resolved)) roots.push(resolved)
  }
  return roots
}

const isJsonl = (entry: Dirent): boolean => entry.name.endsWith('.jsonl') && !entry.isDirectory()
const mayBeFolder = (entry: Dirent): boolean => entry.isDirectory() || entry.isSymbolicLink()

async function listEntries(folder: string, log: ScanContext['log']): Promise<Dirent[]> {
  try {
    return await readdir(folder, { withFileTypes: true })
  } catch (error) {
    if (!isMissing(error)) log('warn', `Could not list ${folder}: ${(error as Error).message}`)
    return []
  }
}

async function listLogs(root: string, log: ScanContext['log']): Promise<CandidateFile[] | null> {
  let projects: Dirent[]
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }

  const out: CandidateFile[] = []
  await Promise.all(
    projects.filter(mayBeFolder).map(async (project) => {
      const projDir = path.join(root, project.name)
      const entries = await listEntries(projDir, log)
      for (const entry of entries) {
        const full = path.join(projDir, entry.name)
        if (isJsonl(entry)) {
          out.push({ file: full, parentSession: null })
          const stem = entry.name.slice(0, -6)
          const subDir = path.join(projDir, stem, 'subagents')
          for (const sub of await listEntries(subDir, log)) {
            if (isJsonl(sub)) {
              out.push({ file: path.join(subDir, sub.name), parentSession: stem })
            }
          }
        }
      }
    }),
  )
  return out
}

function extractTokens(
  providerData: JsonRecord,
): { input: number; output: number; cacheRead: number; cacheWrite: number } | null {
  const raw = asObject(providerData.rawUsage)
  if (raw) {
    const prompt = count(raw.prompt_tokens)
    const promptDetails = asObject(raw.prompt_tokens_details)
    const cacheRead = Math.max(
      count(raw.prompt_cache_hit_tokens),
      count(raw.cache_read_input_tokens),
      count(raw.cached_tokens),
      count(promptDetails?.cached_tokens),
    )
    const cacheWrite = Math.max(
      count(raw.prompt_cache_write_tokens),
      count(raw.cache_creation_input_tokens),
    )
    const input = Math.max(0, prompt - cacheRead - cacheWrite)
    const output = count(raw.completion_tokens)
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null
    return { input, output, cacheRead, cacheWrite }
  }

  const usage = asObject(providerData.usage)
  if (!usage) return null
  const prompt = count(usage.inputTokens)
  const details = Array.isArray(usage.inputTokensDetails) ? usage.inputTokensDetails : []
  let cacheRead = 0
  for (const item of details) {
    cacheRead += count(asObject(item)?.cached_tokens)
  }
  const input = Math.max(0, prompt - cacheRead)
  const output = count(usage.outputTokens)
  if (input === 0 && output === 0 && cacheRead === 0) return null
  return { input, output, cacheRead, cacheWrite: 0 }
}

function parseLine(
  text: string,
  item: PendingFile,
  lineEnd: number,
  fallbackAt: number,
  agentId: AgentId,
): UsageRow | null {
  let record: JsonRecord | null
  try {
    record = asObject(JSON.parse(text))
  } catch {
    return null
  }
  if (!record) return null

  const isAssistantMessage = record.type === 'message' && record.role === 'assistant'
  const isFunctionCall = record.type === 'function_call'
  if (!isAssistantMessage && !isFunctionCall) return null

  const providerData = asObject(record.providerData)
  if (!providerData) return null
  const tokens = extractTokens(providerData)
  if (!tokens) return null

  const rawModel = nonEmpty(providerData.requestModelId) ?? nonEmpty(providerData.model)
  const model = rawModel ? normalizeModel(stripCustomPrefix(rawModel)) : ''
  const recordSession = nonEmpty(record.sessionId) ?? path.basename(item.file, '.jsonl')
  const stepSeq = providerData.stepSeq
  const stepKey =
    typeof stepSeq === 'number' && Number.isSafeInteger(stepSeq)
      ? `${recordSession}:step:${stepSeq}`
      : (nonEmpty(record.id) ?? `${recordSession}:line:${lineEnd}`)
  const at = parseTimestamp(record.timestamp, fallbackAt)

  return {
    key: `codebuddy:${stepKey}`,
    source: 'log',
    agentId,
    sessionId: item.parentSession ?? recordSession,
    project: nonEmpty(record.cwd),
    model,
    at,
    input: tokens.input,
    output: tokens.output,
    reasoning: null,
    cacheRead: tokens.cacheRead,
    cacheWrite: tokens.cacheWrite,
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
  const start = await resumeOffset(log.source, item.cursor)
  const fallbackAt = Number(log.mtimeNs / 1_000_000n)
  const byKey = new Map<string, UsageRow>()

  const offset = await eachLine(
    log.source,
    start,
    (text, lineEnd) => {
      const row = parseLine(text, item, lineEnd, fallbackAt, agentId)
      if (!row) return
      // Keep the first / richest row for each step key within one read.
      if (!byKey.has(row.key)) byKey.set(row.key, row)
    },
    { contains: NEEDLE, signal },
  )

  return {
    rows: [...byKey.values()],
    cursor: {
      id: item.file,
      agentId,
      size: log.size,
      mtimeNs: log.mtimeNs,
      offset,
      tail: await tailHash(log.source, offset),
      state: null,
    },
  }
}

export function createCodebuddyReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return codebuddyRoots(env, home, platform, extraPaths)
    },

    forAgent: (id) => createCodebuddyReader(id),

    async scan(context) {
      const roots = codebuddyRoots(context.env, context.home, context.platform, context.extraPaths)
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

export const codebuddyReader: LogReader = createCodebuddyReader()
