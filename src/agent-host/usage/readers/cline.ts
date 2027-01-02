// Cline's usage from its local logs, one row per model request, in its two layouts:
// - The Cline SDK's sessions (CLI, VS Code extension and hub since the SDK):
//   `<sessions>/<id>/<id>.messages.json`, beside the `<id>.json` manifest, and a subagent's
//   `<agent>.messages.json` in the same folder. Each assistant message carries `modelInfo.id`,
//   `ts` and `metrics` {inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cost}.
// - Classic Cline's tasks: `<data>/tasks/<id>/ui_messages.json`, where each `api_req_started`
//   message's `text` is JSON {tokensIn, tokensOut, cacheWrites, cacheReads, cost}.
// Both files are rewritten whole, so a changed one is parsed again and every row re-emitted under
// the same key.

import { existsSync, type Dirent } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { configLocations } from '../../agent-details'
import { getEnv } from '../../find-command'
import { mapLimit } from '../../map-limit'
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

const AGENT_ID: AgentId = 'cline'
/** Larger logs are skipped with a warning rather than parsed whole. */
const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_SIDE_FILE_BYTES = 16 * 1024 * 1024
const LIST_CONCURRENCY = 16
const SDK_SUFFIX = '.messages.json'
const CLASSIC_FILE = 'ui_messages.json'
/**
 * The user message the VS Code extension appends after a classic task's history when it resumes
 * the task on the SDK. The messages before it are that history, carrying the classic task's
 * totals as one assistant message's metrics, which the classic log already counts.
 */
const LEGACY_RESUME_MARK = 'this is a legacy conversation, which means tool names may have changed'

type JsonRecord = Record<string, unknown>

interface Candidate {
  kind: 'sdk' | 'classic'
  file: string
  /** The session or task folder, and its name: the session or task id. */
  folder: string
  folderId: string
  root: string
}

interface Pending extends Candidate {
  cursorId: string
  size: number
  mtimeNs: bigint
}

interface Manifest {
  cwd: string | null
  model: string | null
  forkedAt: number | null
}

interface TaskHistoryItem {
  cwd: string | null
  model: string | null
}

interface ScanCaches {
  manifests: Map<string, Promise<Manifest | null>>
  histories: Map<string, Promise<Map<string, TaskHistoryItem>>>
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
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

/** A reported cost; 0 is what an unpriced model reports, so it is left to Kettu's estimate. */
function reportedCost(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function timeOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value)
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/**
 * The SDK normalizes a provider's usage so input includes the cache reads and writes, but a custom
 * provider may report input without them; only an input that can hold the cache has it taken out.
 */
export function freshInput(input: number, cacheRead: number, cacheWrite: number): number {
  const cached = cacheRead + cacheWrite
  return input >= cached ? input - cached : input
}

/** Cline's own folders: the SDK's sessions and classic Cline's tasks. */
export function clineLogFolders(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): { sessions: string; tasks: string } {
  const p = pathApi(platform)
  const variable = (name: string): string | null => {
    const value = getEnv(env, name, platform)?.trim()
    return value ? p.resolve(home, value) : null
  }
  const clineDir =
    configLocations('cline', (name) => getEnv(env, name, platform)?.trim(), home, platform).find(
      (item) => item.id === 'folder',
    )?.candidates[0] ?? p.join(home, '.cline')
  const dataDir = variable('CLINE_DATA_DIR') ?? p.join(clineDir, 'data')
  return {
    sessions: variable('CLINE_SESSION_DATA_DIR') ?? p.join(dataDir, 'sessions'),
    tasks: p.join(dataDir, 'tasks'),
  }
}

/**
 * An added path may be a sessions or tasks folder, a data folder holding them, a Cline folder
 * holding `data`, or an editor's storage folder holding classic `tasks`.
 */
function extraRoots(raw: string, home: string, platform: Platform): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const p = pathApi(platform)
  const resolved = p.resolve(home, trimmed)
  const base = p.basename(resolved)
  if (base === 'sessions' || base === 'tasks') return [resolved]
  for (const parent of [resolved, p.join(resolved, 'data')]) {
    const found = ['sessions', 'tasks']
      .map((name) => p.join(parent, name))
      .filter((child) => existsSync(child))
    if (found.length > 0) return found
  }
  return [resolved]
}

function clineRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const own = clineLogFolders(env, home, platform)
  const roots = [own.sessions, own.tasks]
  for (const extra of extraPaths ?? []) roots.push(...extraRoots(extra, home, platform))
  return unique(roots, platform)
}

function unique(list: string[], platform: Platform): string[] {
  const seen = new Set<string>()
  return list.filter((item) => {
    const key = platform === 'win32' ? item.toLowerCase() : item
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function logsIn(names: readonly string[], folder: string, root: string): Candidate[] {
  const folderId = path.basename(folder)
  const out: Candidate[] = []
  for (const name of names) {
    if (name === CLASSIC_FILE) {
      out.push({ kind: 'classic', file: path.join(folder, name), folder, folderId, root })
    } else if (name.endsWith(SDK_SUFFIX) && name.length > SDK_SUFFIX.length) {
      out.push({ kind: 'sdk', file: path.join(folder, name), folder, folderId, root })
    }
  }
  return out
}

async function listRoot(root: string, log: ScanContext['log']): Promise<Candidate[] | null> {
  let entries: Dirent[]
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
  // A root that is itself one session or task folder.
  const own = logsIn(
    entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name),
    root,
    root,
  )
  const folders = entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
  const nested = await mapLimit(folders, LIST_CONCURRENCY, async (entry) => {
    const folder = path.join(root, entry.name)
    try {
      return logsIn(await readdir(folder), folder, root)
    } catch (error) {
      if (!isMissing(error)) log('warn', `Could not list ${folder}: ${(error as Error).message}`)
      return []
    }
  })
  return [...own, ...nested.flat()]
}

async function readJson(file: string, limit: number): Promise<unknown> {
  const info = await stat(file)
  if (!info.isFile() || info.size > limit) return null
  return JSON.parse(await readFile(file, 'utf8')) as unknown
}

async function readManifest(folder: string, folderId: string): Promise<Manifest | null> {
  let data: JsonRecord | null
  try {
    data = asObject(await readJson(path.join(folder, `${folderId}.json`), MAX_SIDE_FILE_BYTES))
  } catch {
    return null
  }
  if (!data) return null
  const fork = asObject(asObject(data.metadata)?.fork)
  return {
    cwd: nonEmpty(data.cwd) ?? nonEmpty(data.workspace_root),
    model: nonEmpty(data.model),
    forkedAt: timeOf(fork?.forkedAt),
  }
}

/** Classic Cline's task list, `<data>/state/taskHistory.json`, for each task's folder and model. */
async function readTaskHistory(root: string): Promise<Map<string, TaskHistoryItem>> {
  const items = new Map<string, TaskHistoryItem>()
  let data: unknown
  try {
    data = await readJson(
      path.join(path.dirname(root), 'state', 'taskHistory.json'),
      MAX_FILE_BYTES,
    )
  } catch {
    return items
  }
  if (!Array.isArray(data)) return items
  for (const raw of data) {
    const item = asObject(raw)
    const id = nonEmpty(item?.id)
    if (!item || !id) continue
    items.set(id, { cwd: nonEmpty(item.cwdOnTaskInitialization), model: nonEmpty(item.modelId) })
  }
  return items
}

/** A classic task's models over time, from `task_metadata.json`, oldest first. */
async function readModelUsage(folder: string): Promise<{ at: number; model: string }[]> {
  let data: JsonRecord | null
  try {
    data = asObject(await readJson(path.join(folder, 'task_metadata.json'), MAX_SIDE_FILE_BYTES))
  } catch {
    return []
  }
  const list = Array.isArray(data?.model_usage) ? data.model_usage : []
  const out: { at: number; model: string }[] = []
  for (const raw of list) {
    const entry = asObject(raw)
    const model = nonEmpty(entry?.model_id)
    if (model) out.push({ at: timeOf(entry?.ts) ?? 0, model })
  }
  return out.sort((a, b) => a.at - b.at)
}

function modelAt(usage: readonly { at: number; model: string }[], at: number): string | null {
  let found: string | null = usage[0]?.model ?? null
  for (const entry of usage) {
    if (entry.at > at) break
    found = entry.model
  }
  return found
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      const text = asObject(block)?.text
      return typeof text === 'string' ? text : ''
    })
    .join('\n')
}

function cached<T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let value = map.get(key)
  if (!value) {
    value = load()
    map.set(key, value)
  }
  return value
}

async function sdkRows(
  item: Pending,
  agentId: AgentId,
  caches: ScanCaches,
  signal: AbortSignal,
): Promise<UsageRow[]> {
  const data = JSON.parse(await readFile(item.file, 'utf8')) as unknown
  const payload = asObject(data)
  const list = Array.isArray(data)
    ? data
    : Array.isArray(payload?.messages)
      ? payload.messages
      : null
  if (!list) throw new Error('it holds no messages')

  const stem = path.basename(item.file).slice(0, -SDK_SUFFIX.length)
  const main = stem === item.folderId
  const sessionKey =
    nonEmpty(payload?.sessionId) ?? (main ? item.folderId : `${item.folderId}__${stem}`)
  const manifest = await cached(caches.manifests, item.folder, () =>
    readManifest(item.folder, item.folderId),
  )
  const fallbackAt = Number(item.mtimeNs / 1_000_000n)
  // A fork starts with a copy of its source's messages, counted in the source.
  const forkedAt = main ? (manifest?.forkedAt ?? null) : null
  let from = 0
  if (main) {
    const mark = list.findIndex((raw) => {
      const message = asObject(raw)
      return message?.role === 'user' && messageText(message.content).includes(LEGACY_RESUME_MARK)
    })
    if (mark >= 0) from = mark + 1
  }

  const rows: UsageRow[] = []
  for (let i = from; i < list.length; i++) {
    signal.throwIfAborted()
    const message = asObject(list[i])
    const metrics = asObject(message?.metrics)
    if (!message || !metrics || message.role !== 'assistant') continue
    const rawInput = count(metrics.inputTokens)
    const output = count(metrics.outputTokens)
    const cacheRead = count(metrics.cacheReadTokens)
    const cacheWrite = count(metrics.cacheWriteTokens)
    if (rawInput === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) continue
    const ts = timeOf(message.ts)
    if (forkedAt !== null && (ts === null || ts < forkedAt)) continue
    const id = nonEmpty(message.id) ?? (ts !== null ? `t${ts}` : `n${i}`)
    const cost = reportedCost(metrics.cost)
    rows.push({
      key: `cline:${sessionKey}:${id}`,
      source: 'log',
      agentId,
      sessionId: item.folderId,
      project: manifest?.cwd ?? null,
      model: normalizeModel(
        nonEmpty(asObject(message.modelInfo)?.id) ?? nonEmpty(message.modelId) ?? manifest?.model,
      ),
      at: ts ?? fallbackAt,
      input: freshInput(rawInput, cacheRead, cacheWrite),
      output,
      reasoning: null,
      cacheRead,
      cacheWrite,
      cacheWrite1h: 0,
      turn: 0,
      ...(cost !== null ? { cost } : {}),
    })
  }
  return rows
}

async function classicRows(
  item: Pending,
  agentId: AgentId,
  caches: ScanCaches,
  signal: AbortSignal,
): Promise<UsageRow[]> {
  const list = JSON.parse(await readFile(item.file, 'utf8')) as unknown
  if (!Array.isArray(list)) throw new Error('it holds no messages')
  const history = await cached(caches.histories, item.root, () => readTaskHistory(item.root))
  const task = history.get(item.folderId)
  let modelUsage: { at: number; model: string }[] | null = null
  const fallbackAt = Number(item.mtimeNs / 1_000_000n)

  const rows: UsageRow[] = []
  for (let i = 0; i < list.length; i++) {
    signal.throwIfAborted()
    const message = asObject(list[i])
    if (message?.type !== 'say' || message.say !== 'api_req_started') continue
    if (typeof message.text !== 'string') continue
    let info: JsonRecord | null
    try {
      info = asObject(JSON.parse(message.text))
    } catch {
      continue
    }
    if (!info) continue
    // Classic Cline keeps the three input buckets apart, whatever the provider.
    const input = count(info.tokensIn)
    const output = count(info.tokensOut)
    const cacheRead = count(info.cacheReads)
    const cacheWrite = count(info.cacheWrites)
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) continue
    const ts = timeOf(message.ts)
    const at = ts ?? fallbackAt
    let model = nonEmpty(asObject(message.modelInfo)?.modelId)
    if (!model) {
      modelUsage ??= await readModelUsage(item.folder)
      model = modelAt(modelUsage, at) ?? task?.model ?? null
    }
    const cost = reportedCost(info.cost)
    rows.push({
      key: `cline:${item.folderId}:req:${ts ?? `n${i}`}`,
      source: 'log',
      agentId,
      sessionId: item.folderId,
      project: task?.cwd ?? null,
      model: normalizeModel(model),
      at,
      input,
      output,
      reasoning: null,
      cacheRead,
      cacheWrite,
      cacheWrite1h: 0,
      turn: 0,
      ...(cost !== null ? { cost } : {}),
    })
  }
  return rows
}

function cursorIdOf(agentId: AgentId, file: string): string {
  return agentId === AGENT_ID ? file : `${agentId}:${file}`
}

export function createClineReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return clineRoots(env, home, platform, extraPaths)
    },

    forAgent: (id) => createClineReader(id),

    async scan(context) {
      const roots = clineRoots(context.env, context.home, context.platform, context.extraPaths)
      let foundAny = false
      const seen = new Set<string>()
      const candidates: Candidate[] = []
      for (const root of roots) {
        context.signal.throwIfAborted()
        let listed: Candidate[] | null
        try {
          listed = await listRoot(root, context.log)
        } catch (error) {
          context.log('warn', `Could not list ${root}: ${(error as Error).message}`)
          foundAny = true
          continue
        }
        if (!listed) continue
        foundAny = true
        for (const item of listed) {
          const real = await realpath(item.file).catch(() => path.resolve(item.file))
          const key = context.platform === 'win32' ? real.toLowerCase() : real
          if (seen.has(key)) continue
          seen.add(key)
          candidates.push(item)
        }
      }
      if (!foundAny) return false

      const pending: Pending[] = []
      await mapLimit(candidates, LIST_CONCURRENCY, async (item) => {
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
        const cursorId = cursorIdOf(agentId, item.file)
        const rawCursor = context.cursor(cursorId)
        const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
        if (unchanged(cursor, size, info.mtimeNs)) return
        if (failed.waits(item.file, info)) return
        if (size > MAX_FILE_BYTES) {
          context.log('warn', `Skipping oversized Cline log ${item.file}`)
          return
        }
        pending.push({ ...item, cursorId, size, mtimeNs: info.mtimeNs })
      })

      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.size, 0),
      )

      const caches: ScanCaches = { manifests: new Map(), histories: new Map() }
      for (const item of pending) {
        context.signal.throwIfAborted()
        try {
          const rows =
            item.kind === 'sdk'
              ? await sdkRows(item, agentId, caches, context.signal)
              : await classicRows(item, agentId, caches, context.signal)
          const cursor: FileCursor = {
            id: item.cursorId,
            agentId,
            size: item.size,
            mtimeNs: item.mtimeNs,
            offset: item.size,
            tail: null,
            state: null,
          }
          context.commit(rows, cursor)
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

export const clineReader: LogReader = createClineReader()
